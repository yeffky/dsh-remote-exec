/**
 * dsh-remote-exec：连接服务
 *
 * 把执行设备的连接管理注册为 `ctx.remoteExecHub`，使同一进程内的多个插件条目
 * 共享一条连接，而无需借助 `globalThis`。
 *
 * 为什么拆成独立条目：worker preset 运行在 `isolate` 作用域内，看不到主 Context
 * 的普通服务；把连接做成命名服务后，`isolate` 内的条目仍能按名解析到它。
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { RemoteHub } from './hub.ts'
import type { CapabilityManifest, CapabilitySnapshot } from '../shared/capabilities.ts'
import type { ExecutionCapabilityStatus, ExecutionDevice, ExecutionDeviceStatus, McpToolInvocationRequest } from './hub.ts'
import type { EnvironmentGrant, ExecutionGrant, McpGrant } from './execution-policy.ts'
import type { EnvironmentInvocationRequest } from './hub.ts'
import type { CreateDeliveryInput, DeliveryRecord } from './delivery-store.ts'
import type { EnvironmentProgressParams, EnvironmentResultParams, JsonValue, McpToolsListResult } from '../shared/protocol.ts'
import { AuditJournal } from './audit-journal.ts'
import type { McpApprovalRecordView } from './mcp-approval-feishu.ts'

export const Config: ReturnType<typeof z.object> = z.object({
  port: z.number().default(7777).description('WebSocket 监听端口；端侧 daemon 主动连接此处。'),
  host: z.string().default('127.0.0.1')
    .description('监听地址。容器内需 0.0.0.0 才能被 Docker 端口映射转发；默认只监听本机。'),
  token: z.string().default('').description('已弃用：不参与设备认证。必须配置 devices 中的设备专属令牌。'),
  devices: z.array(z.object({
    id: z.string().description('稳定设备 ID，需与 daemon 的 --device-id 一致。'),
    name: z.string().default('').description('client 页面显示名称。'),
    token: z.string().description('该设备独有的 Bearer 凭据。'),
    hostRole: z.union(['shell', 'typed', 'mobile'] as const).default('shell')
      .description('设备允许的协议角色；typed/mobile 设备不能使用 Shell RPC。'),
  })).default([]).description('执行设备清单与设备专属凭据。'),
  compatibilityMode: z.union(['reject', 'shell-only'] as const).default('reject')
    .description('旧协议 daemon 的过渡策略；shell-only 仅允许协议 v4 继续使用旧 Shell RPC，不提供能力调用。'),
  authorization: z.object({
    grants: z.array(z.object({
      id: z.string(), deviceId: z.string(), repository: z.string(),
      capabilities: z.array(z.union(['workspace-read', 'workspace-write', 'process', 'network', 'device'] as const)),
      mode: z.union(['always', 'delegate', 'ask', 'never'] as const).default('always'),
      expiresAt: z.string(), revokedAt: z.union([z.string(), null] as const),
    })).default([]),
    environmentGrants: z.array(z.object({
      id: z.string(), deviceId: z.string(), provider: z.string(), capability: z.string(),
      projectId: z.union([z.string(), null] as const), taskId: z.union([z.string(), null] as const),
      scope: z.union([z.string(), null] as const),
      mode: z.union(['always', 'delegate', 'ask', 'never'] as const), expiresAt: z.string(),
      preapprovedOperations: z.union([z.array(z.object({ id: z.string(), version: z.string() })), null] as const),
      revokedAt: z.union([z.string(), null] as const),
    })).default([]),
    mcpGrants: z.array(z.object({
      id: z.string(), deviceId: z.string(), serverId: z.string(), toolName: z.string(),
      projectId: z.union([z.string(), null] as const), taskId: z.union([z.string(), null] as const),
      mode: z.union(['always', 'delegate', 'ask', 'never'] as const), expiresAt: z.string(),
      revokedAt: z.union([z.string(), null] as const),
    })).default([]),
  }).default({ grants: [], mcpGrants: [] }),
  authorizationFile: z.string().default('').description('授权规则持久化 JSON 文件；留空表示仅在当前进程保留。'),
  auditDirectory: z.string().default('').description('Shell 与 typed capability invocation 的 JSONL 审计目录；留空时只写宿主日志。'),
  auditRetentionDays: z.number().default(30).description('审计保留天数，范围 1 到 3650。'),
  delivery: z.object({
    directory: z.string().default('').description('artifact 私有存储目录；留空时关闭手机交付 API。'),
    createEnabled: z.boolean().default(true).description('是否接受新的 artifact 交付；关闭后已有交付仍可读取与取消。'),
    maxArtifactBytes: z.number().default(104_857_600).description('单个 artifact 最大字节数。'),
    maxStoredBytes: z.number().default(1_073_741_824).description('活动 artifact 总存储上限字节数。'),
    retentionDays: z.number().default(30).description('artifact 过期后的保留天数，范围 1 到 3650。'),
    grantTtlMs: z.number().default(60_000).description('单次下载 grant 有效期，范围 1000 到 900000 毫秒。'),
    unifiedPush: z.object({
      enabled: z.boolean().default(false).description('是否通过 UnifiedPush 提交提醒；推送失败不会改变交付状态。'),
      serverUrl: z.string().default('').description('自托管 ntfy 的 HTTPS origin。'),
      subject: z.string().default('').description('VAPID subject，例如 mailto:admin@example.com。'),
      vapidPublicKey: z.string().default('').description('服务端 VAPID 公钥，提供给 Android connector。'),
      vapidPrivateKey: z.string().default('').description('服务端 VAPID 私钥。'),
      atRestKey: z.string().default('').description('用于加密设备 push 注册的 32-byte base64 密钥。'),
      allowedPrivateAddresses: z.array(z.string()).default([])
        .description('自托管 push server 经 DNS 解析到私有网络时允许的精确 IP 地址。'),
    }).default({ enabled: false, serverUrl: '', subject: '', vapidPublicKey: '', vapidPrivateKey: '', atRestKey: '', allowedPrivateAddresses: [] }),
  }).default({ directory: '' }),
  network: z.object({
    allowedDomains: z.array(z.string()).default([]),
  }).default({ allowedDomains: [] }).description('云端受控 HTTPS 出站代理允许的域名；支持精确域名和 *.example.com 子域模式。'),
})

export type ConfigType = {
  port: number
  host: string
  token: string
  devices?: { id: string; name: string; token: string; hostRole?: 'shell' | 'typed' | 'mobile' }[]
  compatibilityMode?: 'reject' | 'shell-only'
  authorization?: {
    grants: Array<Omit<ExecutionGrant, 'revokedAt'> & { revokedAt?: string | null }>
    environmentGrants: Array<Omit<EnvironmentGrant, 'projectId' | 'taskId' | 'scope' | 'preapprovedOperations' | 'revokedAt'> & {
      projectId?: string | null; taskId?: string | null; scope?: string | null
      preapprovedOperations?: EnvironmentGrant['preapprovedOperations'] | null; revokedAt?: string | null
    }>
    mcpGrants: Array<Omit<McpGrant, 'projectId' | 'taskId' | 'revokedAt'> & {
      projectId?: string | null; taskId?: string | null; revokedAt?: string | null
    }>
  }
  authorizationFile?: string
  auditDirectory?: string
  auditRetentionDays?: number
  delivery?: {
    directory: string; maxArtifactBytes?: number; maxStoredBytes?: number; retentionDays?: number; grantTtlMs?: number
    createEnabled?: boolean
    unifiedPush?: {
      enabled?: boolean; serverUrl: string; subject: string; vapidPublicKey: string; vapidPrivateKey: string
      atRestKey: string; allowedPrivateAddresses?: string[]
    }
  }
  network?: { allowedDomains: string[] }
}

export const name = 'dsh-remote-exec-hub'
/** 无依赖：本服务是被其他条目消费的基础设施。 */
export const inject: string[] = []

