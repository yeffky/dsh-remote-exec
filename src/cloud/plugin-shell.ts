/**
 * dsh-remote-exec：shell 插件
 *
 * 把 `ctx.shell` 换成远程实现，使 `tool-bash` 的命令在执行主机上运行，而
 * `ctx.subprocess`（setup 探测、会话恢复）保持本地。
 *
 * 配置：
 *   - id: bash-remote
 *     name: dsh-remote-exec
 *     config:
 *       cwd: /work
 *       requireWorkspaceContext: true
 *       timeoutMs: 5000
 *       maxTimeoutMs: 5000
 *
 * 连接由 `dsh-remote-exec/hub` 条目提供（`ctx.remoteExecHub`）。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ShellExecRequest, ShellExecSpec, ShellExecution } from '@deepseek-ai/dsh-shell'
import { ShellExecutor } from '@deepseek-ai/dsh-shell'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-user-approval'
import z from '@deepseek-ai/schemastery'
import { AuditJournal } from './audit-journal.ts'
import {
  decideExecutionAuthorization,
  ExecutionAuthorizationError,
  redactExecutionCommand,
} from './execution-policy.ts'
import type { RemoteHub } from './hub.ts'
import { RemoteShellExecutor } from './shell-remote.ts'
import { McpApprovalError } from './mcp-approval.ts'
import { FeishuMcpApprovalGateway } from './mcp-approval-feishu.ts'

export const Config: ReturnType<typeof z.object> = z.object({
  cwd: z.string().default('/').description('默认工作目录；每次执行的 workdir 可覆盖它。'),
  workspaceRepository: z.string().default('').description('独立部署时使用的备用 GitHub 仓库（owner/name）；Superagent 的 GitHub Source 绑定优先。'),
  requireWorkspaceContext: z.boolean().default(false).description('专用于 Superagent 时要求每条命令都能解析出仓库与 Ticket 身份，缺少时拒绝默认 cwd。'),
  timeoutMs: z.number().default(120_000).description('默认超时，毫秒。'),
  maxTimeoutMs: z.number().default(600_000).description('超时上限，毫秒。'),
  maxOutputBytes: z.number().default(65_536).description('标准输出采集上限，字节。'),
  graceMs: z.number().default(3_000).description('SIGTERM 到 SIGKILL 的宽限期，毫秒。'),
  auditDirectory: z.string().default('').description('远程执行 JSONL 审计目录；留空时只写宿主服务日志。'),
  auditRetentionDays: z.number().default(30).description('本机 JSONL 审计保留天数，范围 1 到 3650。'),
  feishuApprovalCli: z.string().default('').description('Feishu bot-only lark-cli 路径；留空时 MCP 人工审批失败关闭。'),
  feishuApprovalChatId: z.string().default('').description('审批卡片投递群的 chat_id（oc_...）。'),
  feishuApprovalApprovers: z.array(z.string()).default([]).description('唯一可决定 MCP 审批的 Feishu open_id 白名单（ou_...）。'),
  feishuApprovalTtlMs: z.number().default(300_000).description('Feishu MCP 审批有效期，毫秒，范围 1000 至 1800000。'),
})

export type ConfigType = {
  cwd: string
  workspaceRepository: string
  requireWorkspaceContext: boolean
  timeoutMs: number
  maxTimeoutMs: number
  maxOutputBytes: number
  graceMs: number
  auditDirectory: string
  auditRetentionDays: number
  feishuApprovalCli?: string
  feishuApprovalChatId?: string
  feishuApprovalApprovers?: string[]
  feishuApprovalTtlMs?: number
}

export const name = 'dsh-remote-exec-shell'
/** 依赖连接服务；缺少时本条目保持 pending 而不是自行监听端口。 */
export const inject: string[] = ['remoteExecHub', 'agents', 'approval']

/**
 * Cordis 插件入口。
 *
 * 继承 `ShellExecutor` 并注册为 `ctx.shell`。一个 Context 只能有一个 shell
 * 实现，因此部署时需禁用本地实现（`bash-sandbox` / `bash-local`）。
 */
