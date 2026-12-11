/**
 * dsh-remote-exec：远程 ctx.shell 实现
 *
 * 实现 DSH 的 ShellExecutor 抽象 seam（`resolve` 与 `execute`），把 bash 命令
 * 转发到端侧 daemon 执行。
 *
 * 为什么替换 shell 而不是 subprocess：`ctx.subprocess` 被 setup 探测与会话恢复
 * 共用，替换它会让控制面也跑到执行主机上；`ctx.shell` 只服务 `tool-bash`，
 * 正是「只负责执行命令与返回结果」的准确边界。原型的实测差异见
 * `docs/001-architecture.md`。
 *
 * 语义对齐 `dsh-bash-local`：
 * - `resolve` 补默认值与上限；
 * - `execute` 返回 live handle，前台投影由 `result()` 给出；
 * - `readOutput` 是消费式游标，`observed` 是独立偏移读取；
 * - 超时与 abort 按首个原因分类为 `timedOut` / `aborted`。
 */
import type {
  ShellExecRequest,
  ShellExecSpec,
  ShellExecution,
  ShellProcessRead,
  ShellProcessStatus,
  ShellSandboxInfo,
  ShellRunResult,
} from '@deepseek-ai/dsh-shell'
import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import type { SubprocessOutputRead } from '@deepseek-ai/dsh-subprocess'
import { Methods, RpcErrorCodes } from '../shared/protocol.ts'
import type { ShellExecParams } from '../shared/protocol.ts'
import { RemoteCallError } from './hub.ts'
import type { ExitInfo, Peer, RemoteHub, SpawnState } from './hub.ts'
import { ExecutionAuthorizationError, redactExecutionCommand, type ExecutionCapability, type ExecutionPolicyMode } from './execution-policy.ts'

const DEFAULT_TIMEOUT_MS = 120_000
const DEFAULT_MAX_TIMEOUT_MS = 600_000
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024
const DEFAULT_GRACE_MS = 3_000
const WORKSPACE_START_TIMEOUT_MS = 11 * 60_000
/** 每个流在云端保留的窗口，超过后旧块被丢弃并标记 lossy。 */
const COLLECT_TAIL = 2 * 1024 * 1024

/** 与 bash-local 一致的模型友好环境：关闭颜色、分页器与交互式终端特性。 */
const ENV_OVERRIDES: Readonly<Record<string, string>> = {
  NO_COLOR: '1',
  TERM: 'dumb',
  PAGER: 'cat',
  GIT_PAGER: 'cat',
}

const TICKET_ID = /^[A-Za-z0-9_-]{1,128}$/
const DEVICE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const GITHUB_REPOSITORY = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/
const validRepository = (repository: string): boolean => GITHUB_REPOSITORY.test(repository)
  && repository.split('/').every(part => part !== '.' && part !== '..')
const CREDENTIAL_ENV_KEY = /token|secret|password|passwd|credential|api[_-]?key|access[_-]?key|private[_-]?key|authorization/i

const clamp = (value: number | undefined, min: number, max: number, fallback: number): number => {
  const n = value !== undefined && Number.isFinite(value) ? value : fallback
  return Math.min(Math.max(n, min), max)
}

function ticketFromSessionId(sessionId: string | undefined): string | undefined {
  if (sessionId === undefined || !sessionId.startsWith('worker-')) return undefined
  const ticket = sessionId.slice('worker-'.length)
  return TICKET_ID.test(ticket) ? ticket : undefined
}

function workspaceFromEnv(env: Record<string, string> | undefined,
  configuredRepository: string): NonNullable<ShellExecParams['workspace']> | undefined {
  const values = env ?? {}
  const explicitRepository = values.DSH_SUPERAGENT_GITHUB_REPOSITORY
  const explicitTicket = values.DSH_SUPERAGENT_TICKET
  const ticket = explicitTicket ?? ticketFromSessionId(values.DSH_SESSION_ID)
  if (explicitRepository === undefined && explicitTicket === undefined && ticket === undefined) return undefined
  const repository = explicitRepository ?? (configuredRepository === '' ? undefined : configuredRepository)
  if (repository === undefined || ticket === undefined) {
    throw new Error('Superagent workspace requires a repository and a Ticket id (DSH_SUPERAGENT_TICKET or DSH_SESSION_ID=worker-<ticket>)')
  }
  if (!validRepository(repository)) throw new Error('Superagent workspace repository must be a GitHub owner/name identifier')
  if (!TICKET_ID.test(ticket)) throw new Error('Superagent workspace Ticket id is invalid')
  return {
    repository,
    ticket,
    ...values.DSH_SUPERAGENT_NAME === undefined ? {} : { name: values.DSH_SUPERAGENT_NAME },
    ...values.DSH_SUPERAGENT_GITHUB_NUMBER === undefined ? {} : { number: values.DSH_SUPERAGENT_GITHUB_NUMBER },
    ...values.DSH_SUPERAGENT_GITHUB_PR_HEAD === undefined ? {} : { prHead: values.DSH_SUPERAGENT_GITHUB_PR_HEAD },
  }
}