/**
 * 连接服务。
 *
 * `Service` 的构造会把实例注册到 `ctx` 的指定名字下，并在所属 fiber 卸载时自动
 * 注销，因此不需要手写 `provide`。服务值就是本实例，`hub` 暴露底层连接对象。
 */
export class RemoteExecHub extends Service<never> {
  readonly hub: RemoteHub
  private mcpApprovalReader?: () => McpApprovalRecordView[]

  constructor(ctx: Context, config: ConfigType) {
    super(ctx, 'remoteExecHub')
    const audit = new AuditJournal(config.auditDirectory ?? '', config.auditRetentionDays ?? 30)
    this.hub = new RemoteHub({
      port: config.port,
      host: config.host,
      token: config.token,
      devices: config.devices ?? [],
      compatibilityMode: config.compatibilityMode ?? 'reject',
      authorization: {
        grants: (config.authorization?.grants ?? []).map(grant => ({
          id: grant.id, deviceId: grant.deviceId, repository: grant.repository,
          capabilities: grant.capabilities, expiresAt: grant.expiresAt,
          ...(typeof grant.revokedAt === 'string' ? { revokedAt: grant.revokedAt } : {}),
        })),
        environmentGrants: (config.authorization?.environmentGrants ?? []).map(grant => {
          if (grant.scope !== undefined && grant.scope !== null && grant.scope !== 'device') {
            throw new TypeError(`environment grant ${grant.id} has an unsupported resource scope`)
          }
          return {
            id: grant.id, deviceId: grant.deviceId, provider: grant.provider, capability: grant.capability,
            ...(typeof grant.projectId === 'string' ? { projectId: grant.projectId } : {}),
            ...(typeof grant.taskId === 'string' ? { taskId: grant.taskId } : {}),
            ...(grant.scope === 'device' ? { scope: 'device' as const } : {}),
            mode: grant.mode, expiresAt: grant.expiresAt,
            ...(Array.isArray(grant.preapprovedOperations) ? { preapprovedOperations: grant.preapprovedOperations } : {}),
            ...(typeof grant.revokedAt === 'string' ? { revokedAt: grant.revokedAt } : {}),
          }
        }),
        mcpGrants: (config.authorization?.mcpGrants ?? []).map(grant => ({
          id: grant.id, deviceId: grant.deviceId, serverId: grant.serverId, toolName: grant.toolName,
          ...(typeof grant.projectId === 'string' ? { projectId: grant.projectId } : {}),
          ...(typeof grant.taskId === 'string' ? { taskId: grant.taskId } : {}),
          mode: grant.mode, expiresAt: grant.expiresAt,
          ...(typeof grant.revokedAt === 'string' ? { revokedAt: grant.revokedAt } : {}),
        })),
      },
      authorizationFile: config.authorizationFile === '' ? undefined : config.authorizationFile,
      ...(config.delivery?.directory === undefined || config.delivery.directory === '' ? {} : {
        delivery: {
          directory: config.delivery.directory,
          maxArtifactBytes: config.delivery.maxArtifactBytes ?? 104_857_600,
          maxStoredBytes: config.delivery.maxStoredBytes ?? 1_073_741_824,
          retentionDays: config.delivery.retentionDays ?? 30,
          grantTtlMs: config.delivery.grantTtlMs ?? 60_000,
          createEnabled: config.delivery.createEnabled ?? true,
          ...(config.delivery.unifiedPush?.enabled === true ? {
            unifiedPush: {
              serverUrl: config.delivery.unifiedPush.serverUrl,
              subject: config.delivery.unifiedPush.subject,
              vapidPublicKey: config.delivery.unifiedPush.vapidPublicKey,
              vapidPrivateKey: config.delivery.unifiedPush.vapidPrivateKey,
              atRestKey: config.delivery.unifiedPush.atRestKey,
              allowedPrivateAddresses: config.delivery.unifiedPush.allowedPrivateAddresses,
            },
          } : {}),
        },
      }),
      onEnvironmentAudit: entry => {
        audit.append(entry)
        ctx.logger?.info?.('dsh-remote-exec: capability invocation audit', JSON.stringify(entry))
      },
      onMcpAudit: entry => {
        audit.append(entry)
        ctx.logger?.info?.('dsh-remote-exec: MCP tool invocation audit', JSON.stringify(entry))
      },
      network: { allowedDomains: config.network?.allowedDomains ?? [] },
      onPeer: (peer) => { ctx.logger?.info?.('dsh-remote-exec: 端侧设备接入 id=%s', peer.id) },
    })
    ctx.effect(() => () => { this.hub.close() }, 'remote exec hub teardown')
    ctx.logger?.info?.('dsh-remote-exec: hub 监听 ws://%s:%s', config.host, config.port)
  }

