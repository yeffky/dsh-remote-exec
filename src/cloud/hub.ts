/**
 * dsh-remote-exec 云端连接管理
 *
 * 管理端侧 daemon 的 WebSocket 连接：把请求发给 daemon，并把 daemon 推送的
 * 事件（spawned / output / exit）分发给对应的进程状态对象。
 *
 * 一个 daemon 连接对应一台执行设备，这是 BYOM 的基础；当前只支持单设备。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { domainToASCII } from 'node:url'
import { join } from 'node:path'
import { WebSocketServer, type WebSocket } from 'ws'
import { Methods, Events, ProtocolFeatures, PROTOCOL_VERSION, request, event, parse } from '../shared/protocol.ts'
import type { CapabilityManifestParams, EnvironmentInvokeParams, EnvironmentInvokeResult, EnvironmentProgressParams, EnvironmentResultParams,
  McpToolCallParams, McpToolsListResult, NetworkOpenParams, SandboxReport } from '../shared/protocol.ts'
import { normalizeJsonSchema } from '../shared/json-schema.ts'
import {
  normalizeCapabilityManifest,
  normalizeEnvironmentSummary,
  verifyEnvironmentSummaryDigest,
  type CapabilityManifest,
  type CapabilitySnapshot,
  type EnvironmentSummary,
} from '../shared/capabilities.ts'
import { DeliveryStore, type CreateDeliveryInput, type DeliveryRecord } from './delivery-store.ts'
import { UnifiedPushAdapter } from './unifiedpush.ts'
import { fingerprintMcpInvocation, McpApprovalError } from './mcp-approval.ts'
import {
  decideEnvironmentAuthorization,
  decideMcpAuthorization,
  validateExecutionGrants,
  validateEnvironmentGrants,
  validateMcpGrants,
  type EnvironmentAuthorizationDecision,
  type EnvironmentGrant,
  type McpGrant,
  type ExecutionGrant,
} from './execution-policy.ts'

const log = (...args: unknown[]): void => {
  console.log(new Date().toISOString().slice(11, 19), '[cloud]', ...args)
}

const MAX_NETWORK_TUNNELS = 8
const MAX_DELIVERY_STATUS_BODY_BYTES = 4_096
const PEER_HEARTBEAT_INTERVAL_MS = 15_000
const MCP_METHODS = new Set<string>([Methods.McpToolsList, Methods.McpToolCall, Methods.McpToolCancel])

interface DownloadGrant {
  readonly deviceId: string
  readonly deliveryId: string
  readonly expiresAt: number
}

interface NetworkTunnel {
  readonly spawnId: string
}

function normalizeDomain(value: string): string {
  const ascii = domainToASCII(value.trim().toLowerCase().replace(/\.$/, ''))
  if (ascii === '' || ascii.length > 253 || isIP(ascii) !== 0
    || !ascii.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw new TypeError(`invalid network allowlist domain: ${value}`)
  }
  return ascii
}

function domainIsAllowed(host: string, patterns: readonly string[]): boolean {
  const normalized = normalizeDomain(host)
  return patterns.some(pattern => {
    const wildcard = pattern.startsWith('*.')
    const suffix = wildcard ? pattern.slice(2) : pattern
    return wildcard ? normalized.endsWith(`.${suffix}`) : normalized === suffix
  })
}

function readSandboxReport(value: unknown): SandboxReport | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (record.mode !== 'bubblewrap' && record.mode !== 'off') return undefined
  if (typeof record.available !== 'boolean' || !Array.isArray(record.capabilities)
    || !record.capabilities.every((item): item is string => typeof item === 'string')) return undefined
  if (record.reason !== undefined && typeof record.reason !== 'string') return undefined
  return {
    mode: record.mode,
    available: record.available,
    capabilities: record.capabilities,
    ...(typeof record.reason === 'string' ? { reason: record.reason } : {}),
  }
}

function readEnvironmentSummary(value: unknown): EnvironmentSummary | undefined {
  if (value === undefined) return undefined
  try {
    const summary = normalizeEnvironmentSummary(value)
    return verifyEnvironmentSummaryDigest(summary) && Date.parse(summary.expiresAt) > Date.now() ? summary : undefined
  } catch {
    return undefined
  }
}

function readProtocolFeatures(value: unknown): string[] | undefined {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 32
    || !value.every(item => typeof item === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(item))
    || new Set(value).size !== value.length) return undefined
  return value.filter((item): item is string => item === ProtocolFeatures.McpToolsV1)
}

/** One device's cloud-side identity, bound to its unique bearer credential. */
export interface DeviceCredential {
  readonly id: string
  readonly name: string
  readonly token: string
  /** Expected protocol role; omitted credentials remain shell-only for compatibility. */
  readonly hostRole?: 'shell' | 'typed' | 'mobile'
}

/** 子进程结局。 */
export interface ExitInfo {
  exitCode: number | null
  signal: string | null
  error?: string
}

/**
 * 云端为一次远程命令维护的状态。
 *
 * `RemoteShellProcess` 实现此接口；hub 只依赖这个契约，不感知 shell seam 的细节，
 * 这样新增其他 seam（如 fs）时不必修改连接层。
 */
export interface SpawnState {
  push(stream: 'stdout' | 'stderr', chunk: Buffer, offset: number): void
  notify(): void
  settleWith(info: ExitInfo): void
  deny?(reason: string): void
  exitResolve?(info: ExitInfo): void
}

interface PendingCall {
  resolve(value: unknown): void
  reject(error: Error): void
  timer: NodeJS.Timeout
  cleanup(): void
}

interface PendingEnvironmentInvocation {
  readonly resolve: (value: EnvironmentResultParams) => void
  readonly reject: (error: Error) => void
  readonly onProgress?: (value: EnvironmentProgressParams) => void
  readonly maxOutputBytes: number
  readonly timer: NodeJS.Timeout
}

/** JSON-RPC failure returned by the execution daemon. */
export class RemoteCallError extends Error {
  constructor(readonly code: number, message: string) {
    super(message)
    this.name = 'RemoteCallError'
  }
}

/** 一台端侧设备的连接。 */
export class Peer {
  readonly id: string
  readonly socket: WebSocket
  readonly connectedAt = Date.now()
  lastPongAt?: number
  /** Whether this peer answered the most recent server heartbeat. */
  isAlive = true
  /**
   * 执行主机存放工单目录的根，由它的 `ready` 事件上报。
   *
   * 云端用它把 super-agent 算出的绝对路径翻译成相对标识，因此不必知道执行
   * 主机的磁盘布局；在 `ready` 到达前为 undefined。
   */
  workRoot?: string
  /** Stable device identity authenticated by a device-specific token. */
  readonly deviceId: string | undefined
  /** User-configured device display name. */
  readonly deviceName: string | undefined
  platform: string | undefined
  hostRole: 'shell' | 'typed' | 'mobile' | undefined
  /** Host-enforced sandbox state reported by the connected daemon. */
  sandbox?: SandboxReport
  /** Latest immutable capability snapshot reported by this daemon. */
  capabilitySnapshot?: CapabilitySnapshot
  protocolVersion?: number
  /** Optional feature flags negotiated by the authenticated ready handshake. */
  features: string[] = []
  shellOnlyCompatibility = false
  /** Historical snapshots retained for invocation references during this connection. */
  readonly capabilitySnapshots = new Map<string, CapabilitySnapshot>()
  private readonly capabilityManifestCache = new Map<string, CapabilityManifest>()
  private capabilityRevision = 0
  protocolReady = false
  /** 尚未收到响应的请求，按请求 id 索引。 */
  private readonly pending = new Map<number, PendingCall>()
  private readonly environmentInvocations = new Map<string, PendingEnvironmentInvocation>()
  private readonly networkTunnels = new Map<string, NetworkTunnel>()
  private readonly networkAuthorizedSpawns = new Set<string>()
  private readonly networkAllowedDomains: readonly string[]
  private readonly compatibilityMode: 'reject' | 'shell-only'
  private readonly expectedHostRole: 'shell' | 'typed' | 'mobile'
  /** 云端视角下正在跑的远程命令，按 spawnId 索引。 */
  readonly spawns = new Map<string, SpawnState>()
  private nextId = 1

  constructor(socket: WebSocket, device: Pick<DeviceCredential, 'id' | 'name' | 'hostRole'>,
    networkAllowedDomains: readonly string[], compatibilityMode: 'reject' | 'shell-only') {
    this.socket = socket
    this.id = randomUUID().slice(0, 8)
    this.deviceId = device?.id
    this.deviceName = device?.name || undefined
    this.expectedHostRole = device?.hostRole ?? 'shell'
    this.networkAllowedDomains = networkAllowedDomains
    this.compatibilityMode = compatibilityMode
    socket.on('message', (raw: unknown) => { this.onMessage(raw) })
    socket.on('pong', () => { this.isAlive = true; this.lastPongAt = Date.now() })
    socket.on('error', error => { log(`端侧 WebSocket 错误 id=${this.id}`, error.message) })
    socket.on('close', () => { this.onClose() })
  }