type Stream = 'stdout' | 'stderr'

/** 每个流的缓冲区。`offsets` 是已接收总字节，`chunks` 只保留尾部窗口。 */
interface StreamBuffers {
  offsets: Record<Stream, number>
  chunks: Record<Stream, Buffer[]>
  consumed: Record<Stream, number>
}

/** 极简变更通知器：允许任意数量的等待者等同一批输出。 */
class Notifier {
  private readonly waiters = new Set<() => void>()

  signal(): void {
    for (const wake of this.waiters) wake()
    this.waiters.clear()
  }
}

/** 一个远程 shell 进程在云端的状态。实现 hub 的 `SpawnState` 契约。 */
class RemoteShellProcess implements SpawnState {
  readonly spawnId: string
  status: ShellProcessStatus = 'running'
  exitCode: number | null = null
  signal: NodeJS.Signals | null = null
  sandboxRefusal: ShellSandboxInfo | undefined
  sandboxRefusalReason: string | undefined
  /** 前台输出上限，超出后 `readOutput` 截断并标记 lossy。 */
  stdoutCap = DEFAULT_MAX_OUTPUT_BYTES
  /** 由 executor 注入：向 daemon 发 terminate。 */
  requestKill?: () => void

  private readonly buffers: StreamBuffers = {
    offsets: { stdout: 0, stderr: 0 },
    chunks: { stdout: [], stderr: [] },
    consumed: { stdout: 0, stderr: 0 },
  }
  private readonly notifier = new Notifier()
  private readonly settled: Promise<void>
  private settleResolve!: () => void
  private resultMemo?: Promise<ShellRunResult>

  constructor(spawnId: string) {
    this.spawnId = spawnId
    this.settled = new Promise<void>((resolve) => { this.settleResolve = resolve })
  }

  get done(): Promise<void> {
    return this.settled
  }

  /** hub 收到 output 事件时调用。重复帧（offset 回退）直接丢弃。 */
  push(stream: Stream, chunk: Buffer, offset: number): void {
    const seen = this.buffers.offsets[stream]
    if (offset < seen) return
    this.buffers.chunks[stream].push(chunk)
    this.buffers.offsets[stream] = seen + chunk.length
    let total = this.buffers.chunks[stream].reduce((n, c) => n + c.length, 0)
    const chunks = this.buffers.chunks[stream]
    while (total > COLLECT_TAIL && chunks.length > 1) {
      total -= chunks.shift()!.length
    }
  }

  /** hub 收到其他事件时调用；这里只是唤醒等待输出的读者。 */
  notify(): void {
    this.notifier.signal()
  }

  /** 读取某流自 `fromByte` 起的增量，不改变消费游标。 */
  private sliceFrom(stream: Stream, fromByte: number): { text: string; next: number; lossy: boolean } {
    const chunks = this.buffers.chunks[stream]
    const all = Buffer.concat(chunks)
    const total = this.buffers.offsets[stream]
    const windowStart = total - all.length
    if (fromByte < windowStart) {
      return { text: all.toString('utf8'), next: total, lossy: true }
    }
    return { text: all.subarray(fromByte - windowStart).toString('utf8'), next: total, lossy: false }
  }

  /** 消费式读取：把标准输出与标准错误的增量合并成一个 delta。 */
  readOutput(): ShellProcessRead {
    const out = this.sliceFrom('stdout', this.buffers.consumed.stdout)
    const err = this.sliceFrom('stderr', this.buffers.consumed.stderr)
    this.buffers.consumed.stdout = out.next
    this.buffers.consumed.stderr = err.next
    let text = out.text
    let lossy = out.lossy || err.lossy
    if (text.length > this.stdoutCap) {
      text = text.slice(-this.stdoutCap)
      lossy = true
    }
    const delta = err.text === '' ? text : `${text}${text === '' ? '' : '\n'}[stderr]\n${err.text}`
    return { delta, lossy }
  }