  /** List authenticated online execution devices and their safe capability summary. */
  listDevices(): ExecutionDevice[] { return this.hub.listDevices() }

  /** List configured execution devices with safe connection and heartbeat status, including offline devices. */
  listDeviceStatuses(): ExecutionDeviceStatus[] { return this.hub.listDeviceStatuses() }

  /** List advertised capabilities without revealing host paths or provider secrets. */
  listCapabilities(deviceId?: string): ExecutionCapabilityStatus[] {
    return this.hub.listCapabilities(deviceId)
  }

  /** Read redacted MCP approval history. The one-time nonce and call fingerprint never leave the gateway. */
  setMcpApprovalReader(reader: (() => McpApprovalRecordView[]) | undefined): void { this.mcpApprovalReader = reader }
  listMcpApprovals(): McpApprovalRecordView[] { return this.mcpApprovalReader?.() ?? [] }

  /** Read execution routes without probing a daemon with a command. */
  workerExecutionInventory(boundShellDeviceId?: string) {
    const devices = this.listDeviceStatuses()
    const candidates = devices.filter(device => device.shellEligible
      && (boundShellDeviceId === undefined || device.id === boundShellDeviceId))
    const selected = candidates.length === 1 ? candidates[0] : undefined
    return {
      localRuntime: { scope: 'superagent-host', platform: process.platform, arch: process.arch },
      remoteShell: {
        status: selected ? 'ready' : candidates.length === 0 ? 'unavailable' : 'selection-required',
        boundDeviceId: boundShellDeviceId ?? null,
        deviceId: selected?.id ?? null,
      },
      devices,
      capabilities: this.listCapabilities(),
    }
  }