export function apply(ctx: Context, config: ConfigType): void {
  // 服务值是 RemoteExecHub 实例，底层连接在其 hub 字段上。
  // 用属性访问而非 ctx.get：cordis 的 Proxy 只在属性读取时按 inject 解析服务。
  const service = (ctx as unknown as { remoteExecHub?: {
    hub?: RemoteHub
    setMcpApprovalReader?: (reader: (() => unknown[]) | undefined) => void
  } }).remoteExecHub
  const hub = service?.hub
  if (hub === undefined) throw new Error('dsh-remote-exec: 缺少 remoteExecHub，请先加载 dsh-remote-exec/hub')
  const remoteHub = hub
  const auditJournal = new AuditJournal(config.auditDirectory, config.auditRetentionDays)
  const feishuApprovalReady = Boolean(config.feishuApprovalCli && config.feishuApprovalChatId
    && config.feishuApprovalApprovers?.length)
  const feishuApproval = feishuApprovalReady ? new FeishuMcpApprovalGateway({
    cli: config.feishuApprovalCli!, chatId: config.feishuApprovalChatId!,
    approvers: config.feishuApprovalApprovers!, ttlMs: config.feishuApprovalTtlMs ?? 300_000,
    logger: ctx.logger,
  }) : undefined
  if (feishuApproval) {
    service?.setMcpApprovalReader?.(() => feishuApproval.listApprovals())
    ctx.effect(() => {
      void feishuApproval.start().catch(error => {
        ctx.logger?.error?.('dsh-remote-exec: Feishu MCP approval failed to start', error)
      })
      return async () => {
        service?.setMcpApprovalReader?.(undefined)
        await feishuApproval.stop()
      }
    }, 'Feishu MCP approval WebSocket consumer')
  }
  remoteHub.setEnvironmentApprovalProvider(async (request, mode, revision) => {
    if (request.sessionId === undefined) return undefined
    const agent = ctx.agents.get(SessionId(request.sessionId))
    if (agent === undefined) return undefined
    if (mode === 'delegate') {
      try {
        const presets = ctx.get('permissionPresets') as { current(session: object): string } | undefined
        if (presets?.current(agent.session) === 'auto') return {
          version: 1, revision, decision: 'allowed-once', policy: 'delegate',
          reference: `DSH Auto Review: ${request.provider}/${request.capability}/${request.operation}`,
        }
      } catch (error) {
        ctx.logger?.debug?.('dsh-remote-exec: DSH Auto Review is unavailable; escalating to user approval', String(error))
      }
    }
    if (feishuApproval) {
      const authorization = await feishuApproval.requestEnvironment(request, mode, revision)
      if (remoteHub.authorizationSnapshot().revision !== revision) return undefined
      return authorization
    }
    let outcome: Awaited<ReturnType<typeof ctx.approval.request>>
    try {
      outcome = await ctx.approval.request({
        agent,
        toolName: 'environment.invoke',
        reason: `Remote capability operation requires ${mode} approval.\nDevice: ${request.deviceId}\nTask: ${request.taskId}\nStep: ${request.stepId}\nCapability: ${request.provider}/${request.capability}\nOperation: ${request.operation}`,
        ...request.signal === undefined ? {} : { signal: request.signal },
      })
    } catch (error) {
      ctx.logger?.info?.('dsh-remote-exec: environment operation approval failed', error instanceof Error ? error.message : String(error))
      return undefined
    }
    if (outcome !== 'allowed-once' || remoteHub.authorizationSnapshot().revision !== revision) return undefined
    return {
      version: 1, revision, decision: 'allowed-once', policy: mode,
      reference: `user approval: ${request.provider}/${request.capability}/${request.operation}`,
    }
  }, feishuApproval ? 10 : 0)
  if (feishuApproval) remoteHub.setMcpApprovalProvider(async (request, mode, revision) => {
    if (request.sessionId === undefined) {
      throw new McpApprovalError('approval_unavailable', 'MCP approval has no Worker session binding')
    }
    const agent = ctx.agents.get(SessionId(request.sessionId))
    if (agent === undefined) {
      throw new McpApprovalError('approval_unavailable', 'MCP approval Worker session is no longer active')
    }
    if (mode === 'delegate') {
      try {
        const presets = ctx.get('permissionPresets') as { current(session: object): string } | undefined
        if (presets?.current(agent.session) === 'auto') return {
          version: 1, revision, decision: 'allowed-once', policy: 'delegate',
          reference: `DSH Auto Review: ${request.serverId}/${request.toolName}`,
        }
      } catch (error) {
        ctx.logger?.debug?.('dsh-remote-exec: MCP Auto Review is unavailable; escalating to user approval', String(error))
      }
    }
    if (!feishuApproval) throw new McpApprovalError('approval_unavailable', 'Feishu MCP approval is not configured')
    const authorization = await feishuApproval.request(request, mode, revision)
    if (remoteHub.authorizationSnapshot().revision !== revision) {
      throw new McpApprovalError('approval_stale', 'Authorization changed while MCP approval was pending')
    }
    return authorization
  })

  // Superagent already owns the canonical repository binding. Read it through
  // its optional SourceHost seam so a Superagent profile does not duplicate it.
  // Standalone deployments can still use workspaceRepository as a fallback.
  const repositoryFromOrchestrator = (): string | undefined => {
    try {
      const orchestrator = ctx.get('orchestrator') as { context?: (kind: { kind: string; health: string[] }) => {
        deployment?: { repository?: string }
      } } | undefined
      const repository = orchestrator?.context?.({ kind: 'github', health: [] }).deployment?.repository
      return typeof repository === 'string' && repository !== '' ? repository : undefined
    } catch { return undefined }
  }
  const remote = new RemoteShellExecutor(remoteHub, {
    cwd: config.cwd,
    workspaceRepository: config.workspaceRepository,
    requireWorkspaceContext: config.requireWorkspaceContext,
    timeoutMs: config.timeoutMs,
    maxTimeoutMs: config.maxTimeoutMs,
    maxOutputBytes: config.maxOutputBytes,
    graceMs: config.graceMs,
    executionDeviceForSession: sessionId => {
      try {
        const orchestrator = ctx.get('orchestrator') as { executionDeviceId?: (id: string) => string | undefined } | undefined
        return orchestrator?.executionDeviceId?.(sessionId)
      } catch { return undefined }
    },
    authorize: async (request) => {
      const policy = remoteHub.authorizationSnapshot()
      const decision = decideExecutionAuthorization(
        request,
        policy.grants,
      )
      if (decision.kind === 'denied') {
        ctx.logger?.info?.('dsh-remote-exec: 执行策略拒绝', JSON.stringify({
          deviceId: request.deviceId,
          repository: request.repository,
          ticket: request.ticket,
          capabilities: request.capabilities,
          mode: decision.mode,
        }))
        throw new ExecutionAuthorizationError(decision.reason === 'local-device-confirmation'
          ? 'remote Shell execution requires explicit authorization on the execution device'
          : 'remote Shell execution denied by the effective policy', decision.mode)
      }
      if (decision.kind === 'granted') return {
        kind: 'grant', policy: decision.mode, reference: decision.grantId, revision: policy.revision,
      }
      if (request.sessionId === undefined) throw new ExecutionAuthorizationError('approval requires a live DSH session', decision.mode)
      const agent = ctx.agents.get(SessionId(request.sessionId))
      if (agent === undefined) throw new ExecutionAuthorizationError('approval requires the live Agent for this DSH session', decision.mode)
      const session = agent.session
      if (decision.mode === 'delegate') {
        try {
          const presets = ctx.get('permissionPresets') as { current(session: object): string } | undefined
          if (presets?.current(session) === 'auto') return {
            kind: 'allowed-once', policy: decision.mode, reference: 'DSH Auto Review', revision: policy.revision,
          }
        } catch (error) {
          ctx.logger?.debug?.('dsh-remote-exec: DSH Auto Review is unavailable; escalating to user approval', String(error))
        }
      }
      const redactedCommand = redactExecutionCommand(request.command)
      const command = redactedCommand.length > 4_000 ? `${redactedCommand.slice(0, 4_000)}…` : redactedCommand
      const scope = request.repository === undefined
        ? `directory ${request.workdir.split(/[\\/]/).filter(Boolean).at(-1) ?? '.'}`
        : `${request.repository}${request.ticket === undefined ? '' : ` (Ticket ${request.ticket})`}`
      let outcome: Awaited<ReturnType<typeof ctx.approval.request>>
      try {
        outcome = await ctx.approval.request({
          agent,
          toolName: 'bash',
          reason: `Remote execution on device ${request.deviceId} requires ${decision.mode} approval.\nScope: ${scope}\nCapabilities: ${request.capabilities.join(', ')}\nCommand:\n${command}`,
          ...request.signal === undefined ? {} : { signal: request.signal },
        })
      } catch (error) {
        throw new ExecutionAuthorizationError(error instanceof Error ? error.message : String(error), decision.mode)
      }
      if (outcome === 'allowed-once' && remoteHub.authorizationSnapshot().revision !== policy.revision) {
        throw new ExecutionAuthorizationError('execution policy changed while approval was pending; retry under the current policy', decision.mode)
      }
      ctx.logger?.info?.('dsh-remote-exec: 执行审批结果', JSON.stringify({
        deviceId: request.deviceId,
        repository: request.repository,
        ticket: request.ticket,
        capabilities: request.capabilities,
        mode: decision.mode,
        outcome,
      }))
      if (outcome !== 'allowed-once') throw new ExecutionAuthorizationError(`remote Shell execution approval ${outcome}`, decision.mode)
      return {
        kind: 'allowed-once', policy: decision.mode,
        reference: `user approval: ${decision.mode}`, revision: policy.revision,
      }
    },
    audit: entry => {
      const safeEntry = entry.reference === undefined
        ? entry
        : { ...entry, reference: redactExecutionCommand(entry.reference) }
      auditJournal.append(safeEntry)
      ctx.logger?.info?.('dsh-remote-exec: execution audit', JSON.stringify(safeEntry))
    },
    auditFailure: error => { ctx.logger?.error?.('dsh-remote-exec: unable to persist execution outcome', error) },
  }, repositoryFromOrchestrator)

  class RemoteShellService extends ShellExecutor {
    /** Keep profile composition stable; execution still requires a bubblewrap-ready peer. */
    override get sandboxMode(): 'workspace-write' {
      return 'workspace-write'
    }

    override resolve(request: ShellExecRequest): ShellExecSpec {
      return remote.resolve(request)
    }

    override execute(spec: ShellExecSpec): Promise<ShellExecution> {
      return remote.execute(spec)
    }
  }

  // ShellExecutor 的构造函数固定注册为 ctx.shell，无需传服务名。
  new RemoteShellService(ctx)

  ctx.effect(() => () => { remote.dispose() }, 'remote shell teardown')
  ctx.logger?.info?.('dsh-remote-exec: ctx.shell 已替换为远程实现')
}

export default apply