  /** 非消费式读取器，供 `observed` 使用。 */
  observedReader(stream: Stream): { readFrom(fromByte: number): SubprocessOutputRead } {
    return {
      readFrom: (fromByte: number): SubprocessOutputRead => {
        const r = this.sliceFrom(stream, fromByte)
        return { text: r.text, nextOffset: r.next, lossy: r.lossy }
      },
    }
  }

  /** hub 收到 exit 事件时调用；只落定一次。 */
  settleWith(info: ExitInfo): void {
    if (this.status !== 'running') return
    this.status = info.signal === null ? 'completed' : 'killed'
    this.exitCode = info.exitCode
    this.signal = info.signal === null ? null : (info.signal as NodeJS.Signals)
    if (info.error !== undefined) {
      this.push('stderr', Buffer.from(`${info.error}\n`), this.buffers.offsets.stderr)
    }
    this.notifier.signal()
    this.settleResolve()
  }

  deny(reason: string): void {
    this.sandboxRefusal = { mode: 'workspace-write', denied: true }
    this.sandboxRefusalReason = reason
    this.settleWith({ exitCode: 126, signal: null, error: reason })
  }

  kill(): boolean {
    if (this.status !== 'running') return false
    this.requestKill?.()
    return true
  }

  /**
   * 前台投影，按需创建并记忆化。
   *
   * `classify` 在 settled 之后才被调用，因此读到的是执行结束时的首因标志；
   * 若提前取值，`result()` 在命令结束前被调用就会拿到未更新的快照。
   */
  result(classify: () => { timedOut: boolean; aborted: boolean }, spec: ShellExecSpec): Promise<ShellRunResult> {
    this.resultMemo ??= this.settled.then(() => {
      const { timedOut, aborted } = classify()
      const stdout = this.sliceFrom('stdout', 0)
      const stderr = this.sliceFrom('stderr', 0)
      return {
        exitCode: this.exitCode,
        signal: this.signal,
        timedOut,
        aborted: aborted && !timedOut,
        timeoutMs: spec.timeoutMs,
        stdout: {
          text: stdout.text,
          truncated: stdout.lossy || stdout.text.length > spec.stdoutMaxBytes,
        },
        stderr: { text: stderr.text, truncated: stderr.lossy },
        ...(this.sandboxRefusal === undefined ? {} : { sandbox: this.sandboxRefusal }),
      }
    })
    return this.resultMemo
  }
}

export interface RemoteShellExecutorConfig {
  cwd?: string
  requireWorkspaceContext?: boolean
  /** Optional fallback for a standalone deployment without Superagent's orchestrator service. */
  workspaceRepository?: string
  timeoutMs?: number
  maxTimeoutMs?: number
  maxOutputBytes?: number
  graceMs?: number
  /** Must complete the cloud authorization gate before any RPC leaves this host. */
  authorize?: (request: RemoteShellAuthorizationRequest) => Promise<RemoteShellAuthorization>
  /** Structured audit sink; command values are redacted before delivery. */
  audit?: (entry: RemoteShellAuditEntry) => void
  /** Report an outcome record that could not be retained after the process settled. */
  auditFailure?: (error: unknown) => void
  /** Trusted Superagent lookup; returned ticket targets override any caller supplied DSH_EXECUTION_DEVICE_ID. */
  executionDeviceForSession?: (sessionId: string) => string | undefined
}

/** Host-independent facts passed to the authorization provider. */
export interface RemoteShellAuthorizationRequest {
  readonly deviceId: string
  readonly repository?: string
  readonly ticket?: string
  readonly workdir: string
  readonly sessionId?: string
  readonly command: string
  readonly capabilities: readonly ExecutionCapability[]
  readonly signal?: AbortSignal
}

/** Decision reference attached to an execution audit entry. */
export interface RemoteShellAuthorization {
  readonly kind: 'grant' | 'allowed-once'
  readonly policy: 'always' | 'delegate' | 'ask'
  readonly reference: string
  readonly revision: number
}

