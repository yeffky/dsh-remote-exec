import { spawn, type ChildProcess } from 'node:child_process'
import { createInterface, type Interface } from 'node:readline'
import { McpApprovalCoordinator, McpApprovalError, type McpApprovalRequest } from './mcp-approval.ts'
import type { EnvironmentInvocationRequest, McpApprovalProvider, McpToolInvocationRequest } from './hub.ts'
import type { EnvironmentInvokeParams } from '../shared/protocol.ts'

export interface FeishuApprovalGatewayOptions {
  readonly cli: string
  readonly chatId: string
  readonly approvers: readonly string[]
  readonly ttlMs: number
  readonly logger?: { info?: (...values: unknown[]) => void; warn?: (...values: unknown[]) => void }
  readonly now?: () => number
}

export interface McpApprovalRecordView {
  readonly requestId: string
  readonly invocationId: string
  readonly deviceId: string
  readonly taskId: string
  readonly projectId?: string
  readonly serverId: string
  readonly toolName: string
  readonly authorizationRevision: number
  readonly createdAt: number
  readonly expiresAt: number
  readonly state: string
  readonly actorId?: string
  readonly decidedAt?: number
  readonly timeline: readonly { type: string; at: number; actorId?: string; reason?: string }[]
  readonly lastCallback?: { readonly at: number; readonly eventId?: string; readonly requestId?: string; readonly actorId?: string;
    readonly outcome: 'accepted' | 'ignored'; readonly reason: string }
}

interface ApprovalActionValue {
  requestId: string
  nonce: string
  decision: 'approve' | 'deny'
}

interface CardActionEvent {
  type?: unknown
  event_id?: unknown
  timestamp?: unknown
  operator_id?: unknown
  chat_id?: unknown
  action_tag?: unknown
  action_value?: unknown
  token?: unknown
  card_content?: unknown
}

interface PendingDecision {
  readonly resolve: (authorization: EnvironmentInvokeParams['authorization']) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
  readonly request: McpApprovalRequest
  readonly signal?: AbortSignal
  readonly onAbort?: () => void
}

/** Feishu card delivery and bot-only WebSocket action consumer for single-call MCP approvals. */
export class FeishuMcpApprovalGateway {
  private readonly coordinator: McpApprovalCoordinator
  private readonly pending = new Map<string, PendingDecision>()
  private readonly seenEvents = new Set<string>()
  private consumer?: ChildProcess
  private stdout?: Interface
  private stderr?: Interface
  private started = false
  private stopped = false
  private consumerReady = false
  private startPromise?: Promise<void>
  private reconnectTimer?: ReturnType<typeof setTimeout>
  private reconnectDelayMs = 1_000
  private lastCallback?: NonNullable<McpApprovalRecordView['lastCallback']>
  private readonly now: () => number

  constructor(private readonly options: FeishuApprovalGatewayOptions) {
    if (!options.cli.trim() || !/^oc_[A-Za-z0-9]+$/.test(options.chatId)) {
      throw new TypeError('Feishu MCP approval requires a CLI path and a valid target chat ID')
    }
    if (options.approvers.length === 0 || options.approvers.some(id => !/^ou_[A-Za-z0-9]+$/.test(id))) {
      throw new TypeError('Feishu MCP approval requires at least one valid approver open_id')
    }
    this.now = options.now ?? Date.now
    this.coordinator = new McpApprovalCoordinator({
      approvers: options.approvers, ttlMs: options.ttlMs, now: this.now,
      onEvent: (request, event) => {
        // Never write MCP arguments, credentials, or absolute paths into the application log.
        options.logger?.info?.('dsh-remote-exec: MCP approval state', JSON.stringify({
          requestId: request.requestId, invocationId: request.invocationId, deviceId: request.deviceId,
          serverId: request.serverId, toolName: request.toolName, taskId: request.taskId,
          argumentsHash: request.argumentsHash, state: request.state, event: event.type,
          actorId: event.actorId, at: event.at,
        }))
      },
    })
  }

  start(): Promise<void> {
    if (this.stopped) throw new McpApprovalError('approval_unavailable', 'Feishu approval gateway is stopped')
    if (this.consumerReady) return Promise.resolve()
    // A consumer can exit after its initial ready promise resolved. Its close
    // event clears the child reference, so never reuse that stale promise.
    if (!this.consumer) this.startPromise = undefined
    if (this.startPromise) return this.startPromise
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    this.started = true
    const attempt = this.openConsumer()
    this.startPromise = attempt
    void attempt.catch(() => {
      if (this.startPromise === attempt) this.startPromise = undefined
    })
    return attempt
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.consumer?.kill('SIGTERM')
    this.stdout?.close()
    this.stderr?.close()
    for (const [requestId, pending] of this.pending) {
      this.coordinator.invalidate(requestId, 'Feishu approval service stopped')
      clearTimeout(pending.timer)
      if (pending.signal && pending.onAbort) pending.signal.removeEventListener('abort', pending.onAbort)
      this.pending.delete(requestId)
      pending.reject(new McpApprovalError('approval_unavailable', 'Feishu approval service stopped'))
    }
  }