  private onMessage(raw: unknown): void {
    const msg = parse(raw)
    if (!msg) return

    const id = msg.id
    const method = msg.method

    // 响应：带 id、无 method
    if (typeof id === 'number' && method === undefined) {
      const waiter = this.pending.get(id)
      if (!waiter) return
      this.pending.delete(id)
      clearTimeout(waiter.timer)
      waiter.cleanup()
      const error = msg.error as { code?: number; message?: string } | undefined
      if (error) waiter.reject(new RemoteCallError(
        typeof error.code === 'number' ? error.code : -32000,
        error.message ?? 'remote call failed',
      ))
      else waiter.resolve(msg.result)
      return
    }

    if (typeof method !== 'string') return
    const params = (msg.params ?? {}) as Record<string, unknown>
    const spawnId = typeof params.spawnId === 'string' ? params.spawnId : undefined
    const state = spawnId === undefined ? undefined : this.spawns.get(spawnId)

    switch (method) {
      case Events.Ready:
        if (this.protocolReady) {
          log(`拒绝重复 ready 事件 device=${this.deviceId ?? 'unknown'}`)
          this.socket.close(1002, 'duplicate ready')
          break
        }
        const protocolVersion = params.protocolVersion
        const shellOnlyCompatibility = protocolVersion === 4 && this.compatibilityMode === 'shell-only'
        if (protocolVersion !== PROTOCOL_VERSION && !shellOnlyCompatibility) {
          log(`拒绝不兼容 daemon 协议 version=${String(params.protocolVersion)} expected=${PROTOCOL_VERSION}`)
          this.socket.close(1002, 'protocol version mismatch')
          break
        }
        const reportedRole = params.hostRole
        if (reportedRole !== undefined && reportedRole !== 'shell' && reportedRole !== 'typed' && reportedRole !== 'mobile') {
          log('拒绝包含无效宿主角色的 daemon ready 事件')
          this.socket.close(1002, 'invalid host role')
          break
        }
        const hostRole = reportedRole ?? 'shell'
        const features = readProtocolFeatures(params.features)
        if (features === undefined) {
          log('拒绝包含无效协议 feature 列表的 daemon ready 事件')
          this.socket.close(1002, 'invalid protocol features')
          break
        }
        if (hostRole !== this.expectedHostRole) {
          log(`拒绝执行宿主角色不匹配的 daemon ready expected=${this.expectedHostRole}`)
          this.socket.close(1008, 'host role mismatch')
          break
        }
        const sandbox = hostRole === 'shell' ? readSandboxReport(params.sandbox) : undefined
        const workRoot = params.workRoot
        if (hostRole === 'shell' && (sandbox === undefined || typeof workRoot !== 'string' || workRoot === '')) {
          log('拒绝缺少有效沙箱状态或 workRoot 的 shell daemon ready 事件')
          this.socket.close(1002, 'invalid shell readiness')
          break
        }
        if (hostRole !== 'shell' && (params.sandbox !== undefined || params.workRoot !== undefined)) {
          log('拒绝 typed-only daemon 虚报沙箱或 workRoot')
          this.socket.close(1002, 'shell fields on typed-only host')
          break
        }
        const environment = shellOnlyCompatibility ? undefined : readEnvironmentSummary(params.environment)
        if (!shellOnlyCompatibility && environment === undefined) {
          log('拒绝包含无效能力摘要的 daemon ready 事件')
          this.socket.close(1002, 'invalid capability summary')
          break
        }
        if (this.deviceId === undefined ? params.deviceId !== undefined : params.deviceId !== this.deviceId) {
          log(`拒绝设备身份不匹配的 daemon ready id=${this.id}`)
          this.socket.close(1008, 'device identity mismatch')
          break
        }
        if (typeof params.platform !== 'string'
          || !['aix', 'android', 'darwin', 'freebsd', 'linux', 'openbsd', 'sunos', 'win32'].includes(params.platform)) {
          log('拒绝包含无效平台标识的 daemon ready 事件')
          this.socket.close(1002, 'invalid platform')
          break
        }
        if (typeof workRoot === 'string' && workRoot !== '') this.workRoot = workRoot
        if (typeof params.platform === 'string') this.platform = params.platform
        this.hostRole = hostRole
        this.sandbox = sandbox
        this.protocolVersion = protocolVersion
        this.features = features
        this.shellOnlyCompatibility = shellOnlyCompatibility
        this.capabilityRevision = 0
        this.capabilitySnapshot = undefined
        this.capabilitySnapshots.clear()
        if (environment !== undefined) this.recordCapabilitySnapshot(environment)
        this.protocolReady = true
        if (hostRole === 'typed') {
          this.sendNetwork(Events.ReadyAccepted, { deviceId: this.deviceId, protocolVersion })
        }
        break
      case Events.CapabilitiesUpdated: {
        if (!this.protocolReady || this.shellOnlyCompatibility) break
        const environment = readEnvironmentSummary(params.environment)
        if (environment === undefined) {
          this.socket.close(1002, 'invalid capability update')
          break
        }
        if (!this.recordCapabilitySnapshot(environment)) this.socket.close(1002, 'capability snapshot ID collision')
        break
      }
      case Events.EnvironmentProgress: {
        const invocationId = typeof params.invocationId === 'string' ? params.invocationId : undefined
        const pending = invocationId === undefined ? undefined : this.environmentInvocations.get(invocationId)
        if (pending === undefined || !['queued', 'running', 'cancelling'].includes(String(params.state))) break
        const progress: EnvironmentProgressParams = {
          invocationId: invocationId!,
          state: params.state as EnvironmentProgressParams['state'],
          ...(typeof params.progress === 'number' && Number.isFinite(params.progress) && params.progress >= 0 && params.progress <= 1
            ? { progress: params.progress } : {}),
        }
        try { pending.onProgress?.(progress) } catch { /* consumer progress callbacks cannot disrupt the transport */ }
        break
      }
      case Events.EnvironmentResult: {
        const invocationId = typeof params.invocationId === 'string' ? params.invocationId : undefined
        const pending = invocationId === undefined ? undefined : this.environmentInvocations.get(invocationId)
        if (pending === undefined) break
        this.environmentInvocations.delete(invocationId!)
        clearTimeout(pending.timer)
        if (params.state === 'succeeded' && params.output !== null && typeof params.output === 'object' && !Array.isArray(params.output)) {
          if (Buffer.byteLength(JSON.stringify(params.output), 'utf8') > pending.maxOutputBytes) {
            pending.reject(new Error('environment provider output exceeded its authorized byte limit'))
            break
          }
          pending.resolve({ invocationId: invocationId!, state: 'succeeded', output: params.output as EnvironmentResultParams['output'] })
        } else {
          const error = params.error !== null && typeof params.error === 'object'
            ? (params.error as { message?: unknown }).message : undefined
          pending.reject(new Error(params.state === 'cancelled' ? 'environment invocation cancelled'
            : typeof error === 'string' ? error.slice(0, 256) : 'environment provider failed'))
        }
        break
      }
      case Events.Spawned:
        if (state && typeof params.pid === 'number') state.notify()
        break
      case Events.Output: {
        const stream = params.stream
        if (!state || (stream !== 'stdout' && stream !== 'stderr')) break
        const offset = typeof params.offset === 'number' ? params.offset : 0
        const data = typeof params.data === 'string' ? params.data : ''
        state.push(stream, Buffer.from(data, 'base64'), offset)
        state.notify()
        break
      }
      case Events.Exit:
        if (state) {
          state.settleWith({
            exitCode: typeof params.exitCode === 'number' ? params.exitCode : null,
            signal: typeof params.signal === 'string' ? params.signal : null,
            ...typeof params.error === 'string' ? { error: params.error } : {},
          })
        }
        if (spawnId !== undefined) {
          this.networkAuthorizedSpawns.delete(spawnId)
          for (const [tunnelId, tunnel] of this.networkTunnels) {
            if (tunnel.spawnId === spawnId) this.closeNetworkTunnel(tunnelId, 'command finished')
          }
        }
        break
      case Events.NetworkOpen:
        this.openNetworkTunnel(params as unknown as NetworkOpenParams)
        break
      case Events.NetworkDenied: {
        const deniedSpawnId = typeof params.spawnId === 'string' ? params.spawnId : undefined
        const reason = typeof params.reason === 'string' ? params.reason : 'network target denied by the execution host'
        if (deniedSpawnId !== undefined && this.networkAuthorizedSpawns.has(deniedSpawnId)) {
          this.denyNetworkSpawn(
            deniedSpawnId,
            typeof params.tunnelId === 'string' ? params.tunnelId : '',
            reason,
            false,
            typeof params.target === 'string' ? params.target : undefined,
          )
        }
        break
      }
      case Events.NetworkClose: {
        const tunnelId = typeof params.tunnelId === 'string' ? params.tunnelId : undefined
        if (tunnelId !== undefined) this.networkTunnels.delete(tunnelId)
        break
      }
      default:
        break
    }
  }

  private recordCapabilitySnapshot(environment: EnvironmentSummary): boolean {
    const existing = this.capabilitySnapshots.get(environment.snapshotId)
    if (existing !== undefined) {
      return existing.digest === environment.digest
    }
    this.capabilityRevision += 1
    const snapshot: CapabilitySnapshot = {
      snapshotId: environment.snapshotId,
      revision: this.capabilityRevision,
      digest: environment.digest,
      summary: environment,
      createdAt: environment.updatedAt,
      expiresAt: environment.expiresAt,
    }
    this.capabilitySnapshots.set(snapshot.snapshotId, snapshot)
    this.capabilitySnapshot = snapshot
    while (this.capabilitySnapshots.size > 32) {
      const oldest = this.capabilitySnapshots.keys().next().value
      if (oldest === undefined) break
      this.capabilitySnapshots.delete(oldest)
      for (const key of this.capabilityManifestCache.keys()) {
        if (key.startsWith(`${oldest}\0`)) this.capabilityManifestCache.delete(key)
      }
    }
    return true
  }