/** One command decision or terminal process outcome. */
export interface RemoteShellAuditEntry {
  readonly event: 'decision' | 'finished'
  readonly executionId: string
  readonly deviceId: string
  readonly repository?: string
  readonly ticket?: string
  readonly command: string
  readonly directory: string
  readonly capabilities?: readonly ExecutionCapability[]
  readonly policy?: ExecutionPolicyMode
  readonly authorizationRevision?: number
  readonly decision?: 'grant' | 'allowed-once' | 'denied' | 'cancelled'
  readonly reference?: string
  readonly detail?: string
  readonly exitCode?: number | null
  readonly signal?: string | null
  readonly timedOut?: boolean
  readonly aborted?: boolean
  readonly durationMs?: number
}

/**
 * 远程 ShellExecutor。
 *
 * 不是 Cordis Service 本身——由 `plugin-shell.ts` 包装注册，这样单测可以直接
 * 构造它而不依赖宿主。
 */
export class RemoteShellExecutor {
  private readonly hub: RemoteHub
  private readonly config: Required<Pick<RemoteShellExecutorConfig,
    'cwd' | 'requireWorkspaceContext' | 'workspaceRepository' | 'timeoutMs' | 'maxTimeoutMs' | 'maxOutputBytes' | 'graceMs'>>
  private readonly workspaceRepositoryProvider?: () => string | undefined
  private readonly authorize: RemoteShellExecutorConfig['authorize']
  private readonly audit: RemoteShellExecutorConfig['audit']
  private readonly auditFailure: RemoteShellExecutorConfig['auditFailure']
  private readonly executionDeviceForSession: RemoteShellExecutorConfig['executionDeviceForSession']
  private readonly live = new Map<string, RemoteShellProcess>()

  constructor(hub: RemoteHub, config: RemoteShellExecutorConfig = {}, workspaceRepositoryProvider?: () => string | undefined) {
    this.hub = hub
    this.workspaceRepositoryProvider = workspaceRepositoryProvider
    this.authorize = config.authorize
    this.audit = config.audit
    this.auditFailure = config.auditFailure
    this.executionDeviceForSession = config.executionDeviceForSession
    const workspaceRepository = config.workspaceRepository ?? ''
    if (workspaceRepository !== '' && !validRepository(workspaceRepository)) {
      throw new Error('workspaceRepository must be a GitHub owner/name identifier')
    }
    this.config = {
      cwd: config.cwd ?? '/',
      requireWorkspaceContext: config.requireWorkspaceContext ?? false,
      workspaceRepository,
      timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxTimeoutMs: config.maxTimeoutMs ?? DEFAULT_MAX_TIMEOUT_MS,
      maxOutputBytes: config.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
      graceMs: config.graceMs ?? DEFAULT_GRACE_MS,
    }
  }

  /** 补默认值与上限，返回完整 spec。 */
  resolve(request: ShellExecRequest): ShellExecSpec {
    const cfg = this.config
    const sessionId = request.dshEnv?.DSH_SESSION_ID
    const ticketDeviceId = typeof sessionId === 'string' ? this.executionDeviceForSession?.(sessionId) : undefined
    const dshEnv = request.dshEnv === undefined && ticketDeviceId === undefined ? undefined
      : { ...request.dshEnv, ...(ticketDeviceId === undefined ? {} : { DSH_EXECUTION_DEVICE_ID: ticketDeviceId }) }
    return {
      command: request.command,
      workdir: request.workdir ?? cfg.cwd,
      timeoutMs: clamp(request.timeoutMs, 1, cfg.maxTimeoutMs, cfg.timeoutMs),
      onExpiry: request.onExpiry ?? 'kill',
      stdoutMaxBytes: clamp(request.stdoutMaxBytes, 1, cfg.maxOutputBytes, cfg.maxOutputBytes),
      ...request.signal === undefined ? {} : { signal: request.signal },
      ...request.stdin === undefined ? {} : { stdin: request.stdin },
      ...request.env === undefined ? {} : { env: request.env },
      ...dshEnv === undefined ? {} : { dshEnv },
      sandboxPolicy: request.sandboxPolicy,
    }
  }