  listApprovals(): McpApprovalRecordView[] {
    return this.coordinator.list().map(record => ({
      requestId: record.requestId, invocationId: record.invocationId, deviceId: record.deviceId,
      taskId: record.taskId, ...(record.projectId === undefined ? {} : { projectId: record.projectId }),
      serverId: record.serverId, toolName: record.toolName, authorizationRevision: record.authorizationRevision,
      createdAt: record.createdAt, expiresAt: record.expiresAt, state: record.state,
      ...(record.actorId === undefined ? {} : { actorId: record.actorId }),
      ...(record.decidedAt === undefined ? {} : { decidedAt: record.decidedAt }), timeline: record.timeline,
      ...(this.lastCallback === undefined ? {} : { lastCallback: this.lastCallback }),
    }))
  }

  readonly request: McpApprovalProvider = async (request, mode, revision) => {
    if (this.stopped) throw new McpApprovalError('approval_unavailable', 'Feishu approval gateway is stopped')
    if (!this.consumerReady) {
      try { await this.waitForConsumer(request.signal) }
      catch (error) {
        if (request.signal?.aborted) throw request.signal.reason ?? error
        throw new McpApprovalError('approval_unavailable', 'Feishu card action WebSocket is not ready', { cause: error })
      }
    }
    if (!this.consumerReady) throw new McpApprovalError('approval_unavailable', 'Feishu card action WebSocket is not ready')
    const approval = this.coordinator.create(request, revision)
    const result = new Promise<EnvironmentInvokeParams['authorization']>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.coordinator.expire(approval.requestId)
        this.pending.delete(approval.requestId)
        reject(new McpApprovalError('approval_unavailable', 'Feishu MCP approval expired'))
      }, Math.max(1, approval.expiresAt - this.now()))
      timer.unref?.()
      const onAbort = () => {
        this.coordinator.invalidate(approval.requestId, 'Worker request cancelled')
        this.finish(approval.requestId, new McpApprovalError('approval_unavailable', 'MCP approval was cancelled'))
      }
      this.pending.set(approval.requestId, { resolve, reject, timer, request: approval,
        ...(request.signal === undefined ? {} : { signal: request.signal, onAbort }) })
      request.signal?.addEventListener('abort', onAbort, { once: true })
    })
    try {
      await this.sendCard(approval, request)
    } catch (error) {
      this.coordinator.deliveryFailed(approval.requestId)
      this.finish(approval.requestId, new McpApprovalError('approval_unavailable', 'Feishu approval card could not be delivered', { cause: error }))
    }
    const authorization = await result
    if (authorization === undefined) throw new McpApprovalError('approval_denied', 'MCP tool approval was denied')
    return { ...authorization, policy: mode }
  }

  readonly requestEnvironment = async (request: EnvironmentInvocationRequest, mode: 'delegate' | 'ask', revision: number) => {
    const remainingMs = Date.parse(request.expiresAt) - this.now()
    const mapped: McpToolInvocationRequest = {
      invocationId: request.invocationId,
      deviceId: request.deviceId,
      taskId: request.taskId,
      ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
      ...(request.projectId === undefined ? {} : { projectId: request.projectId }),
      serverId: request.provider,
      toolName: `${request.capability}.${request.operation}`,
      catalogVersion: request.snapshotId,
      schemaHash: request.operationVersion,
      arguments: {
        input: request.input,
        limits: {
          timeoutMs: request.limits.timeoutMs,
          maxInputBytes: request.limits.maxInputBytes,
          maxOutputBytes: request.limits.maxOutputBytes,
        },
        idempotencyKey: request.idempotencyKey,
        expiresAt: request.expiresAt,
      },
      timeoutMs: Number.isFinite(remainingMs) ? Math.max(1, remainingMs) : 1,
      approvalContext: { kind: 'environment-operation', provider: request.provider,
        capability: request.capability, operation: request.operation },
    }
    return await this.request(mapped, mode, revision)
  }

  private async openConsumer(): Promise<void> {
    const child = spawn(this.options.cli, ['event', 'consume', 'card.action.trigger', '--as', 'bot'], {
      // lark-cli uses stdin EOF as a cancellation signal for unbounded event
      // consumers. Keep this pipe open for the lifetime of the WebSocket.
      stdio: ['pipe', 'pipe', 'pipe'], env: {
        ...process.env, LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
      },
    })
    this.consumer = child
    const stdout = createInterface({ input: child.stdout! })
    const stderr = createInterface({ input: child.stderr! })
    this.stdout = stdout
    this.stderr = stderr
    let resolveReady!: () => void
    let rejectReady!: (error: Error) => void
    const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
    const timeout = setTimeout(() => rejectReady(new Error('Feishu card-action consumer did not become ready within 45 seconds')), 45_000)
    timeout.unref?.()
    child.once('error', rejectReady)
    child.once('close', code => {
      const wasCurrentConsumer = this.consumer === child
      if (wasCurrentConsumer) {
        this.consumer = undefined
        this.consumerReady = false
        this.startPromise = undefined
      }
      if (!this.stopped) {
        const error = new Error(`Feishu card-action consumer exited (${code})`)
        rejectReady(error)
        if (wasCurrentConsumer) {
          for (const requestId of this.pending.keys()) {
            this.coordinator.invalidate(requestId, 'Feishu card-action WebSocket disconnected')
            this.finish(requestId, new McpApprovalError('approval_unavailable', 'Feishu card-action WebSocket disconnected'))
          }
          this.options.logger?.warn?.('dsh-remote-exec: Feishu card-action consumer stopped', error.message)
          this.scheduleReconnect()
        }
      }
    })
    const markReady = (line: string): boolean => {
      if (!line.startsWith('[event] ready')) return false
      this.consumerReady = true
      resolveReady()
      return true
    }
    stderr.on('line', line => {
      if (!markReady(line) && /WARN|drop|error/i.test(line)) {
        this.options.logger?.warn?.('dsh-remote-exec: Feishu card-action consumer', line.slice(0, 1000))
      }
    })
    stdout.on('line', line => {
      if (markReady(line)) return
      void this.handleEventLine(line).catch(error => this.options.logger?.warn?.(
        'dsh-remote-exec: ignored invalid Feishu card action', error instanceof Error ? error.message : String(error)))
    })
    await ready.finally(() => clearTimeout(timeout))
  }

  private async waitForConsumer(signal?: AbortSignal): Promise<void> {
    const ready = this.startPromise ?? this.start()
    if (!signal) return await ready
    if (signal.aborted) throw signal.reason ?? new Error('MCP approval cancelled')
    let onAbort: (() => void) | undefined
    try {
      await Promise.race([ready, new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason ?? new Error('MCP approval cancelled'))
        signal.addEventListener('abort', onAbort, { once: true })
      })])
    } finally { if (onAbort) signal.removeEventListener('abort', onAbort) }
  }

  private async handleEventLine(line: string): Promise<void> {
    if (line.length > 1_048_576) throw new Error('Feishu event exceeds 1 MiB')
    let event: CardActionEvent
    try { event = JSON.parse(line) as CardActionEvent }
    catch {
      this.noteCallback({ outcome: 'ignored', reason: 'invalid_json' })
      return
    }
    const eventId = typeof event.event_id === 'string' ? event.event_id : undefined
    const action = parseApprovalAction(event.action_value)
    const requestId = action?.requestId
    const actorId = typeof event.operator_id === 'string' ? event.operator_id : undefined
    const ignored = (reason: string) => this.noteCallback({ outcome: 'ignored', reason,
      ...(eventId === undefined ? {} : { eventId }), ...(requestId === undefined ? {} : { requestId }),
      ...(actorId === undefined ? {} : { actorId }) })
    if (event.type !== 'card.action.trigger') { ignored('unexpected_event_type'); return }
    if (eventId === undefined) { ignored('missing_event_id'); return }
    if (this.seenEvents.has(eventId)) { ignored('duplicate_event'); return }
    this.seenEvents.add(eventId)
    if (this.seenEvents.size > 10_000) this.seenEvents.delete(this.seenEvents.values().next().value!)
    if (event.chat_id !== this.options.chatId) { ignored('chat_mismatch'); return }
    if (typeof event.operator_id !== 'string') { ignored('missing_operator_id'); return }
    if (typeof event.token !== 'string') { ignored('missing_card_token'); return }
    if (event.action_tag !== 'button') { ignored('action_not_button'); return }
    if (!action) { ignored('invalid_action_value'); return }
    const approval = this.coordinator.get(action.requestId)
    if (!approval) { ignored('request_not_found'); return }
    const decision = this.coordinator.decide({
      requestId: action.requestId, actorId: event.operator_id, actionNonce: action.nonce,
      decision: action.decision, authorizationRevision: approval.authorizationRevision,
      invocationFingerprint: approval.invocationFingerprint,
    })
    if (!decision.accepted) { ignored(`decision_${decision.reason}`); return }
    this.noteCallback({ outcome: 'accepted', reason: `decision_${decision.request.state}`,
      eventId, requestId: action.requestId, actorId: event.operator_id })
    const pending = this.pending.get(action.requestId)
    if (pending) {
      if (decision.request.state === 'approved') pending.resolve({
        version: 1, revision: pending.request.authorizationRevision, decision: 'allowed-once',
        policy: 'ask', reference: `Feishu approval ${decision.request.requestId}`,
      })
      else pending.reject(new McpApprovalError('approval_denied', 'MCP tool approval was denied'))
      this.clearPending(action.requestId)
    }
    // The delayed-update token is valid only for a short time. Keep the callback
    // handler bounded and avoid treating a failed visual update as an approval failure.
    if (isCardV2Content(event.card_content)) {
      await this.updateCard(event.token, decision.request, event.operator_id).catch(error => {
        this.options.logger?.warn?.('dsh-remote-exec: Feishu approval card update failed',
          error instanceof Error ? error.message : String(error))
      })
    }
  }

  private noteCallback(event: Omit<NonNullable<McpApprovalRecordView['lastCallback']>, 'at'>): void {
    this.lastCallback = { ...event, at: this.now() }
    // Callback rejection reasons are safe diagnostics. Never log card tokens, action values, nonces, or MCP arguments.
    this.options.logger?.warn?.('dsh-remote-exec: Feishu card action callback', JSON.stringify(this.lastCallback))
  }

  private async sendCard(approval: McpApprovalRequest, request: McpToolInvocationRequest): Promise<void> {
    const child = spawn(this.options.cli, ['im', '+messages-send', '--chat-id', this.options.chatId,
      '--as', 'bot', '--msg-type', 'interactive', '--content', '-'], {
      stdio: ['pipe', 'pipe', 'pipe'], env: {
        ...process.env, LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
      },
    })
    const output = await collectProcess(child, Buffer.from(JSON.stringify(buildApprovalCard(approval, request)), 'utf8'))
    if (output.code !== 0) throw new Error(`lark-cli card send failed: ${output.stderr.slice(0, 1000)}`)
  }

  private async updateCard(token: string, approval: McpApprovalRequest, actorId: string): Promise<void> {
    const card = buildFinalCard(approval, actorId)
    const args = ['api', 'POST', '/open-apis/interactive/v1/card/update', '--as', 'bot', '--data', JSON.stringify({ token, card })]
    const child = spawn(this.options.cli, args, { stdio: ['ignore', 'pipe', 'pipe'], env: {
      ...process.env, LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
    } })
    const output = await collectProcess(child)
    if (output.code !== 0) throw new Error(`lark-cli card update failed: ${output.stderr.slice(0, 1000)}`)
  }

  private finish(requestId: string, error: Error): void {
    const pending = this.pending.get(requestId)
    if (!pending) return
    pending.reject(error)
    this.clearPending(requestId)
  }

  private clearPending(requestId: string): void {
    const pending = this.pending.get(requestId)
    if (!pending) return
    clearTimeout(pending.timer)
    if (pending.signal && pending.onAbort) pending.signal.removeEventListener('abort', pending.onAbort)
    this.pending.delete(requestId)
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return
    const delay = this.reconnectDelayMs
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 60_000)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      void this.start().then(() => { this.reconnectDelayMs = 1_000 }).catch(error => {
        this.options.logger?.warn?.('dsh-remote-exec: Feishu card-action reconnect failed',
          error instanceof Error ? error.message : String(error))
        this.scheduleReconnect()
      })
    }, delay)
    this.reconnectTimer.unref?.()
  }
}