  /** 连接断开：所有未完成的工作以错误收敛，绝不静默回退。 */
  private onClose(): void {
    this.protocolReady = false
    for (const [, waiter] of this.pending) {
      clearTimeout(waiter.timer)
      waiter.cleanup()
      waiter.reject(new Error('remote daemon disconnected'))
    }
    this.pending.clear()
    for (const pending of this.environmentInvocations.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('remote daemon disconnected'))
    }
    this.environmentInvocations.clear()
    for (const [, state] of this.spawns) {
      state.settleWith({ exitCode: null, signal: null, error: 'remote daemon disconnected' })
    }
    this.spawns.clear()
    this.networkTunnels.clear()
    this.networkAuthorizedSpawns.clear()
  }

  private sendNetwork(method: string, params: unknown): void {
    if (this.socket.readyState === 1) this.socket.send(JSON.stringify(event(method, params)))
  }

  private closeNetworkTunnel(tunnelId: string, reason: string): void {
    const tunnel = this.networkTunnels.get(tunnelId)
    if (tunnel === undefined) return
    this.networkTunnels.delete(tunnelId)
    this.sendNetwork(Events.NetworkClose, { tunnelId, reason })
  }

  private denyNetworkSpawn(spawnId: string, tunnelId: string, reason: string, notifyDaemon: boolean,
    target?: string): void {
    if (!this.networkAuthorizedSpawns.delete(spawnId)) return
    if (notifyDaemon) this.sendNetwork(Events.NetworkDenied, { spawnId, tunnelId, reason, ...(target === undefined ? {} : { target }) })
    for (const [activeTunnelId, tunnel] of this.networkTunnels) {
      if (tunnel.spawnId === spawnId) this.closeNetworkTunnel(activeTunnelId, reason)
    }
    const state = this.spawns.get(spawnId)
    if (state?.deny !== undefined) state.deny(reason)
    else state?.settleWith({ exitCode: 126, signal: null, error: reason })
    void this.call(Methods.Terminate, { spawnId }, 15_000).catch(() => {})
  }

  private openNetworkTunnel(params: NetworkOpenParams): void {
    const { tunnelId, spawnId, host, port } = params
    const authorized = typeof spawnId === 'string' && this.networkAuthorizedSpawns.has(spawnId)
      && this.spawns.has(spawnId)
    const reject = (reason: string, denied = false): void => {
      log(`网络隧道拒绝 device=${this.deviceId ?? 'unknown'} target=${String(host)}:${String(port)} reason=${reason}`)
      const safeTarget = typeof host === 'string' ? host.replace(/[^A-Za-z0-9.-]/g, '').slice(0, 253) : undefined
      const reference = safeTarget === undefined ? reason : `${reason}: ${safeTarget}`
      if (denied && authorized && typeof spawnId === 'string') {
        this.denyNetworkSpawn(spawnId, tunnelId, reference, true, safeTarget)
      }
      this.sendNetwork(Events.NetworkReady, { tunnelId, accepted: false, reason: reference })
    }
    if (typeof tunnelId !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(tunnelId)
      || typeof spawnId !== 'string' || typeof host !== 'string' || typeof port !== 'number') return
    if (!authorized) return reject('shell request has no active network authorization')
    if (this.networkTunnels.has(tunnelId)) return reject('duplicate tunnel id')
    if (this.networkTunnels.size >= MAX_NETWORK_TUNNELS) return reject('too many open network tunnels')
    if (port !== 443) return reject('only HTTPS port 443 is allowed', true)
    let normalizedHost: string
    try {
      normalizedHost = normalizeDomain(host)
      if (!domainIsAllowed(normalizedHost, this.networkAllowedDomains)) return reject('target is outside the cloud network allowlist', true)
    } catch {
      return reject('target hostname is invalid', true)
    }
    this.networkTunnels.set(tunnelId, { spawnId })
    log(`网络隧道获准 device=${this.deviceId ?? 'unknown'} spawn=${spawnId} target=${normalizedHost}:${port}`)
    this.sendNetwork(Events.NetworkReady, { tunnelId, accepted: true })
  }

  /** 发送请求并等待响应。连接已断时立即拒绝，不排队。 */
  async call<T>(method: string, params: unknown, timeoutMs = 60_000, signal?: AbortSignal): Promise<T> {
    if (this.socket.readyState !== 1) throw new Error('remote daemon not connected')
    if (this.hostRole !== 'shell' && (method === Methods.ShellExec || method === Methods.WorkspaceExec
      || method === Methods.ShellStdin || method === Methods.Terminate)) {
      throw new Error('typed-only execution hosts do not accept Shell RPC')
    }
    if (MCP_METHODS.has(method) && !this.features.includes(ProtocolFeatures.McpToolsV1)) {
      throw new Error('remote device does not advertise MCP tools support')
    }
    signal?.throwIfAborted()
    const id = this.nextId++
    const requestRecord = params !== null && typeof params === 'object' ? params as Record<string, unknown> : undefined
    const spawnId = typeof requestRecord?.spawnId === 'string' ? requestRecord.spawnId : undefined
    const networkAuthorized = (method === Methods.ShellExec || method === Methods.WorkspaceExec)
      && Array.isArray(requestRecord?.capabilities) && requestRecord.capabilities.includes('network')
    if (networkAuthorized && spawnId !== undefined) this.networkAuthorizedSpawns.add(spawnId)
    try {
      return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        signal?.removeEventListener('abort', abort)
        reject(new Error(`remote call ${method} timed out`))
      }, timeoutMs)
      const abort = (): void => {
        const pending = this.pending.get(id)
        if (pending === undefined) return
        this.pending.delete(id)
        clearTimeout(pending.timer)
        pending.cleanup()
        reject(signal?.reason instanceof Error ? signal.reason : new Error('remote call aborted'))
      }
      this.pending.set(id, {
        resolve: value => { resolve(value as T) },
        reject,
        timer,
        cleanup: () => signal?.removeEventListener('abort', abort),
      })
      signal?.addEventListener('abort', abort, { once: true })
      try { this.socket.send(JSON.stringify(request(id, method, params))) }
      catch (error) { abort(); reject(error instanceof Error ? error : new Error(String(error))) }
      })
    } catch (error) {
      if (networkAuthorized && spawnId !== undefined) this.networkAuthorizedSpawns.delete(spawnId)
      throw error
    }
  }

  /** Recall one registered capability manifest for a worker step. */
  async getCapabilityManifest(provider: string, capability: string,
    snapshotId = this.capabilitySnapshot?.snapshotId): Promise<CapabilityManifest> {
    if (this.shellOnlyCompatibility) throw new Error('Shell-only compatible devices do not expose typed capabilities')
    if (!this.protocolReady || snapshotId === undefined) throw new Error('capability snapshot is unavailable')
    const known = this.capabilitySnapshots.get(snapshotId)
    if (known === undefined || Date.parse(known.expiresAt) <= Date.now()) {
      throw new Error('capability snapshot is expired or unavailable')
    }
    const declared = known.summary.capabilities.some(item => item.provider === provider && item.id === capability)
    if (!declared) throw new Error('capability is not declared by the requested snapshot')
    const cacheKey = `${snapshotId}\0${provider}\0${capability}`
    const cached = this.capabilityManifestCache.get(cacheKey)
    if (cached !== undefined && Date.parse(cached.expiresAt) > Date.now()) return structuredClone(cached)
    const params: CapabilityManifestParams = { snapshotId, provider, capability }
    const rawManifest = await this.call<unknown>(Methods.CapabilityManifest, params)
    const manifest = normalizeCapabilityManifest(rawManifest)
    if (manifest.provider !== provider || manifest.id !== capability || manifest.snapshotId !== snapshotId) {
      throw new Error('capability manifest does not match its declared provider and snapshot')
    }
    const summary = known.summary.capabilities.find(item => item.provider === provider && item.id === capability)
    if (summary === undefined || manifest.version !== summary.version || manifest.status !== summary.status) {
      throw new Error('capability manifest version or status does not match its summary')
    }
    if (Date.parse(manifest.expiresAt) <= Date.now()) throw new Error('capability manifest is expired')
    const operationIds = manifest.operations.map(operation => operation.id).sort()
    if (JSON.stringify(operationIds) !== JSON.stringify([...summary.operations].sort())) {
      throw new Error('capability manifest operations do not match its summary')
    }
    this.capabilityManifestCache.set(cacheKey, manifest)
    while (this.capabilityManifestCache.size > 256) {
      const oldest = this.capabilityManifestCache.keys().next().value
      if (oldest === undefined) break
      this.capabilityManifestCache.delete(oldest)
    }
    return structuredClone(manifest)
  }

  /** Invoke an operation and collect its progress and terminal result on this peer only. */
  async invokeEnvironment(params: EnvironmentInvokeParams, timeoutMs: number, signal?: AbortSignal,
    onProgress?: (progress: EnvironmentProgressParams) => void): Promise<EnvironmentResultParams> {
    if (!this.protocolReady || this.shellOnlyCompatibility || this.socket.readyState !== 1) {
      throw new Error('typed environment provider is unavailable')
    }
    if (signal?.aborted) throw new Error('environment invocation cancelled before dispatch')
    if (this.environmentInvocations.has(params.invocationId)) throw new Error('environment invocation ID is already active')
    let resolveResult!: (value: EnvironmentResultParams) => void
    let rejectResult!: (error: Error) => void
    const result = new Promise<EnvironmentResultParams>((resolve, reject) => {
      resolveResult = resolve
      rejectResult = reject
    })
    const timer = setTimeout(() => {
      this.environmentInvocations.delete(params.invocationId)
      void this.call(Methods.EnvironmentCancel, { invocationId: params.invocationId, authorization: params.authorization }, 5_000).catch(() => {})
      rejectResult(new Error('environment invocation timed out'))
    }, timeoutMs)
    this.environmentInvocations.set(params.invocationId, {
      resolve: resolveResult, reject: rejectResult, ...(onProgress === undefined ? {} : { onProgress }),
      maxOutputBytes: params.limits.maxOutputBytes, timer,
    })
    try {
      const acknowledgement = await this.call<EnvironmentInvokeResult>(Methods.EnvironmentInvoke, params, 10_000)
      if (acknowledgement?.accepted !== true) throw new Error('environment invocation was not accepted')
      const cancel = (): void => {
        void this.call(Methods.EnvironmentCancel, { invocationId: params.invocationId, authorization: params.authorization }, 5_000).catch(() => {})
      }
      if (signal !== undefined) {
        signal.addEventListener('abort', cancel, { once: true })
        if (signal.aborted) cancel()
      }
      try { return await result }
      finally { signal?.removeEventListener('abort', cancel) }
    } catch (error) {
      const pending = this.environmentInvocations.get(params.invocationId)
      if (pending !== undefined) {
        this.environmentInvocations.delete(params.invocationId)
        clearTimeout(pending.timer)
        pending.reject(error instanceof Error ? error : new Error(String(error)))
      }
      throw error
    }
  }

  /** Whether the authenticated daemon and cloud both have a configured HTTPS proxy path. */
  get supportsNetworkProxy(): boolean {
    return this.networkAllowedDomains.length > 0 && this.sandbox?.capabilities.includes('network-proxy') === true
  }
}

export interface RemoteHubOptions {
  port?: number
  host?: string
  /** @deprecated Shared tokens are not accepted; configure device-specific credentials. */
  token?: string
  /** Per-device secrets; when present, the shared token is not accepted. */
  devices?: readonly DeviceCredential[]
  authorization?: {
    readonly grants?: readonly ExecutionGrant[]
    readonly environmentGrants?: readonly EnvironmentGrant[]
    readonly mcpGrants?: readonly McpGrant[]
  }
  /** Optional local JSON file used to retain the client-managed policy document across restarts. */
  authorizationFile?: string
  /** Optional durable private artifact store; delivery APIs are disabled when omitted. */
  delivery?: {
    directory: string; maxArtifactBytes: number; maxStoredBytes: number; retentionDays: number; grantTtlMs: number
    createEnabled?: boolean
    unifiedPush?: {
      serverUrl: string; subject: string; vapidPublicKey: string; vapidPrivateKey: string; atRestKey: string
      allowedPrivateAddresses?: readonly string[]
    }
  }
  network?: { allowedDomains?: readonly string[] }
  /** Old protocol v4 devices remain Shell-only only when explicitly enabled. */
  compatibilityMode?: 'reject' | 'shell-only'
  onPeer?(peer: Peer): void
  /** Receives secret-free invocation decisions and terminal outcomes for local audit. */
  onEnvironmentAudit?(entry: EnvironmentAuditEntry): void
  onMcpAudit?(entry: McpAuditEntry): void
}