  /** Resolve operation versions and limits on the Hub, using caller-supplied trusted Ticket context. */
  async invokeWorkerCapability(scope: { readonly taskId: string; readonly sessionId: string }, target: {
    readonly deviceId: string; readonly provider: string; readonly capability: string; readonly snapshotId: string;
    readonly operation: string; readonly input: Readonly<Record<string, JsonValue>>;
  }, signal?: AbortSignal): Promise<EnvironmentResultParams> {
    signal?.throwIfAborted()
    const current = this.listCapabilities(target.deviceId).find(item => item.provider === target.provider
      && item.capability === target.capability && item.snapshotId === target.snapshotId && item.status === 'ready')
    if (current === undefined) throw new Error('Capability is not ready on this snapshot. Refresh execution discovery.')
    const manifest = await this.getCapabilityManifest(target.deviceId, target.provider, target.capability, target.snapshotId)
    const operation = manifest.operations.find(item => item.id === target.operation)
    if (operation === undefined) throw new Error('Operation is not declared by this capability')
    signal?.throwIfAborted()
    const invocationId = randomUUID()
    return await this.invokeEnvironment({
      ...target, ...scope, invocationId, stepId: invocationId, idempotencyKey: invocationId,
      capabilityVersion: manifest.version, operationVersion: operation.version, limits: operation.limits,
      expiresAt: new Date(Date.now() + operation.limits.timeoutMs).toISOString(),
    }, signal === undefined ? {} : { signal })
  }

  listMcpTools(deviceId: string, signal?: AbortSignal): Promise<McpToolsListResult> {
    return this.hub.listMcpTools(deviceId, signal)
  }