  /**
   * 把云端算出的绝对路径翻译成执行主机的相对目录标识。
   *
   * super-agent 用 `<executionRoot>/<ticket>` 给每个工单分配目录，这个路径只在
   * agent loop 所在的机器上有意义；执行主机有它自己的根，由 `ready` 上报。
   * Superagent worker 请求携带仓库与 Ticket 标识时，使用 Ticket 标识作为远程
   * 目录，避免插件配置里的默认 cwd 覆盖 Ticket 目录。其他 Session 保持兼容。
   */
  private dirFor(peer: Peer, workdir: string, workspace?: ShellExecParams['workspace']): string {
    if (workspace !== undefined) return workspace.ticket
    const root = peer.workRoot
    if (root !== undefined) {
      // 路径已落在执行主机的根之下时，取相对部分，保留可能的多级子目录。
      const prefix = `${root.replace(/\/+$/, '')}/`
      if (workdir.startsWith(prefix)) return workdir.slice(prefix.length)
    }
    // 否则只保留最后一段：`<任意根>/<ticket>` 的结构由 super-agent 决定。
    return basename(workdir)
  }

  /** 启动远程命令，返回 live handle。 */
  async execute(spec: ShellExecSpec): Promise<ShellExecution> {
    const requestedDeviceId = spec.dshEnv?.DSH_EXECUTION_DEVICE_ID
    if (requestedDeviceId !== undefined && !DEVICE_ID.test(requestedDeviceId)) {
      return rejectedExecution(spec, 'DSH_EXECUTION_DEVICE_ID is invalid')
    }
    let peer: Peer
    try {
      peer = this.hub.peer(requestedDeviceId)
    } catch (error) {
      return rejectedExecution(spec, error instanceof Error ? error.message : String(error))
    }
    const deviceId = peer.deviceId
    if (deviceId === undefined) throw new Error('remote execution device has no authenticated stable identity')
    const executionId = `sh-${randomUUID()}`
    const repository = this.workspaceRepositoryProvider?.() || this.config.workspaceRepository
    const safeCommand = redactExecutionCommand(spec.command)
    const capabilities = requestedCapabilities(spec.command)
    let workspace: ShellExecParams['workspace']
    let remoteEnv: Record<string, string>
    try {
      remoteEnv = buildRemoteEnvironment(spec)
      workspace = workspaceFromEnv({ ...spec.env, ...spec.dshEnv }, repository)
      if (this.config.requireWorkspaceContext && workspace === undefined) {
        throw new Error('Superagent workspace context is missing; refusing to run from the default cwd')
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      this.audit?.({
        event: 'decision', executionId, deviceId, command: safeCommand, directory: basename(spec.workdir), capabilities,
        decision: 'denied', reference: reason,
        exitCode: spec.signal?.aborted === true ? null : 126, signal: null, aborted: spec.signal?.aborted === true,
      })
      return rejectedExecution(spec, reason, spec.signal?.aborted === true)
    }
    const directory = workspace?.ticket ?? basename(spec.workdir)
    if (capabilities.includes('network') && !peer.supportsNetworkProxy) {
      const reason = 'the execution host has no configured network proxy; network-dependent commands are denied before execution'
      this.audit?.({
        event: 'decision', executionId, deviceId, command: safeCommand, directory, capabilities,
        ...workspace === undefined ? {} : { repository: workspace.repository, ticket: workspace.ticket },
        decision: 'denied', reference: reason,
        exitCode: 126, signal: null, aborted: false,
      })
      return rejectedExecution(spec, reason, false, { mode: 'workspace-write', denied: true })
    }
    if (this.authorize === undefined) throw new Error('remote execution authorization provider is unavailable')
    let authorization: RemoteShellAuthorization
    try {
      authorization = await this.authorize({
        deviceId,
        ...workspace === undefined ? {} : { repository: workspace.repository, ticket: workspace.ticket },
        workdir: spec.workdir,
        ...typeof spec.dshEnv?.DSH_SESSION_ID === 'string' ? { sessionId: spec.dshEnv.DSH_SESSION_ID } : {},
        command: spec.command,
        capabilities,
        ...spec.signal === undefined ? {} : { signal: spec.signal },
      })
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      this.audit?.({
        event: 'decision', executionId, deviceId, command: safeCommand, directory, capabilities,
        ...workspace === undefined ? {} : { repository: workspace.repository, ticket: workspace.ticket },
        decision: spec.signal?.aborted === true ? 'cancelled' : 'denied',
        ...(error instanceof ExecutionAuthorizationError ? { policy: error.policy } : {}),
        reference: reason,
        exitCode: spec.signal?.aborted === true ? null : 126, signal: null, aborted: spec.signal?.aborted === true,
      })
      return rejectedExecution(spec, reason, spec.signal?.aborted === true)
    }
    this.audit?.({
      event: 'decision', executionId, deviceId, command: safeCommand, directory, capabilities,
      ...workspace === undefined ? {} : { repository: workspace.repository, ticket: workspace.ticket },
      decision: authorization.kind,
      policy: authorization.policy,
      authorizationRevision: authorization.revision,
      reference: authorization.reference,
    })
    const spawnId = executionId
    const startedAt = Date.now()
    const proc = new RemoteShellProcess(spawnId)
    proc.stdoutCap = spec.stdoutMaxBytes
    this.live.set(spawnId, proc)
    peer.spawns.set(spawnId, proc)

    proc.requestKill = (): void => {
      peer.call(Methods.Terminate, { spawnId, graceMs: this.config.graceMs }, 15_000)
        .catch(() => { /* 进程可能已退出 */ })
    }

    // 首个原因决定分类：定时器先触发就是 timedOut，abort 先触发就是 aborted。
    let timedOut = false
    let aborted = false
    let sandboxRefusal: ShellSandboxInfo | undefined
    let timer: NodeJS.Timeout | undefined
    const onAbort = (): void => { aborted = true; proc.kill() }
    if (spec.signal !== undefined) {
      if (spec.signal.aborted) onAbort()
      else spec.signal.addEventListener('abort', onAbort, { once: true })
    }

    void proc.done.finally(() => {
      if (timer !== undefined) clearTimeout(timer)
      spec.signal?.removeEventListener('abort', onAbort)
      this.live.delete(spawnId)
      peer.spawns.delete(spawnId)
      try {
        this.audit?.({
          event: 'finished', executionId, deviceId, command: safeCommand, directory,
          ...workspace === undefined ? {} : { repository: workspace.repository, ticket: workspace.ticket },
          exitCode: proc.exitCode,
          signal: proc.signal,
          timedOut,
          aborted,
          policy: authorization.policy,
          authorizationRevision: authorization.revision,
          reference: authorization.reference,
          ...(proc.sandboxRefusal === undefined ? {} : {
            decision: 'denied' as const,
            reference: proc.sandboxRefusalReason,
          }),
          durationMs: Date.now() - startedAt,
        })
      } catch (error) {
        this.auditFailure?.(error)
      }
    })

    peer.call(workspace === undefined ? Methods.ShellExec : Methods.WorkspaceExec, {
      spawnId,
      command: spec.command,
      dir: this.dirFor(peer, spec.workdir, workspace),
      ...workspace === undefined ? {} : { workspace },
      capabilities,
      authorization: {
        version: 1,
        revision: authorization.revision,
        decision: authorization.kind,
        policy: authorization.policy,
        reference: authorization.reference,
      },
      env: remoteEnv,
      graceMs: this.config.graceMs,
      ...spec.stdin === undefined ? {} : { stdin: spec.stdin },
    }, workspace === undefined ? 120_000 : WORKSPACE_START_TIMEOUT_MS).then(() => {
      // workspace prepare 可能需要下载仓库；shell timeout 从远程命令真正启动后计时。
      if (aborted) {
        proc.kill()
      } else if (spec.onExpiry === 'kill' && proc.status === 'running') {
        timer = setTimeout(() => { timedOut = true; proc.kill() }, spec.timeoutMs)
      }
    }).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      if (error instanceof RemoteCallError && error.code === RpcErrorCodes.PreparationFailed) {
        proc.push('stderr', Buffer.from(`workspace preparation failed: ${message}\n`), 0)
        proc.settleWith({ exitCode: 1, signal: null })
        return
      }
      if (error instanceof RemoteCallError
        && (error.code === RpcErrorCodes.WorkspaceDenied
          || error.code === RpcErrorCodes.SandboxUnavailable
          || error.code === RpcErrorCodes.SandboxDenied
          || error.code === RpcErrorCodes.CapabilityDenied)) {
        sandboxRefusal = {
          mode: 'workspace-write',
          denied: true,
          ...(error.code === RpcErrorCodes.SandboxUnavailable ? { runnerFailed: true } : {}),
        }
        proc.push('stderr', Buffer.from(`execution denied: ${message}\n`), 0)
        proc.settleWith({ exitCode: 126, signal: null })
        try {
          this.audit?.({
            event: 'decision', executionId, deviceId, command: safeCommand, directory, capabilities,
            ...workspace === undefined ? {} : { repository: workspace.repository, ticket: workspace.ticket },
            decision: 'denied',
            policy: authorization.policy,
            authorizationRevision: authorization.revision,
            reference: authorization.reference,
            detail: `execution host denied the request (${error.code})`,
            exitCode: 126,
            signal: null,
          })
        } catch (auditError) {
          this.auditFailure?.(auditError)
        }
        return
      }
      proc.push('stderr', Buffer.from(`spawn failed: ${message}\n`), Number.MAX_SAFE_INTEGER)
      proc.settleWith({ exitCode: null, signal: null })
    })