/** Secret-free audit facts for one typed provider invocation. */
export interface EnvironmentAuditEntry {
  readonly event: 'decision' | 'finished'
  readonly invocationId: string
  readonly deviceId: string
  readonly taskId: string
  readonly stepId: string
  readonly projectId?: string
  readonly provider: string
  readonly capability: string
  readonly capabilityVersion: string
  readonly operation: string
  readonly operationVersion: string
  readonly snapshotId: string
  readonly authorizationRevision: number
  readonly decision: 'granted' | 'review' | 'denied'
  readonly approval?: 'grant' | 'delegate' | 'ask'
  readonly outcome?: 'succeeded' | 'failed' | 'cancelled'
  readonly grantId?: string
  readonly durationMs?: number
  readonly reason?: string
}

/** Invocation context accepted by the Hub; device routing is stripped before the daemon RPC. */
export type EnvironmentInvocationRequest = { readonly deviceId: string; readonly sessionId?: string; readonly signal?: AbortSignal;
  readonly authorization?: EnvironmentInvokeParams['authorization'] } & Omit<EnvironmentInvokeParams, 'authorization'>

/** One-time decision provider used for `ask` and `delegate` environment grants. */
export type EnvironmentApprovalProvider = (request: EnvironmentInvocationRequest,
  mode: 'delegate' | 'ask', revision: number) => Promise<EnvironmentInvokeParams['authorization'] | undefined>

/** Ticket-scoped request for one dynamic MCP tool on an exact device. */
export interface McpToolInvocationRequest {
  readonly invocationId: string
  readonly deviceId: string
  readonly taskId: string
  readonly sessionId?: string
  readonly signal?: AbortSignal
  readonly projectId?: string
  readonly serverId: string
  readonly toolName: string
  readonly catalogVersion: string
  readonly schemaHash: string
  readonly arguments: Readonly<Record<string, import('../shared/protocol.ts').JsonValue>>
  readonly timeoutMs: number
  /** Present when this one-time approval is for a typed device capability operation. */
  readonly approvalContext?: {
    readonly kind: 'environment-operation'
    readonly provider: string
    readonly capability: string
    readonly operation: string
  }
}

export type McpApprovalProvider = (request: McpToolInvocationRequest, mode: 'delegate' | 'ask', revision: number) =>
  Promise<EnvironmentInvokeParams['authorization'] | undefined>

export interface McpAuditEntry {
  readonly invocationId: string
  readonly deviceId: string
  readonly taskId: string
  readonly projectId?: string
  readonly serverId: string
  readonly toolName: string
  readonly authorizationRevision: number
  readonly decision: 'granted' | 'review' | 'denied'
  readonly grantId?: string
  readonly outcome?: 'succeeded' | 'failed' | 'cancelled'
  readonly durationMs?: number
  readonly reason?: string
}

/** Safe client-facing summary of one currently connected execution device. */
export interface ExecutionDevice {
  readonly id: string
  readonly name: string
  readonly platform: string
  readonly protocolVersion: number
  readonly hostRole: 'shell' | 'typed' | 'mobile'
  readonly shellOnlyCompatibility: boolean
  readonly features: readonly string[]
  readonly sandbox?: Omit<SandboxReport, 'reason'>
  readonly capabilitySnapshot?: Pick<CapabilitySnapshot, 'snapshotId' | 'revision' | 'digest' | 'expiresAt'> & {
    readonly health: EnvironmentSummary['health']
    readonly capabilityIds: readonly string[]
  }
}

/** Safe operator-facing connection state for one configured execution device. */
export interface ExecutionDeviceStatus {
  readonly id: string
  readonly name: string
  readonly hostRole: 'shell' | 'typed' | 'mobile'
  readonly state: 'offline' | 'handshaking' | 'online' | 'checking'
  readonly protocolReady: boolean
  readonly shellEligible: boolean
  readonly platform?: string
  readonly protocolVersion?: number
  readonly connectedAt?: string
  readonly lastPongAt?: string
  readonly sandbox?: { readonly mode: string; readonly available: boolean }
}

/** Safe worker-facing projection of one provider capability. */
export interface ExecutionCapabilityStatus {
  readonly deviceId: string
  readonly deviceName: string
  readonly provider: string
  readonly capability: string
  readonly version: string
  readonly status: EnvironmentSummary['health']
  readonly operations: readonly string[]
  readonly inputKinds: EnvironmentSummary['capabilities'][number]['inputKinds']
  readonly outputKinds: EnvironmentSummary['capabilities'][number]['outputKinds']
  readonly snapshotId: string
  readonly updatedAt: string
  readonly expiresAt: string
  readonly reason?: string
}

/** 云端 WebSocket server，接受端侧 daemon 主动连接。 */
export class RemoteHub {
  readonly peers = new Map<string, Peer>()
  private readonly server: Server
  private readonly wss: WebSocketServer
  private readonly heartbeatTimer: NodeJS.Timeout
  private authorizationRevision = 0
  private authorizationGrants: ExecutionGrant[]
  private environmentGrants: EnvironmentGrant[]
  private mcpGrants: McpGrant[]
  private readonly authorizationFile: string | undefined
  private readonly networkAllowedDomains: readonly string[]
  private readonly compatibilityMode: 'reject' | 'shell-only'
  private readonly deviceCredentials: ReadonlyMap<string, DeviceCredential>
  private readonly disconnectedHeartbeats = new Map<string, number>()
  private readonly deliveryStore: DeliveryStore | undefined
  private readonly deliveryCreationEnabled: boolean
  private readonly unifiedPush: UnifiedPushAdapter | undefined
  private readonly downloadGrants = new Map<string, DownloadGrant>()
  private readonly downloadGrantTtlMs: number
  private readonly deliveryCleanupTimer: NodeJS.Timeout | undefined
  private readonly onMcpAudit: RemoteHubOptions['onMcpAudit']
  private mcpApprovalProvider: McpApprovalProvider | undefined