function buildApprovalCard(approval: McpApprovalRequest, request: McpToolInvocationRequest): Record<string, unknown> {
  const expires = new Date(approval.expiresAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })
  const summary = safeArgumentSummary(request.arguments)
  const action = (decision: ApprovalActionValue['decision'], label: string, type: string) => ({
    tag: 'button', text: { tag: 'plain_text', content: label }, type,
    behaviors: [{ type: 'callback', value: { requestId: approval.requestId, nonce: approval.actionNonce, decision } }],
  })
  const environment = request.approvalContext
  const scope = environment
    ? `**设备能力** ${escapeMarkdown(environment.provider)}/${escapeMarkdown(environment.capability)}\n**操作** ${escapeMarkdown(environment.operation)}`
    : `**MCP Server** ${escapeMarkdown(approval.serverId)}\n**工具** ${escapeMarkdown(approval.toolName)}`
  return {
    schema: '2.0', config: { update_multi: true, width_mode: 'default' },
    header: { title: { tag: 'plain_text', content: environment ? '设备操作单次审批' : 'MCP 单次操作审批' }, template: 'orange' },
    body: { direction: 'vertical', padding: '12px 12px 20px 12px', elements: [
      { tag: 'markdown', content: `**设备** ${escapeMarkdown(approval.deviceId)}\n**任务** ${escapeMarkdown(approval.taskId)}\n${scope}\n**参数摘要** ${escapeMarkdown(summary)}\n**有效至** ${escapeMarkdown(expires)}\n\n批准仅允许这一次调用，不会创建长期授权。` },
      { tag: 'column_set', flex_mode: 'none', columns: [
        { tag: 'column', width: 'weighted', weight: 1, elements: [action('approve', '允许本次调用', 'primary_filled')] },
        { tag: 'column', width: 'weighted', weight: 1, elements: [action('deny', '拒绝', 'danger')] },
      ] },
    ] },
  }
}