  /** List dynamic MCP tools on one exact device under the current ticket context. */
  listWorkerMcpTools(scope: { readonly taskId: string; readonly sessionId: string }, deviceId: string,
    signal?: AbortSignal): Promise<McpToolsListResult> {
    signal?.throwIfAborted()
    if (!scope.taskId || !scope.sessionId) throw new TypeError('MCP discovery requires an active Ticket scope')
    return this.hub.listMcpTools(deviceId, signal)
  }

  /** Invoke one dynamic MCP tool with trusted Ticket identity supplied by the Worker host. */
  invokeWorkerMcpTool(scope: { readonly taskId: string; readonly sessionId: string }, target: {
    readonly deviceId: string
    readonly serverId: string
    readonly toolName: string
    readonly catalogVersion: string
    readonly schemaHash: string
    readonly arguments: Readonly<Record<string, JsonValue>>
    readonly timeoutMs: number
  }, signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (!scope.taskId || !scope.sessionId) throw new TypeError('MCP invocation requires an active Ticket scope')
    const request: McpToolInvocationRequest = { ...scope, ...target, invocationId: randomUUID() }
    return this.hub.invokeMcpTool(request, signal === undefined ? {} : { signal })
  }

  invokeMcpTool(request: McpToolInvocationRequest, signal?: AbortSignal) {
    return this.hub.invokeMcpTool(request, signal === undefined ? {} : { signal })
  }

  /** Read an immutable summary snapshot for one device. */
  capabilitySnapshot(deviceId: string, snapshotId?: string): CapabilitySnapshot | undefined {
    return this.hub.getCapabilitySnapshot(deviceId, snapshotId)
  }

  /** Recall a single detailed manifest for a worker step. */
  getCapabilityManifest(deviceId: string, provider: string, capability: string,
    snapshotId?: string): Promise<CapabilityManifest> {
    return this.hub.getCapabilityManifest(deviceId, provider, capability, snapshotId)
  }

  /** Invoke one registered typed operation under an active exact-scope capability grant. */
  invokeEnvironment(request: EnvironmentInvocationRequest, options: {
    readonly signal?: AbortSignal; readonly onProgress?: (progress: EnvironmentProgressParams) => void
  } = {}): Promise<EnvironmentResultParams> {
    return this.hub.invokeEnvironment(request, options)
  }

  /** Create one explicitly selected artifact delivery to an authorized mobile device. */
  createDelivery(input: Omit<CreateDeliveryInput, 'authorization'> & { readonly provider: string; readonly capability: string }): DeliveryRecord {
    return this.hub.createDelivery(input)
  }

  /** Cancel a delivery and invalidate any active download grant. */
  cancelDelivery(id: string): DeliveryRecord {
    return this.hub.cancelDelivery(id)
  }

  /** Read both legacy Shell and generic capability grants with one optimistic revision. */
  authorizationSnapshot(): { revision: number; grants: ExecutionGrant[]; environmentGrants: EnvironmentGrant[]; mcpGrants: McpGrant[] } {
    return this.hub.authorizationSnapshot()
  }

  /** Replace the policy document atomically while preserving daemon-local hard limits. */
  updateAuthorization(revision: number, grants: readonly ExecutionGrant[], environmentGrants: readonly EnvironmentGrant[], mcpGrants?: readonly McpGrant[]) {
    return this.hub.updateAuthorization(revision, grants, environmentGrants, mcpGrants)
  }
}

export function apply(ctx: Context, config: ConfigType): void {
  const push = config.delivery?.unifiedPush
  if (push?.enabled === true && [push.serverUrl, push.subject, push.vapidPublicKey, push.vapidPrivateKey, push.atRestKey].some(value => value === '')) {
    throw new TypeError('delivery.unifiedPush requires serverUrl, subject, VAPID keys, and atRestKey when enabled')
  }
  if (push !== undefined && (push.enabled || push.serverUrl !== '' || push.subject !== '' || push.vapidPublicKey !== ''
    || push.vapidPrivateKey !== '' || push.atRestKey !== '')
    && config.delivery?.directory === '') {
    throw new TypeError('delivery.directory is required when UnifiedPush is configured')
  }
  // 构造即注册；实例本身就是 ctx.remoteExecHub。
  new RemoteExecHub(ctx, config)
}

export default apply