  constructor(options: RemoteHubOptions = {}) {
    const { port = 7777, host = '127.0.0.1', devices = [], onPeer, authorization, authorizationFile } = options
    this.compatibilityMode = options.compatibilityMode ?? 'reject'
    if (this.compatibilityMode !== 'reject' && this.compatibilityMode !== 'shell-only') {
      throw new TypeError(`invalid daemon compatibility mode: ${String(this.compatibilityMode)}`)
    }
    this.networkAllowedDomains = (options.network?.allowedDomains ?? []).map(pattern => {
      const wildcard = pattern.startsWith('*.')
      const normalized = normalizeDomain(wildcard ? pattern.slice(2) : pattern)
      return wildcard ? `*.${normalized}` : normalized
    })
    if (devices.length === 0) throw new Error('at least one device-specific credential is required')
    const ids = new Set<string>()
    const secrets = new Set<string>()
    for (const device of devices) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(device.id)) throw new Error(`invalid execution device id: ${device.id}`)
      if (device.hostRole !== undefined && !['shell', 'typed', 'mobile'].includes(device.hostRole)) {
        throw new Error(`invalid host role for device ${device.id}`)
      }
      if (device.token.length < 32) throw new Error(`device credential for ${device.id} must contain at least 32 characters`)
      if (device.name.length > 80 || /[\u0000-\u001f\u007f]/.test(device.name)) throw new Error(`invalid display name for ${device.id}`)
      if (ids.has(device.id)) throw new Error(`duplicate execution device id: ${device.id}`)
      if (secrets.has(device.token)) throw new Error('device credentials must be unique')
      ids.add(device.id)
      secrets.add(device.token)
    }
    this.deviceCredentials = new Map(devices.map(device => [device.id, device]))
    if (options.delivery !== undefined) {
      if (!Number.isSafeInteger(options.delivery.grantTtlMs) || options.delivery.grantTtlMs < 1_000
        || options.delivery.grantTtlMs > 15 * 60_000) throw new RangeError('artifact grant TTL must be between 1 second and 15 minutes')
      this.downloadGrantTtlMs = options.delivery.grantTtlMs
      this.deliveryCreationEnabled = options.delivery.createEnabled ?? true
      this.deliveryStore = new DeliveryStore(options.delivery)
      this.unifiedPush = options.delivery.unifiedPush === undefined ? undefined : new UnifiedPushAdapter({
        ...options.delivery.unifiedPush,
        directory: options.delivery.directory,
        onFailure: (_deviceId, deliveryId, reason) => log('UnifiedPush reminder failed', deliveryId, reason),
      })
      this.unifiedPush?.retainDevices(new Set(devices.filter(device => device.hostRole === 'mobile').map(device => device.id)))
      this.deliveryCleanupTimer = setInterval(() => { this.deliveryStore?.cleanup() }, 60_000).unref()
    } else {
      this.downloadGrantTtlMs = 60_000
      this.deliveryCreationEnabled = false
      this.deliveryStore = undefined
      this.unifiedPush = undefined
      this.deliveryCleanupTimer = undefined
    }
    this.authorizationFile = authorizationFile
    const persisted = authorizationFile === undefined ? undefined : readAuthorizationFile(authorizationFile)
    this.authorizationRevision = persisted?.revision ?? 0
    this.authorizationGrants = [...(persisted?.grants ?? authorization?.grants ?? [])]
    this.environmentGrants = [...(persisted?.environmentGrants ?? authorization?.environmentGrants ?? [])]
    this.mcpGrants = [...(persisted?.mcpGrants ?? authorization?.mcpGrants ?? [])]
    validateExecutionGrants(this.authorizationGrants)
    validateEnvironmentGrants(this.environmentGrants)
    validateMcpGrants(this.mcpGrants)
    this.onMcpAudit = options.onMcpAudit
    this.onEnvironmentAudit = options.onEnvironmentAudit
    this.server = createServer((httpRequest, response) => { void this.handleDeliveryHttp(httpRequest, response) })
    this.wss = new WebSocketServer({ server: this.server })

    this.heartbeatTimer = setInterval(() => {
      for (const peer of this.peers.values()) {
        if (peer.socket.readyState !== 1) continue
        if (!peer.isAlive) {
          log(`端侧心跳超时 device=${peer.deviceId ?? peer.id}`)
          peer.socket.terminate()
          continue
        }
        peer.isAlive = false
        peer.socket.ping(undefined, undefined, error => {
          if (error == null) return
          log(`端侧心跳发送失败 device=${peer.deviceId ?? peer.id}`, error.message)
          peer.socket.terminate()
        })
      }
    }, PEER_HEARTBEAT_INTERVAL_MS)
    this.heartbeatTimer.unref()

    this.wss.on('connection', (socket, req) => {
      const auth = req.headers.authorization ?? ''
      const suppliedToken = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : ''
      const device = devices.find(entry => equalSecret(entry.token, suppliedToken))
      if (device === undefined) {
        log('拒绝未授权连接')
        socket.close(1008, 'unauthorized')
        return
      }
      if (device !== undefined && [...this.peers.values()].some(peer => peer.deviceId === device.id && peer.socket.readyState === 1)) {
        log(`拒绝重复在线设备 id=${device.id}`)
        socket.close(1008, 'device already connected')
        return
      }
      const peer = new Peer(socket, device, this.networkAllowedDomains, this.compatibilityMode)
      this.peers.set(peer.id, peer)
      log(`端侧接入 id=${peer.id}`)
      socket.on('close', () => {
        this.peers.delete(peer.id)
        if (peer.deviceId !== undefined && peer.lastPongAt !== undefined) {
          this.disconnectedHeartbeats.set(peer.deviceId, peer.lastPongAt)
        }
        log(`端侧断开 id=${peer.id}`)
      })
      onPeer?.(peer)
    })

    this.server.listen(port, host, () => { log(`WebSocket 监听 ws://${host}:${port}`) })
  }

  private readonly onEnvironmentAudit: RemoteHubOptions['onEnvironmentAudit']
  private environmentApprovalProvider: EnvironmentApprovalProvider | undefined
  private environmentApprovalProviderPriority = Number.NEGATIVE_INFINITY

  /** Create an explicitly targeted artifact delivery under a current always-allow mobile grant. */
  createDelivery(input: Omit<CreateDeliveryInput, 'authorization'> & { readonly provider: string; readonly capability: string }): DeliveryRecord {
    if (!this.deliveryCreationEnabled) throw new Error('artifact delivery creation is disabled')
    const store = this.deliveryStore
    if (store === undefined) throw new Error('artifact delivery is disabled; configure delivery storage first')
    const target = this.deviceCredentials.get(input.targetDeviceId)
    if ((target?.hostRole ?? 'shell') !== 'mobile') throw new Error('artifact target must be a registered mobile device')
    const decision = decideEnvironmentAuthorization({
      deviceId: input.targetDeviceId,
      provider: input.provider,
      capability: input.capability,
      ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
      taskId: input.taskId,
    }, this.environmentGrants)
    if (decision.kind !== 'granted') throw new Error('artifact delivery requires a current always-allow device grant')
    const record = store.create({
      ...input,
      authorization: {
        provider: input.provider,
        capability: input.capability,
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
        grantId: decision.grantId,
        revision: this.authorizationRevision,
      },
    })
    void this.unifiedPush?.remind(record.targetDeviceId, record.id)
    return record
  }

  /** Cancel a delivery and invalidate its active download grants. */
  cancelDelivery(id: string): DeliveryRecord {
    if (this.deliveryStore === undefined) throw new Error('artifact delivery is disabled')
    for (const [tokenHash, grant] of this.downloadGrants) {
      if (grant.deliveryId === id) this.downloadGrants.delete(tokenHash)
    }
    return this.deliveryStore.transition(id, 'cancelled')
  }

  private async handleDeliveryHttp(requestMessage: IncomingMessage, response: ServerResponse): Promise<void> {
    const pathname = new URL(requestMessage.url ?? '/', 'http://localhost').pathname
    const method = requestMessage.method ?? 'GET'
    const store = this.deliveryStore
    if (store === undefined || (!pathname.startsWith('/api/v1/deliveries')
      && !pathname.startsWith('/api/v1/artifacts/') && pathname !== '/api/v1/devices/push-registration')) {
      sendJson(response, 404, { error: 'not found' })
      return
    }
    const device = this.authenticatedDevice(requestMessage)
    if (device === undefined) {
      sendJson(response, 401, { error: 'device authentication required' })
      return
    }
    if ((device.hostRole ?? 'shell') !== 'mobile') {
      sendJson(response, 403, { error: 'delivery endpoints require a registered mobile device' })
      return
    }
    try {
      if (pathname === '/api/v1/deliveries' && method === 'GET') {
        sendJson(response, 200, {
          deliveries: store.list(device.id).filter(record => this.deliveryAuthorizationIsCurrent(record)).map(publicDelivery),
        })
        return
      }
      if (pathname === '/api/v1/devices/push-registration' && method === 'PUT') {
        if (this.unifiedPush === undefined) {
          sendJson(response, 503, { error: 'UnifiedPush is not configured' })
          return
        }
        const body = await readJsonBody(requestMessage, MAX_DELIVERY_STATUS_BODY_BYTES)
        if (typeof body.endpoint !== 'string' || typeof body.instance !== 'string' || !isRecord(body.keys)
          || typeof body.keys.p256dh !== 'string' || typeof body.keys.auth !== 'string') {
          throw new TypeError('endpoint, instance, p256dh, and auth are required')
        }
        await this.unifiedPush.setRegistration(device.id, {
          endpoint: body.endpoint, instance: body.instance,
          p256dh: body.keys.p256dh, auth: body.keys.auth,
        })
        sendJson(response, 200, { registered: true })
        return
      }
      if (pathname === '/api/v1/devices/push-registration' && method === 'DELETE') {
        if (this.unifiedPush !== undefined) this.unifiedPush.removeRegistration(device.id)
        sendJson(response, 200, { registered: false })
        return
      }
      const claimMatch = /^\/api\/v1\/deliveries\/([0-9a-f-]{36})\/claim$/.exec(pathname)
      if (claimMatch !== null && method === 'POST') {
        sendJson(response, 200, this.claimDelivery(device.id, claimMatch[1]!))
        return
      }
      const stateMatch = /^\/api\/v1\/deliveries\/([0-9a-f-]{36})\/state$/.exec(pathname)
      if (stateMatch !== null && method === 'POST') {
        const body = await readJsonBody(requestMessage, MAX_DELIVERY_STATUS_BODY_BYTES)
        const state = body.state
        if (state !== 'downloaded' && state !== 'completed' && state !== 'failed') {
          sendJson(response, 400, { error: 'invalid delivery state' })
          return
        }
        const current = store.get(stateMatch[1]!)
        if (current?.targetDeviceId !== device.id) {
          sendJson(response, 404, { error: 'delivery not found' })
          return
        }
        if (!this.deliveryAuthorizationIsCurrent(current)) {
          sendJson(response, 403, { error: 'delivery authorization is no longer active' })
          return
        }
        const updated = store.transition(current.id, state, typeof body.result === 'string' ? body.result : undefined)
        sendJson(response, 200, { delivery: publicDelivery(updated) })
        return
      }
      const artifactMatch = /^\/api\/v1\/artifacts\/([0-9a-f-]{36})$/.exec(pathname)
      if (artifactMatch !== null && method === 'GET') {
        this.streamArtifact(requestMessage, response, device.id, artifactMatch[1]!)
        return
      }
      sendJson(response, 404, { error: 'not found' })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'delivery request failed'
      const status = /not found|unavailable|expired|authorization|grant|target/i.test(message) ? 403 : 400
      sendJson(response, status, { error: message.slice(0, 256) })
    }
  }

  private authenticatedDevice(requestMessage: IncomingMessage): DeviceCredential | undefined {
    const authorization = requestMessage.headers.authorization ?? ''
    const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : ''
    for (const device of this.deviceCredentials.values()) {
      if (equalSecret(device.token, token)) return device
    }
    return undefined
  }

  private claimDelivery(deviceId: string, id: string): {
    readonly delivery: Omit<DeliveryRecord, 'authorization'>
    readonly downloadGrant: string
    readonly downloadGrantExpiresAt: string
  } {
    const store = this.deliveryStore!
    const current = store.get(id)
    if (current === undefined || current.targetDeviceId !== deviceId) throw new Error('delivery not found or not assigned to this device')
    if (Date.parse(current.expiresAt) <= Date.now() || !['pending', 'claimed'].includes(current.state)) {
      throw new Error('delivery is expired or unavailable')
    }
    if (!this.deliveryAuthorizationIsCurrent(current)) throw new Error('delivery authorization is no longer active')
    if (current.state === 'pending') store.transition(id, 'claimed')
    for (const [tokenHash, grant] of this.downloadGrants) {
      if (grant.deliveryId === id || grant.expiresAt <= Date.now()) this.downloadGrants.delete(tokenHash)
    }
    const rawGrant = randomBytes(32).toString('base64url')
    const expiresAt = Math.min(Date.now() + this.downloadGrantTtlMs, Date.parse(current.expiresAt))
    this.downloadGrants.set(createHash('sha256').update(rawGrant).digest('hex'), { deviceId, deliveryId: id, expiresAt })
    return {
      delivery: publicDelivery(store.get(id)!),
      downloadGrant: rawGrant,
      downloadGrantExpiresAt: new Date(expiresAt).toISOString(),
    }
  }

  private deliveryAuthorizationIsCurrent(record: DeliveryRecord): boolean {
    if (record.authorization.revision !== this.authorizationRevision) return false
    const decision = decideEnvironmentAuthorization({
      deviceId: record.targetDeviceId,
      provider: record.authorization.provider,
      capability: record.authorization.capability,
      ...(record.authorization.projectId === undefined ? {} : { projectId: record.authorization.projectId }),
      taskId: record.taskId,
    }, this.environmentGrants)
    return decision.kind === 'granted' && decision.grantId === record.authorization.grantId
  }

  private streamArtifact(requestMessage: IncomingMessage, response: ServerResponse, deviceId: string, id: string): void {
    const store = this.deliveryStore!
    const record = store.get(id)
    const suppliedGrant = requestMessage.headers['x-dsh-artifact-grant']
    if (record === undefined || record.state !== 'claimed' || record.targetDeviceId !== deviceId || !this.deliveryAuthorizationIsCurrent(record)
      || typeof suppliedGrant !== 'string' || suppliedGrant.length < 32) {
      sendJson(response, 403, { error: 'artifact grant denied' })
      return
    }
    const hash = createHash('sha256').update(suppliedGrant).digest('hex')
    const grant = this.downloadGrants.get(hash)
    if (grant === undefined || grant.deliveryId !== id || grant.deviceId !== deviceId || grant.expiresAt <= Date.now()) {
      sendJson(response, 403, { error: 'artifact grant expired or invalid' })
      return
    }
    this.downloadGrants.delete(hash)
    const bytes = store.readBytes(id)
    const asciiName = record.artifact.displayName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
    response.writeHead(200, {
      'Content-Type': record.artifact.mediaType,
      'Content-Length': String(bytes.byteLength),
      'Content-Disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(record.artifact.displayName)}`,
      'Digest': `sha-256=${Buffer.from(record.artifact.sha256, 'hex').toString('base64')}`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    })
    response.end(bytes)
  }

  /** Resolve an exact shell target, or the only eligible peer for single-host compatibility. */
  peer(deviceId?: string): Peer {
    const eligible = [...this.peers.values()].filter(peer => peer.socket.readyState === 1
      && peer.protocolReady && peer.hostRole === 'shell' && peer.deviceId !== undefined
      && peer.sandbox?.mode === 'bubblewrap' && peer.sandbox.available === true)
    if (deviceId !== undefined) {
      const selected = [...this.peers.values()].find(peer => peer.deviceId === deviceId)
      if (selected === undefined || !eligible.includes(selected)) {
        throw new Error(`指定执行设备 ${deviceId} 未连接、未就绪或不具备 shell 沙箱能力`)
      }
      return selected
    }
    if (eligible.length === 1) return eligible[0]!
    if (eligible.length > 1) throw new Error('存在多台可用 shell 执行设备，必须指定目标 deviceId')
    throw new Error('没有可用且沙箱已就绪的端侧 daemon 连接')
  }

  get connected(): boolean {
    return [...this.peers.values()].some(p => p.socket.readyState === 1)
  }

  /** Return a point-in-time list of authenticated, protocol-ready online devices. */
  listDevices(): ExecutionDevice[] {
    const devices: ExecutionDevice[] = []
    for (const peer of this.peers.values()) {
      if (!peer.protocolReady || peer.socket.readyState !== 1 || peer.deviceId === undefined
        || peer.hostRole === undefined || peer.platform === undefined) continue
      devices.push({
        id: peer.deviceId,
        name: peer.deviceName ?? peer.deviceId,
        platform: peer.platform,
        protocolVersion: peer.protocolVersion ?? PROTOCOL_VERSION,
        hostRole: peer.hostRole,
        shellOnlyCompatibility: peer.shellOnlyCompatibility,
        features: [...peer.features],
        ...(peer.sandbox === undefined ? {} : { sandbox: {
          mode: peer.sandbox.mode,
          available: peer.sandbox.available,
          capabilities: [...peer.sandbox.capabilities],
        } }),
        ...(peer.capabilitySnapshot === undefined ? {} : {
          capabilitySnapshot: {
            snapshotId: peer.capabilitySnapshot.snapshotId,
            revision: peer.capabilitySnapshot.revision,
            digest: peer.capabilitySnapshot.digest,
            expiresAt: peer.capabilitySnapshot.expiresAt,
            health: Date.parse(peer.capabilitySnapshot.expiresAt) <= Date.now()
              ? 'expired'
              : peer.capabilitySnapshot.summary.health,
            capabilityIds: peer.capabilitySnapshot.summary.capabilities.map(capability => capability.id),
          },
        }),
      })
    }
    return devices
  }

  /** Return a safe point-in-time view of configured devices, including offline ones. */
  listDeviceStatuses(): ExecutionDeviceStatus[] {
    const peers = new Map<string, Peer>()
    for (const peer of this.peers.values()) {
      if (peer.deviceId !== undefined && peer.socket.readyState === 1) peers.set(peer.deviceId, peer)
    }
    return [...this.deviceCredentials.values()].map(device => {
      const peer = peers.get(device.id)
      const connected = peer !== undefined
      const protocolReady = connected && peer.protocolReady
      const state: ExecutionDeviceStatus['state'] = !connected ? 'offline'
        : !protocolReady ? 'handshaking' : !peer.isAlive ? 'checking' : 'online'
      const hostRole = device.hostRole ?? 'shell'
      const shellEligible = state !== 'offline' && state !== 'handshaking' && hostRole === 'shell'
        && peer?.sandbox?.mode === 'bubblewrap' && peer.sandbox.available === true
      return {
        id: device.id,
        name: device.name || device.id,
        hostRole,
        state,
        protocolReady: !!protocolReady,
        shellEligible,
        ...(peer?.platform === undefined ? {} : { platform: peer.platform }),
        ...(peer?.protocolVersion === undefined ? {} : { protocolVersion: peer.protocolVersion }),
        ...(peer === undefined ? {} : { connectedAt: new Date(peer.connectedAt).toISOString() }),
        ...((peer?.lastPongAt ?? this.disconnectedHeartbeats.get(device.id)) === undefined ? {} : {
          lastPongAt: new Date(peer?.lastPongAt ?? this.disconnectedHeartbeats.get(device.id)!).toISOString(),
        }),
        ...(peer?.sandbox === undefined ? {} : { sandbox: { mode: peer.sandbox.mode, available: peer.sandbox.available } }),
      }
    })
  }

  /** List capabilities only from online, protocol-ready devices. */
  listCapabilities(deviceId?: string): ExecutionCapabilityStatus[] {
    const capabilities: ExecutionCapabilityStatus[] = []
    for (const peer of this.peers.values()) {
      const snapshot = peer.capabilitySnapshot
      if (!peer.protocolReady || peer.shellOnlyCompatibility || peer.socket.readyState !== 1
        || peer.deviceId === undefined || snapshot === undefined
        || (deviceId !== undefined && peer.deviceId !== deviceId)) continue
      for (const item of snapshot.summary.capabilities) {
        capabilities.push({
          deviceId: peer.deviceId,
          deviceName: peer.deviceName ?? peer.deviceId,
          provider: item.provider,
          capability: item.id,
          version: item.version,
          status: Date.parse(snapshot.expiresAt) <= Date.now() ? 'expired' : item.status,
          operations: [...item.operations],
          inputKinds: [...item.inputKinds],
          outputKinds: [...item.outputKinds],
          snapshotId: snapshot.snapshotId,
          updatedAt: item.updatedAt,
          expiresAt: snapshot.expiresAt,
          ...(item.reason === undefined ? {} : { reason: item.reason }),
        })
      }
    }
    return capabilities
  }

  /** Return the latest or a named immutable capability snapshot for one device. */
  getCapabilitySnapshot(deviceId: string, snapshotId?: string): CapabilitySnapshot | undefined {
    for (const peer of this.peers.values()) {
      if (peer.deviceId !== deviceId || peer.socket.readyState !== 1) continue
      return snapshotId === undefined
        ? peer.capabilitySnapshot === undefined ? undefined : structuredClone(peer.capabilitySnapshot)
        : (() => {
          const snapshot = peer.capabilitySnapshots.get(snapshotId)
          return snapshot === undefined ? undefined : structuredClone(snapshot)
        })()
    }
    return undefined
  }

  /** Recall a single manifest without exposing the device connection to callers. */
  async getCapabilityManifest(deviceId: string, provider: string, capability: string,
    snapshotId?: string): Promise<CapabilityManifest> {
    for (const peer of this.peers.values()) {
      if (peer.deviceId === deviceId && peer.socket.readyState === 1) {
        return await peer.getCapabilityManifest(provider, capability, snapshotId)
      }
    }
    throw new Error(`execution device is offline: ${deviceId}`)
  }

  /** Discover MCP tools from one exact online device that negotiated the MCP tools feature. */
  async listMcpTools(deviceId: string, signal?: AbortSignal): Promise<McpToolsListResult> {
    const peer = [...this.peers.values()].find(candidate => candidate.deviceId === deviceId
      && candidate.protocolReady && candidate.socket.readyState === 1)
    if (peer === undefined) throw new Error(`execution device is offline: ${deviceId}`)
    if (peer.hostRole !== 'typed' || !peer.features.includes(ProtocolFeatures.McpToolsV1)) {
      throw new Error(`execution device does not provide MCP tools: ${deviceId}`)
    }
    const value = await peer.call<unknown>(Methods.McpToolsList, {}, 60_000, signal)
    if (!isRecord(value) || typeof value.catalogVersion !== 'string' || !/^sha256-[a-f0-9]{64}$/.test(value.catalogVersion)
      || !Array.isArray(value.tools) || value.tools.length > 512
      || Buffer.byteLength(JSON.stringify(value), 'utf8') > 1_048_576) throw new Error('execution device returned an invalid MCP tool catalog')
    const names = new Set<string>()
    for (const raw of value.tools) {
      if (!isRecord(raw) || typeof raw.name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(raw.name)
        || typeof raw.serverId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(raw.serverId)
        || typeof raw.originalName !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(raw.originalName)
        || raw.name !== `${raw.serverId}__${raw.originalName}`
        || typeof raw.schemaHash !== 'string' || !/^sha256-[a-f0-9]{64}$/.test(raw.schemaHash)
        || !isRecord(raw.inputSchema)) throw new Error('execution device returned an invalid MCP tool descriptor')
      if (names.has(raw.name)) throw new Error('execution device returned duplicate MCP tool names')
      names.add(raw.name)
      normalizeJsonSchema(raw.inputSchema, 'MCP tool input schema')
      if (raw.description !== undefined && (typeof raw.description !== 'string' || raw.description.length > 1_000
        || /(?:[A-Za-z]:[\\/]|\\\\|\/(?:home|root|Users)\/)/i.test(raw.description))) {
        throw new Error('execution device returned unsafe MCP tool metadata')
      }
    }
    return value as unknown as McpToolsListResult
  }

  /** Authorize, audit and invoke one MCP tool on the exact device named by its Worker. */
  async invokeMcpTool(request: McpToolInvocationRequest, options: { readonly signal?: AbortSignal } = {}): Promise<Readonly<Record<string, import('../shared/protocol.ts').JsonValue>>> {
    const startedAt = Date.now()
    const audit = (decision: McpAuditEntry['decision'], reason?: string, grantId?: string,
      outcome?: McpAuditEntry['outcome']): void => {
      try {
        this.onMcpAudit?.({
          invocationId: request.invocationId, deviceId: request.deviceId, taskId: request.taskId,
          ...(request.projectId === undefined ? {} : { projectId: request.projectId }),
          serverId: request.serverId, toolName: request.toolName, authorizationRevision: this.authorizationRevision,
          decision, ...(grantId === undefined ? {} : { grantId }), ...(outcome === undefined ? {} : { outcome }),
          ...(outcome === undefined ? {} : { durationMs: Date.now() - startedAt }),
          ...(reason === undefined ? {} : { reason: safeAuditReason(reason) }),
        })
      } catch { /* Audit observers must not change the operation result. */ }
    }
    const peer = [...this.peers.values()].find(candidate => candidate.deviceId === request.deviceId
      && candidate.protocolReady && candidate.socket.readyState === 1)
    if (peer === undefined) {
      audit('denied', 'execution device is offline')
      throw new Error(`execution device is offline: ${request.deviceId}`)
    }
    if (peer.hostRole !== 'typed' || !peer.features.includes(ProtocolFeatures.McpToolsV1)) {
      audit('denied', 'device does not support MCP tools')
      throw new Error('execution device does not provide MCP tools')
    }
    if (!Number.isSafeInteger(request.timeoutMs) || request.timeoutMs < 1 || request.timeoutMs > 600_000
      || Buffer.byteLength(JSON.stringify(request.arguments), 'utf8') > 1_048_576) {
      audit('denied', 'MCP invocation exceeds request limits')
      throw new TypeError('MCP invocation exceeds request limits')
    }
    options.signal?.throwIfAborted()
    let catalog: McpToolsListResult
    try {
      catalog = await this.listMcpTools(request.deviceId, options.signal)
    } catch (error) {
      audit('denied', 'MCP tool catalog discovery failed', undefined,
        options.signal?.aborted ? 'cancelled' : 'failed')
      throw error
    }
    const tool = catalog.tools.find(entry => entry.name === request.toolName && entry.serverId === request.serverId
      && entry.schemaHash === request.schemaHash)
    if (catalog.catalogVersion !== request.catalogVersion || tool === undefined) {
      audit('denied', 'MCP tool catalog is stale or does not contain the requested tool')
      throw new Error('MCP tool catalog changed; refresh tools/list')
    }
    const policy = decideMcpAuthorization({
      deviceId: request.deviceId, serverId: request.serverId, toolName: request.toolName,
      taskId: request.taskId, ...(request.projectId === undefined ? {} : { projectId: request.projectId }),
    }, this.mcpGrants)
    if (policy.kind === 'denied') {
      audit('denied', 'MCP tool denied by policy')
      throw new Error('MCP tool denied by policy')
    }
    if (policy.kind === 'review' && this.mcpApprovalProvider === undefined) {
      audit('review', `MCP tool requires ${policy.mode} approval`)
      throw new McpApprovalError('approval_unavailable', `MCP tool requires ${policy.mode} approval`)
    }
    const decisionRevision = this.authorizationRevision
    const approvedFingerprint = fingerprintMcpInvocation(request, decisionRevision)
    let authorization: EnvironmentInvokeParams['authorization'] | undefined
    try {
      authorization = policy.kind === 'granted'
        ? { version: 1, revision: decisionRevision, decision: 'grant', policy: 'always', reference: policy.grantId }
        : await this.mcpApprovalProvider!({ ...request, ...(options.signal === undefined ? {} : { signal: options.signal }) }, policy.mode, decisionRevision)
    } catch (error) {
      audit('review', 'MCP tool approval failed', undefined,
        options.signal?.aborted ? 'cancelled' : 'failed')
      if (options.signal?.aborted) throw options.signal.reason ?? error
      if (error instanceof McpApprovalError) throw error
      throw new McpApprovalError('approval_unavailable', 'MCP approval provider failed', { cause: error })
    }
    if (authorization === undefined) {
      audit('review', 'MCP tool approval was not granted')
      throw new McpApprovalError('approval_denied', 'MCP tool approval was not granted')
    }
    options.signal?.throwIfAborted()
    if (authorization.revision !== decisionRevision || this.authorizationRevision !== decisionRevision) {
      audit('denied', 'authorization changed while MCP approval was pending')
      throw new McpApprovalError('approval_stale', 'authorization changed while MCP approval was pending')
    }
    if (policy.kind === 'review') {
      if (authorization.decision !== 'allowed-once'
        || fingerprintMcpInvocation(request, decisionRevision) !== approvedFingerprint) {
        audit('denied', 'MCP approval did not bind to the original invocation')
        throw new McpApprovalError('approval_stale', 'MCP approval did not bind to the original invocation')
      }
      let currentCatalog: McpToolsListResult
      try {
        currentCatalog = await this.listMcpTools(request.deviceId, options.signal)
      } catch (error) {
        audit('denied', 'MCP catalog revalidation failed after approval', undefined,
          options.signal?.aborted ? 'cancelled' : 'failed')
        throw new McpApprovalError('approval_stale', 'MCP catalog could not be revalidated after approval', { cause: error })
      }
      const currentTool = currentCatalog.tools.find(entry => entry.name === request.toolName
        && entry.serverId === request.serverId && entry.schemaHash === request.schemaHash)
      if (currentCatalog.catalogVersion !== request.catalogVersion || currentTool === undefined) {
        audit('denied', 'MCP catalog changed while approval was pending')
        throw new McpApprovalError('approval_stale', 'MCP tool catalog changed while approval was pending')
      }
    }
    audit('granted', undefined, policy.kind === 'granted' ? policy.grantId : undefined)
    const wire: McpToolCallParams = {
      invocationId: request.invocationId, catalogVersion: request.catalogVersion,
      serverId: request.serverId, toolName: request.toolName, schemaHash: request.schemaHash,
      arguments: request.arguments, authorization, timeoutMs: request.timeoutMs,
    }
    const cancel = (): void => {
      void peer.call(Methods.McpToolCancel, { invocationId: request.invocationId, authorization }, 5_000).catch(() => {})
    }
    options.signal?.addEventListener('abort', cancel, { once: true })
    try {
      options.signal?.throwIfAborted()
      const output = await peer.call<unknown>(Methods.McpToolCall, wire, request.timeoutMs + 5_000, options.signal)
      if (options.signal?.aborted) throw options.signal.reason
      if (!isRecord(output) || Buffer.byteLength(JSON.stringify(output), 'utf8') > 1_048_576) {
        throw new Error('MCP tool returned an invalid or oversized result')
      }
      audit('granted', undefined, policy.kind === 'granted' ? policy.grantId : undefined, 'succeeded')
      return output as Readonly<Record<string, import('../shared/protocol.ts').JsonValue>>
    } catch (error) {
      audit('granted', error instanceof Error ? error.message : 'MCP tool failed',
        policy.kind === 'granted' ? policy.grantId : undefined, options.signal?.aborted ? 'cancelled' : 'failed')
      throw error
    } finally {
      options.signal?.removeEventListener('abort', cancel)
    }
  }

  /** Authorize and route one typed operation to the exact authenticated snapshot owner. */
  async invokeEnvironment(params: EnvironmentInvocationRequest,
    options: { readonly signal?: AbortSignal; readonly onProgress?: (progress: EnvironmentProgressParams) => void } = {}): Promise<EnvironmentResultParams> {
    const peer = [...this.peers.values()].find(candidate => candidate.deviceId === params.deviceId)
    const { deviceId: _deviceId, sessionId: _sessionId, signal: _signal, authorization: _inputAuthorization, ...wireParams } = params
    const invocation = { ...params }
    if (peer === undefined || !peer.protocolReady || peer.socket.readyState !== 1) {
      this.auditEnvironment(invocation, 'denied', 'execution device is offline')
      throw new Error(`execution device is offline: ${params.deviceId}`)
    }
    if (peer.shellOnlyCompatibility) throw new Error('Shell-only compatible devices do not expose typed capabilities')
    const snapshot = peer.capabilitySnapshots.get(params.snapshotId)
    if (snapshot === undefined || peer.capabilitySnapshot?.snapshotId !== params.snapshotId
      || Date.parse(snapshot.expiresAt) <= Date.now()) {
      this.auditEnvironment(invocation, 'denied', 'capability snapshot is stale or unavailable')
      throw new Error('capability snapshot is stale or unavailable')
    }
    const summary = snapshot.summary.capabilities.find(item => item.provider === params.provider && item.id === params.capability)
    if (summary?.status !== 'ready' || summary.version !== params.capabilityVersion) {
      this.auditEnvironment(invocation, 'denied', 'capability is not ready at the requested version')
      throw new Error('capability is not ready at the requested version')
    }
    const policy = decideEnvironmentAuthorization({
      deviceId: params.deviceId,
      provider: params.provider,
      capability: params.capability,
      taskId: params.taskId,
      operation: params.operation,
      operationVersion: params.operationVersion,
      ...(params.projectId === undefined ? {} : { projectId: params.projectId }),
    }, this.environmentGrants)
    if (policy.kind === 'denied') {
      this.auditEnvironment(invocation, 'denied', 'environment operation denied by policy')
      throw new Error('environment operation denied by policy')
    }
    if (policy.kind === 'review' && this.environmentApprovalProvider === undefined) {
      this.auditEnvironment(invocation, policy.kind, policy.kind === 'review'
        ? `environment operation requires ${policy.mode} approval; no invocation was sent`
        : 'environment operation denied by policy')
      throw new Error(`environment operation requires ${policy.mode} approval`)
    }
    const decisionRevision = this.authorizationRevision
    let authorization = policy.kind === 'granted'
      ? { version: 1 as const, revision: decisionRevision, decision: 'grant' as const, policy: 'always' as const, reference: policy.grantId }
      : await this.environmentApprovalProvider!({ ...params, ...(options.signal === undefined ? {} : { signal: options.signal }) }, policy.mode, decisionRevision)
    if (authorization === undefined) {
      this.auditEnvironment(invocation, 'review', `environment operation ${policy.kind === 'review' ? policy.mode : 'ask'} approval was not granted`)
      throw new Error('environment operation approval was not granted')
    }
    if (this.authorizationRevision !== decisionRevision || authorization.revision !== decisionRevision) {
      this.auditEnvironment(invocation, 'denied', 'authorization changed while approval was pending')
      throw new Error('authorization changed while approval was pending; retry under the current policy')
    }
    let audited: EnvironmentInvocationRequest = { ...params, authorization }
    this.auditEnvironment(audited, 'granted', undefined, policy.kind === 'granted' ? policy.grantId : undefined)
    const manifest = await peer.getCapabilityManifest(params.provider, params.capability, params.snapshotId)
    if (this.authorizationRevision !== decisionRevision) {
      this.auditEnvironment(invocation, 'denied', 'authorization changed before invocation dispatch')
      throw new Error('authorization changed before invocation dispatch')
    }
    const operation = manifest.operations.find(item => item.id === params.operation)
    if (operation === undefined || operation.version !== params.operationVersion
      || !requestedLimitsFit(params.limits, operation.limits)) {
      this.auditEnvironment(invocation, 'denied', 'operation is undeclared or its limits exceed the provider declaration')
      throw new Error('operation is undeclared or its limits exceed the provider declaration')
    }
    const operationPreapproved = policy.kind === 'granted'
      && policy.preapprovedOperation?.id === operation.id
      && policy.preapprovedOperation.version === operation.version
    if (operation.approval === 'user' && authorization.policy !== 'ask' && !operationPreapproved) {
      if (this.environmentApprovalProvider === undefined) {
        this.auditEnvironment(invocation, 'review', 'operation requires one-time user approval')
        throw new Error('environment operation requires ask approval')
      }
      const userApproval = await this.environmentApprovalProvider!({ ...params, ...(options.signal === undefined ? {} : { signal: options.signal }) }, 'ask', decisionRevision)
      if (userApproval === undefined || this.authorizationRevision !== decisionRevision
        || userApproval.revision !== decisionRevision) {
        this.auditEnvironment(invocation, 'denied', 'operation user approval was denied or became stale')
        throw new Error('environment operation ask approval was denied or became stale')
      }
      authorization = userApproval
      audited = { ...params, authorization }
      this.auditEnvironment(audited, 'granted', 'operation user approval granted')
    }
    if (!validEnvironmentInvocation(params, operation.limits)) {
      this.auditEnvironment(invocation, 'denied', 'environment invocation fields are invalid')
      throw new TypeError('environment invocation fields are invalid')
    }
    const startedAt = Date.now()
    try {
      const result = await peer.invokeEnvironment({ ...wireParams, authorization },
        Math.min(params.limits.timeoutMs, Date.parse(params.expiresAt) - Date.now()) + 5_000,
        options.signal, options.onProgress)
      if (result.invocationId !== params.invocationId || result.state !== 'succeeded') throw new Error('environment provider returned a mismatched result')
      this.auditEnvironment(audited, 'granted', undefined, policy.kind === 'granted' ? policy.grantId : undefined, 'succeeded', Date.now() - startedAt)
      return result
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'environment provider failed'
      this.auditEnvironment(audited, 'granted', reason, policy.kind === 'granted' ? policy.grantId : undefined,
        options.signal?.aborted ? 'cancelled' : 'failed', Date.now() - startedAt)
      throw error
    }
  }

  /** Read the current policy document for the client settings surface. */
  authorizationSnapshot(): { revision: number; grants: ExecutionGrant[]; environmentGrants: EnvironmentGrant[]; mcpGrants: McpGrant[] } {
    return {
      revision: this.authorizationRevision,
      grants: this.authorizationGrants.map(grant => ({ ...grant, mode: grant.mode ?? 'always', capabilities: [...grant.capabilities] })),
      environmentGrants: this.environmentGrants.map(grant => ({ ...grant,
        ...(grant.preapprovedOperations === undefined ? {} : {
          preapprovedOperations: grant.preapprovedOperations.map(operation => ({ ...operation })),
        }),
      })),
      mcpGrants: this.mcpGrants.map(grant => ({ ...grant })),
    }
  }

  /** Atomically replace the cloud policy document, preserving local daemon limits. */
  updateAuthorization(
    expectedRevision: number,
    grants: readonly ExecutionGrant[],
    environmentGrants: readonly EnvironmentGrant[] = this.environmentGrants,
    mcpGrants: readonly McpGrant[] = this.mcpGrants,
  ): { revision: number; grants: ExecutionGrant[]; environmentGrants: EnvironmentGrant[]; mcpGrants: McpGrant[] } {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision !== this.authorizationRevision) {
      throw new Error('execution authorization revision conflict')
    }
    validateExecutionGrants(grants)
    validateEnvironmentGrants(environmentGrants)
    validateMcpGrants(mcpGrants)
    const nextGrants = grants.map(grant => ({ ...grant, mode: grant.mode ?? 'always', capabilities: [...grant.capabilities] }))
    const nextEnvironmentGrants = environmentGrants.map(grant => ({ ...grant,
      ...(grant.preapprovedOperations === undefined ? {} : {
        preapprovedOperations: grant.preapprovedOperations.map(operation => ({ ...operation })),
      }),
    }))
    const nextMcpGrants = mcpGrants.map(grant => ({ ...grant }))
    const nextRevision = this.authorizationRevision + 1
    if (!Number.isSafeInteger(nextRevision)) throw new RangeError('execution authorization revision exceeded the safe integer range')
    if (this.authorizationFile !== undefined) writeAuthorizationFile(this.authorizationFile, nextRevision, nextGrants, nextEnvironmentGrants, nextMcpGrants)
    this.authorizationGrants = nextGrants
    this.environmentGrants = nextEnvironmentGrants
    this.mcpGrants = nextMcpGrants
    this.authorizationRevision = nextRevision
    return this.authorizationSnapshot()
  }

  private auditEnvironment(params: EnvironmentInvocationRequest,
    decision: EnvironmentAuditEntry['decision'], reason?: string, grantId?: string,
    outcome?: EnvironmentAuditEntry['outcome'], durationMs?: number): void {
    if (this.onEnvironmentAudit === undefined) return
    const entry: EnvironmentAuditEntry = {
      event: outcome === undefined ? 'decision' : 'finished',
      invocationId: params.invocationId,
      deviceId: params.deviceId,
      taskId: params.taskId,
      stepId: params.stepId,
      ...(params.projectId === undefined ? {} : { projectId: params.projectId }),
      provider: params.provider,
      capability: params.capability,
      capabilityVersion: params.capabilityVersion,
      operation: params.operation,
      operationVersion: params.operationVersion,
      snapshotId: params.snapshotId,
      authorizationRevision: params.authorization?.revision ?? this.authorizationRevision,
      decision,
      ...(params.authorization === undefined ? {} : {
        approval: params.authorization.decision === 'grant' || params.authorization.policy === 'always'
          ? 'grant' : params.authorization.policy,
      }),
      ...(grantId === undefined ? {} : { grantId }),
      ...(reason === undefined ? {} : { reason: safeAuditReason(reason) }),
      ...(outcome === undefined ? {} : { outcome }),
      ...(durationMs === undefined ? {} : { durationMs }),
    }
    this.onEnvironmentAudit(entry)
  }

  /** Install the DSH approval adapter for delegate and one-time user decisions. */
  setEnvironmentApprovalProvider(provider: EnvironmentApprovalProvider, priority = 0): void {
    if (!Number.isFinite(priority)) throw new TypeError('environment approval provider priority must be finite')
    if (priority < this.environmentApprovalProviderPriority) return
    this.environmentApprovalProvider = provider
    this.environmentApprovalProviderPriority = priority
  }

  setMcpApprovalProvider(provider: McpApprovalProvider): void {
    this.mcpApprovalProvider = provider
  }

  close(): void {
    clearInterval(this.heartbeatTimer)
    if (this.deliveryCleanupTimer !== undefined) clearInterval(this.deliveryCleanupTimer)
    for (const [, peer] of this.peers) {
      try { peer.socket.close() } catch { /* 已断开 */ }
    }
    this.wss.close()
    this.server.close()
  }
}