function buildFinalCard(approval: McpApprovalRequest, actorId: string): Record<string, unknown> {
  const state = approval.state === 'approved' ? '已批准，仅对本次调用有效'
    : approval.state === 'denied' ? '已拒绝' : `已结束（${approval.state}）`
  return {
    schema: '2.0', config: { update_multi: true, width_mode: 'default' },
    header: { title: { tag: 'plain_text', content: '单次操作审批已结束' }, template: approval.state === 'approved' ? 'green' : 'grey' },
    body: { direction: 'vertical', padding: '12px 12px 20px 12px', elements: [
      { tag: 'markdown', content: `**设备** ${escapeMarkdown(approval.deviceId)}\n**目标** ${escapeMarkdown(approval.serverId)}\n**操作** ${escapeMarkdown(approval.toolName)}\n**结果** ${escapeMarkdown(state)}\n**操作人** ${escapeMarkdown(actorId)}` },
    ] },
  }
}

export function safeArgumentSummary(value: unknown): string {
  if (value === null || typeof value !== 'object') return '已提交参数（参数值隐藏）'
  const keys = Object.keys(value as Record<string, unknown>)
    .filter(key => !/token|secret|password|credential|authorization|cookie|key|path|file|directory/i.test(key))
    .slice(0, 8)
  if (keys.length === 0) return Object.keys(value as Record<string, unknown>).length ? '已提交参数（参数值隐藏）' : '无参数'
  return `已提交 ${Object.keys(value as Record<string, unknown>).length} 项，字段 ${keys.join('、')}（参数值隐藏）`
}