    const execution: ShellExecution = {
      get status(): ShellProcessStatus { return proc.status },
      get exitCode(): number | null { return proc.exitCode },
      get signal(): NodeJS.Signals | null { return proc.signal },
      get done(): Promise<void> { return proc.done },
      get observed() {
        return { stdout: proc.observedReader('stdout'), stderr: proc.observedReader('stderr') }
      },
      readOutput: (): ShellProcessRead => proc.readOutput(),
      kill: (): boolean => proc.kill(),
      result: async (): Promise<ShellRunResult> => {
        const result = await proc.result(() => ({ timedOut, aborted }), spec)
        return sandboxRefusal === undefined ? result : { ...result, sandbox: sandboxRefusal }
      },
    }

    return execution
  }

  /** teardown：终止所有仍在运行的远程进程。 */
  dispose(): void {
    for (const [, proc] of this.live) {
      try { proc.kill() } catch { /* 已退出 */ }
    }
    this.live.clear()
  }
}

/** Reject credential-named cloud environment values before constructing a daemon RPC. */
function buildRemoteEnvironment(spec: ShellExecSpec): Record<string, string> {
  const env: Record<string, string> = { ...ENV_OVERRIDES, ...spec.env, ...spec.dshEnv }
  for (const key of Object.keys(env)) {
    if (key.startsWith('DSH_')) delete env[key]
  }
  const credentialKey = Object.keys(env).find(key => CREDENTIAL_ENV_KEY.test(key))
  if (credentialKey !== undefined) {
    throw new Error(`remote Shell does not forward credential-shaped environment variable ${credentialKey}`)
  }
  return env
}