function publicDelivery(record: DeliveryRecord): Omit<DeliveryRecord, 'authorization'> {
  const { authorization: _authorization, ...visible } = record
  return structuredClone(visible)
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  if (response.headersSent || response.destroyed) return
  const body = Buffer.from(JSON.stringify(value))
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.byteLength),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  response.end(body)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

async function readJsonBody(requestMessage: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  const contentType = requestMessage.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
  if (contentType !== 'application/json') throw new TypeError('request body must be application/json')
  const declaredLength = Number(requestMessage.headers['content-length'] ?? 0)
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) throw new RangeError('request body exceeds its byte limit')
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of requestMessage) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    length += bytes.byteLength
    if (length > maxBytes) throw new RangeError('request body exceeds its byte limit')
    chunks.push(bytes)
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new TypeError('request body must be a JSON object')
  return parsed as Record<string, unknown>
}

function requestedLimitsFit(requested: EnvironmentInvokeParams['limits'], declared: EnvironmentInvokeParams['limits']): boolean {
  return Number.isSafeInteger(requested.timeoutMs) && requested.timeoutMs > 0 && requested.timeoutMs <= declared.timeoutMs
    && Number.isSafeInteger(requested.maxInputBytes) && requested.maxInputBytes > 0 && requested.maxInputBytes <= declared.maxInputBytes
    && Number.isSafeInteger(requested.maxOutputBytes) && requested.maxOutputBytes > 0 && requested.maxOutputBytes <= declared.maxOutputBytes
    && (requested.maxArtifactBytes === undefined
      || Number.isSafeInteger(requested.maxArtifactBytes) && requested.maxArtifactBytes > 0
        && requested.maxArtifactBytes <= (declared.maxArtifactBytes ?? 0))
    && Object.keys(requested).every(key => ['timeoutMs', 'maxInputBytes', 'maxOutputBytes', 'maxArtifactBytes'].includes(key))
}