function isCardV2Content(value: unknown): boolean {
  if (typeof value !== 'string') return false
  try {
    const parsed = JSON.parse(value) as { schema?: unknown }
    return parsed !== null && typeof parsed === 'object' && parsed.schema === '2.0'
  } catch { return false }
}

function parseApprovalAction(input: unknown): ApprovalActionValue | undefined {
  let value = input
  if (typeof value === 'string') {
    try { value = JSON.parse(value) as unknown } catch { return undefined }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const action = value as Record<string, unknown>
  if (typeof action.requestId !== 'string' || typeof action.nonce !== 'string'
    || (action.decision !== 'approve' && action.decision !== 'deny')) return undefined
  return { requestId: action.requestId, nonce: action.nonce, decision: action.decision }
}

function escapeMarkdown(value: string): string { return value.replace(/[\r\n]+/g, ' ').replace(/[\\*_`<>]/g, '\\$&') }

export function buildMcpApprovalCard(approval: McpApprovalRequest, request: McpToolInvocationRequest): Record<string, unknown> {
  return buildApprovalCard(approval, request)
}

async function collectProcess(child: ChildProcess, input?: Buffer): Promise<{ code: number | null; stdout: string; stderr: string }> {
  let stdout = ''; let stderr = ''
  child.stdout?.setEncoding('utf8').on('data', chunk => { stdout += chunk; if (stdout.length > 65_536) child.kill('SIGTERM') })
  child.stderr?.setEncoding('utf8').on('data', chunk => { stderr += chunk; if (stderr.length > 65_536) child.kill('SIGTERM') })
  if (input && child.stdin) { child.stdin.end(input) }
  return await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', code => resolve({ code, stdout, stderr }))
  })
}