/** Return a normal Shell result for a request denied before any remote process starts. */
function rejectedExecution(spec: ShellExecSpec, reason: string, aborted = false, sandbox?: ShellSandboxInfo): ShellExecution {
  const proc = new RemoteShellProcess(`denied-${Date.now().toString(36)}`)
  proc.stdoutCap = spec.stdoutMaxBytes
  proc.push('stderr', Buffer.from(`${aborted ? 'execution cancelled' : 'execution denied'}: ${reason}\n`), 0)
  proc.settleWith({ exitCode: aborted ? null : 126, signal: null })
  return {
    get status(): ShellProcessStatus { return proc.status },
    get exitCode(): number | null { return proc.exitCode },
    get signal(): NodeJS.Signals | null { return proc.signal },
    get done(): Promise<void> { return proc.done },
    get observed() {
      return { stdout: proc.observedReader('stdout'), stderr: proc.observedReader('stderr') }
    },
    readOutput: (): ShellProcessRead => proc.readOutput(),
    kill: (): boolean => proc.kill(),
    result: async (): Promise<ShellRunResult> => {
      const result = await proc.result(() => ({ timedOut: false, aborted }), spec)
      return sandbox === undefined ? result : { ...result, sandbox }
    },
  }
}

/** Conservatively describe the capabilities every model-issued Shell command may use. */
function requestedCapabilities(command: string): ExecutionCapability[] {
  const capabilities: ExecutionCapability[] = ['workspace-read', 'workspace-write', 'process']
  if (/(?:https?:\/\/|\b(?:curl|wget|ssh|scp|sftp|nc|ncat|npm|pnpm|yarn|pip|cargo|go\s+get|git\s+(?:clone|fetch|pull|push))\b)/i.test(command)) {
    capabilities.push('network')
  }
  if (/(?:\/dev\/|\b(?:usb|bluetooth|gpio|serial)\b)/i.test(command)) capabilities.push('device')
  return capabilities
}