function validEnvironmentInvocation(params: EnvironmentInvocationRequest, declared: EnvironmentInvokeParams['limits']): boolean {
  const id = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
  if (![params.invocationId, params.taskId, params.stepId, params.deviceId, params.provider, params.capability,
    params.capabilityVersion, params.operation, params.operationVersion, params.snapshotId, params.idempotencyKey]
    .every(value => typeof value === 'string' && id.test(value))) return false
  if (params.projectId !== undefined && !id.test(params.projectId)) return false
  if (!Number.isFinite(Date.parse(params.expiresAt)) || Date.parse(params.expiresAt) <= Date.now()
    || Date.parse(params.expiresAt) - Date.now() > declared.timeoutMs) return false
  if (!requestedLimitsFit(params.limits, declared)) return false
  if (params.input === null || typeof params.input !== 'object' || Array.isArray(params.input)) return false
  try { return Buffer.byteLength(JSON.stringify(params.input), 'utf8') <= params.limits.maxInputBytes }
  catch { return false }
}

function safeAuditReason(value: string): string {
  return value.replace(/(?:[A-Za-z]:[\\/]|\\\\[^\\s]+|\/(?:home|root|Users)\/)[^\s]*/g, '[PATH]')
    .replace(/(token|secret|password|credential|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]')
    .replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 256)
}

function equalSecret(expected: string, supplied: string): boolean {
  const left = Buffer.from(expected)
  const right = Buffer.from(supplied)
  return left.length === right.length && timingSafeEqual(left, right)
}

function readAuthorizationFile(path: string): { revision: number; grants: ExecutionGrant[]; environmentGrants?: EnvironmentGrant[]; mcpGrants?: McpGrant[] } | undefined {
  try {
    if (!existsSync(path)) return undefined
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('authorization file must contain an object')
    const record = value as Record<string, unknown>
    const revision = record.revision ?? 0
    const grants = record.grants
    const environmentGrants = record.environmentGrants
    const mcpGrants = record.mcpGrants
    if (!Number.isSafeInteger(revision) || (revision as number) < 0
      || !Array.isArray(grants) || (environmentGrants !== undefined && !Array.isArray(environmentGrants))
      || (mcpGrants !== undefined && !Array.isArray(mcpGrants))) {
      throw new Error('authorization file has invalid fields')
    }
    // Files written before typed grants existed have no field. An explicit empty list still overrides profile defaults.
    return { revision: revision as number, grants: grants as ExecutionGrant[],
      ...(environmentGrants === undefined ? {} : { environmentGrants: environmentGrants as EnvironmentGrant[] }),
      ...(mcpGrants === undefined ? {} : { mcpGrants: mcpGrants as McpGrant[] }) }
  } catch (error) {
    throw new Error(`unable to load authorization file ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function writeAuthorizationFile(path: string, revision: number, grants: readonly ExecutionGrant[],
  environmentGrants: readonly EnvironmentGrant[], mcpGrants: readonly McpGrant[]): void {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify({ revision, grants, environmentGrants, mcpGrants }, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
    renameSync(temporary, path)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
}
