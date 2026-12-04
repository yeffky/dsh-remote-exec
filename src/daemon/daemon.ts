#!/usr/bin/env node
/**
 * dsh-remote-exec 端侧 daemon
 *
 * 职责（原文 5.2：「轻量 daemon，只负责执行命令与返回结果」）：
 * - 处理 `shellExec`：以 `bash -lc` 解释命令，流式回传输出
 * - 处理 `terminate`：先 SIGTERM，宽限期后 SIGKILL
 *
 * 它**不调模型、不存会话、不做决策**；重启后不恢复任何状态，只重新连接。
 *
 * 用法：
 *   node daemon.js --endpoint ws://host:7777 --token <secret> --work-root /path/to/work
 */
import { execFile, type ChildProcess } from 'node:child_process'
import { createServer, isIP, Socket } from 'node:net'
import { lookup } from 'node:dns/promises'
import { randomUUID } from 'node:crypto'
import { dirname, join, resolve, sep } from 'node:path'
import { existsSync } from 'node:fs'
import { chmod, lstat, mkdir, realpath, rm, unlink } from 'node:fs/promises'
import { unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { domainToASCII } from 'node:url'
import { promisify } from 'node:util'
import { WebSocket } from 'ws'
import { Methods, Events, PROTOCOL_VERSION, RpcErrorCodes, event, result, failure, parse } from '../shared/protocol.ts'
import type { EnvironmentCancelParams, EnvironmentInvokeParams, EnvironmentProgressParams, EnvironmentResultParams, ExecutionAuthorizationContext, ShellExecParams, TerminateParams } from '../shared/protocol.ts'
import {
  type EnvironmentSummary,
} from '../shared/capabilities.ts'
import { CapabilityRegistry } from './capability-registry.ts'
import { probeSandbox, spawnBash, type SandboxConfig, type SandboxMode, type SandboxStatus } from './sandbox.ts'

/** 默认 SIGTERM 到 SIGKILL 的宽限期。 */
const DEFAULT_GRACE_MS = 3_000
const PREPARE_TIMEOUT_MS = 10 * 60_000
/** 命令输出的单块上限，避免一次写入过大帧。 */
const CHUNK_LIMIT = 64 * 1024
const execFileAsync = promisify(execFile)
const PREPARE_ENV_KEYS = [
  'DSH_SUPERAGENT_GITHUB_REPOSITORY',
  'DSH_SUPERAGENT_GITHUB_NUMBER',
  'DSH_SUPERAGENT_GITHUB_PR_HEAD',
  'DSH_SUPERAGENT_NAME',
  'DSH_SUPERAGENT_TICKET',
] as const
const NETWORK_TUNNEL_TIMEOUT_MS = 15_000
const CAPABILITY_REFRESH_INTERVAL_MS = 30_000
const NETWORK_BRIDGE_SOCKET = join(tmpdir(), `dsh-remote-exec-${process.pid}.sock`)

interface LiveProcess {
  child: ChildProcess
  graceMs: number
  exited: boolean
  exitInfo: { exitCode: number | null; signal: string | null; error?: string } | null
}

interface PendingNetworkTunnel {
  readonly socket: Socket
  readonly spawnId: string
  readonly host: string
  readonly timer: NodeJS.Timeout
  upstream?: Socket
}

interface NetworkTunnel {
  readonly bridge: Socket
  readonly upstream: Socket
  readonly spawnId: string
}

const args = process.argv.slice(2)
const argOf = (name: string, fallback: string | undefined): string | undefined => {
  const i = args.indexOf(`--${name}`)
  return i > -1 ? args[i + 1] : fallback
}

function listArg(name: string, fallback: string | undefined): string[] {
  const values: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === `--${name}` && args[index + 1] !== undefined) values.push(args[index + 1]!)
  }
  return values.length > 0 ? values : (fallback ?? '').split(',').map(value => value.trim()).filter(Boolean)
}

const ENDPOINT = argOf('endpoint', process.env.REMOTE_ENDPOINT) ?? 'ws://127.0.0.1:7777'
const TOKEN = argOf('token', process.env.DAEMON_TOKEN) ?? ''
const DEVICE_ID = argOf('device-id', process.env.DEVICE_ID)
if (DEVICE_ID === undefined || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(DEVICE_ID)) {
  throw new Error('device id must be 1-128 letters, digits, dots, underscores, or hyphens')
}
if (TOKEN.length < 32) throw new Error('daemon token must contain at least 32 characters')
const DEFAULT_GRACE = Number(argOf('grace', process.env.GRACE_MS) ?? DEFAULT_GRACE_MS)
const sandboxModeValue = argOf('sandbox-mode', process.env.SANDBOX_MODE) ?? 'bubblewrap'
if (sandboxModeValue !== 'bubblewrap' && sandboxModeValue !== 'off') {
  throw new Error(`invalid sandbox mode: ${sandboxModeValue}`)
}
const SANDBOX_CONFIG: SandboxConfig = {
  mode: sandboxModeValue as SandboxMode,
  workspaceRoot: resolve(argOf('work-root', process.env.WORK_ROOT) ?? '/tmp'),
  bwrapPath: argOf('bwrap-path', process.env.BWRAP_PATH) ?? '/usr/bin/bwrap',
  commandPath: argOf('sandbox-path', process.env.SANDBOX_PATH)
    ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  envAllowlist: new Set(listArg('env-allow', process.env.SANDBOX_ENV_ALLOWLIST)
    .concat(['LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TZ', 'CI', 'NODE_ENV'])),
  readOnlyPaths: listArg('read-only-path', process.env.SANDBOX_READ_ONLY_PATHS),
  denyReadPaths: listArg('deny-read', process.env.SANDBOX_DENY_READ_PATHS),
  denyWritePaths: listArg('deny-write', process.env.SANDBOX_DENY_WRITE_PATHS),
  networkAllowedDomains: listArg('network-allow-domain', process.env.SANDBOX_NETWORK_ALLOW_DOMAINS),
  networkAllowPrivate: args.includes('--network-allow-private') || process.env.SANDBOX_NETWORK_ALLOW_PRIVATE === '1',
  networkBridgeSocket: NETWORK_BRIDGE_SOCKET,
}
const networkTunnels = new Map<string, NetworkTunnel>()
const pendingNetworkTunnels = new Map<string, PendingNetworkTunnel>()
const networkAuthorizedSpawns = new Set<string>()
const NETWORK_BRIDGE_PROMISE = SANDBOX_CONFIG.mode !== 'bubblewrap' || SANDBOX_CONFIG.networkAllowedDomains.length === 0
  ? Promise.resolve()
  : startNetworkBridge(NETWORK_BRIDGE_SOCKET)
const SANDBOX_STATUS_PROMISE: Promise<SandboxStatus> = NETWORK_BRIDGE_PROMISE
  .then(() => probeSandbox(SANDBOX_CONFIG))
  .catch(error => ({
    mode: SANDBOX_CONFIG.mode,
    available: false,
    reason: error instanceof Error ? error.message : String(error),
    capabilities: [],
  }))
let advertisedEnvironment: EnvironmentSummary | undefined
const capabilityRegistry = new CapabilityRegistry()
capabilityRegistry.register({
  id: 'dsh-remote-exec.local',
  capabilities: [{
    id: 'environment.info', version: '1', inputKinds: ['json'], outputKinds: ['json'],
    operations: [{
      id: 'system.describe', version: '1', input: 'json', output: 'json', idempotent: true,
      cancellable: false, sideEffects: [], approval: 'none',
      limits: { timeoutMs: 5_000, maxInputBytes: 1_024, maxOutputBytes: 4_096 },
    }],
    handlers: {
      'system.describe': async (_input, _signal, progress) => {
        progress(0.5)
        return { platform: process.platform, sandboxMode: SANDBOX_CONFIG.mode,
          sandboxAvailable: (await SANDBOX_STATUS_PROMISE).available }
      },
    },
    probe: async () => ({ status: 'ready' }),
  }],
})

/** Probe registered providers and return the latest stable snapshot. */
function refreshEnvironmentSummary(): Promise<EnvironmentSummary> {
  return capabilityRegistry.refresh()
}

function startNetworkBridge(path: string): Promise<void> {
  return new Promise((resolveBridge, reject) => {
    void unlink(path).catch(() => {}).then(() => {
      const server = createServer(socket => { void handleNetworkBridge(socket) })
      server.once('error', reject)
      server.listen(path, () => {
        server.removeListener('error', reject)
        void chmod(path, 0o600).then(() => resolveBridge(), reject)
      })
      process.once('exit', () => {
        try { server.close() } catch { /* already closed */ }
        try { unlinkSync(path) } catch { /* already removed */ }
      })
    })
  })
}

async function handleNetworkBridge(socket: Socket): Promise<void> {
  let handshake = Buffer.alloc(0)
  const onHandshake = (chunk: Buffer): void => {
    handshake = Buffer.concat([handshake, chunk])
    const newline = handshake.indexOf(0x0a)
    if (handshake.length > 4096 || newline < 0) {
      if (handshake.length > 4096) socket.destroy()
      return
    }
    socket.off('data', onHandshake)
    let request: unknown
    try { request = JSON.parse(handshake.subarray(0, newline).toString('utf8')) }
    catch { socket.destroy(); return }
    if (request === null || typeof request !== 'object' || Array.isArray(request)) { socket.destroy(); return }
    const { host, port } = request as { host?: unknown; port?: unknown }
    const spawnId = typeof (request as { spawnId?: unknown }).spawnId === 'string'
      ? (request as { spawnId: string }).spawnId
      : ''
    if (typeof host !== 'string' || port !== 443 || !networkDomainAllowed(host)
      || !networkAuthorizedSpawns.has(spawnId)) {
      if (typeof host === 'string' && networkAuthorizedSpawns.has(spawnId)) {
        denyNetworkRequest(spawnId, '', 'target is outside the execution host network allowlist', host)
      }
      socket.end(`${JSON.stringify({ accepted: false })}\n`)
      return
    }
    const tunnelId = randomUUID()
    const timer = setTimeout(() => {
      const pending = pendingNetworkTunnels.get(tunnelId)
      pending?.upstream?.destroy()
      pendingNetworkTunnels.delete(tunnelId)
      socket.end(`${JSON.stringify({ accepted: false })}\n`)
      emit(Events.NetworkClose, { tunnelId })
    }, NETWORK_TUNNEL_TIMEOUT_MS)
    pendingNetworkTunnels.set(tunnelId, {
      socket,
      spawnId,
      host,
      timer,
    })
    emit(Events.NetworkOpen, { tunnelId, spawnId, host, port: 443 })
  }
  socket.on('data', onHandshake)
  socket.once('error', () => { /* socket close removes tunnel state */ })
  socket.once('close', () => {
    for (const [tunnelId, pending] of pendingNetworkTunnels) {
      if (pending.socket === socket) {
        clearTimeout(pending.timer)
        pending.upstream?.destroy()
        pendingNetworkTunnels.delete(tunnelId)
        emit(Events.NetworkClose, { tunnelId })
      }
    }
  })
}

function networkDomainAllowed(host: string): boolean {
  const normalized = domainToASCII(host.toLowerCase().replace(/\.$/, ''))
  if (normalized === '' || isIP(normalized) !== 0 || normalized.length > 253
    || !normalized.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return false
  return SANDBOX_CONFIG.networkAllowedDomains.some(pattern => {
    const wildcard = pattern.startsWith('*.')
    const suffix = domainToASCII(wildcard ? pattern.slice(2) : pattern)
    return wildcard ? normalized.endsWith(`.${suffix}`) : normalized === suffix
  })
}

function isPublicAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const octets = address.split('.').map(Number)
    const [a, b] = octets
    return !(a === 0 || a === 10 || a === 127 || a! >= 224
      || (a === 100 && b! >= 64 && b! <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b! >= 16 && b! <= 31)
      || (a === 192 && (b === 0 || b === 168 || b === 88 && octets[2] === 99))
      || (a === 198 && (b === 18 || b === 19 || b === 51 && octets[2] === 100))
      || (a === 203 && b === 0 && octets[2] === 113))
  }
  if (isIP(address) !== 6) return false
  const words = ipv6Words(address)
  if (words === undefined) return false
  const first = words[0]!
  const second = words[1]!
  return (first & 0xe000) === 0x2000
    && !(first === 0x2001 && (second <= 0x01ff || second === 0x0db8))
    && first !== 0x2002
    && !(first === 0x3fff && (second & 0xf000) === 0)
}

/** Expand a validated IPv6 address so special-use prefixes compare numerically. */
function ipv6Words(address: string): number[] | undefined {
  let normalized = address.toLowerCase()
  if (normalized.includes('.')) {
    const separator = normalized.lastIndexOf(':')
    const octets = normalized.slice(separator + 1).split('.').map(Number)
    if (separator < 0 || octets.length !== 4 || octets.some(octet => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
      return undefined
    }
    normalized = `${normalized.slice(0, separator)}:${((octets[0]! << 8) | octets[1]!).toString(16)}:${((octets[2]! << 8) | octets[3]!).toString(16)}`
  }
  const compressed = normalized.includes('::')
  const halves = normalized.split('::')
  if (halves.length > 2) return undefined
  const parseHalf = (half: string): number[] | undefined => {
    if (half === '') return []
    const parts = half.split(':')
    if (parts.some(part => !/^[0-9a-f]{1,4}$/.test(part))) return undefined
    return parts.map(part => Number.parseInt(part, 16))
  }
  const left = parseHalf(halves[0]!)
  const right = parseHalf(halves[1] ?? '')
  if (left === undefined || right === undefined) return undefined
  const zeroCount = 8 - left.length - right.length
  if (compressed ? zeroCount < 1 : zeroCount !== 0) return undefined
  return [...left, ...Array<number>(zeroCount).fill(0), ...right]
}

/** 执行允许的工作根；`dir` 相对它解析，越界的标识被拒绝。 */
function workRoot(): string {
  return argOf('work-root', process.env.WORK_ROOT) ?? '/tmp'
}

/**
 * 目录不存在时要跑的准备命令，`$DIR` 会被替换成目标目录。
 *
 * 典型值是建一个 git worktree。留空表示不准备，直接在新目录里执行——对
 * 与环境无关的命令（如 hostname）够用，需要源码的命令则必须配它。
 */
function prepareCommand(): string {
  return argOf('prepare', process.env.PREPARE_COMMAND) ?? ''
}

const log = (...a: unknown[]): void => {
  console.log(new Date().toISOString().slice(11, 19), '[daemon]', ...a)
}

/** Write a command to the service log without copying common inline credentials. */
function logBashCommand(eventName: string, details: Record<string, unknown>, command: string): void {
  log('bash-command', JSON.stringify({ event: eventName, ...details, command: redactSensitiveText(command) }))
}

function redactSensitiveText(value: string): string {
  return value
    .replace(/(authorization\s*:\s*(?:bearer|basic)\s+)[^\s"'`]+/gi, '$1[REDACTED]')
    .replace(/(-----BEGIN [^-]*PRIVATE KEY-----)[\s\S]*?(-----END [^-]*PRIVATE KEY-----)/gi, '$1[REDACTED]$2')
    .replace(/(https?:\/\/)[^/@\s:]+:[^/@\s]+@/gi, '$1[REDACTED]@')
    .replace(/((?:--with-token|--user|-u)\s+)(?:"[^"]*"|'[^']*'|[^\s;&|]+)/gi, '$1[REDACTED]')
    .replace(/(^|[^\w])((?:[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|AUTHORIZATION)[A-Z0-9_]*|--(?:token|secret|password|passwd|credential|api-key|access-key|private-key|authorization))\s*(?:=|:)\s*)(?:"[^"]*"|'[^']*'|[^\s;&|]+)/gi, '$1$2[REDACTED]')
    .replace(/(--(?:token|secret|password|passwd|credential|api-key|access-key|private-key|authorization)\s+)(?:"[^"]*"|'[^']*'|[^\s;&|]+)/gi, '$1[REDACTED]')
}

/** 活跃进程，按 spawnId 索引。连接断开时全部清理。 */
const live = new Map<string, LiveProcess>()
const workspacePreparation = new Map<string, Promise<void>>()
const preparingSpawns = new Set<string>()
const cancelledSpawns = new Set<string>()
const disconnectedSpawns = new Set<string>()

let ws: WebSocket | undefined
let reconnectDelay = 1_000

function send(msg: unknown): void {
  if (ws?.readyState === 1) ws.send(JSON.stringify(msg))
}

function reply(id: number, value?: unknown): void { send(result(id, value)) }
function fail(id: number, error: unknown, code?: number): void {
  send(failure(id, error instanceof Error ? error.message : error, code))
}
function emit<T>(method: string, params: T): void { send(event(method, params)) }
function emitOn<T>(socket: WebSocket | undefined, method: string, params: T): void {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(event(method, params)))
}

/**
 * 移除凭据形状的环境变量，与 DSH 的 scrubbedParentEnv 语义一致。
 *
 * `LARK*` 例外：飞书 CLI 的配置目录变量不含凭据本身，却被这条正则命中，
 * 排除它以免端侧无法启动 lark-cli。
 */
function scrubbedEnv(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (/key|password|secret|token/i.test(key) && !key.startsWith('LARK')) continue
    out[key] = value
  }
  return out
}

/** 以分块方式推送，避免单帧过大；`offset` 是整流的字节偏移。 */
function pipeOutput(spawnId: string, stream: 'stdout' | 'stderr', source: NodeJS.ReadableStream): void {
  let offset = 0
  source.on('data', (chunk: Buffer) => {
    for (let start = 0; start < chunk.length; start += CHUNK_LIMIT) {
      const slice = chunk.subarray(start, Math.min(start + CHUNK_LIMIT, chunk.length))
      emit(Events.Output, { spawnId, stream, offset, data: slice.toString('base64') })
      offset += slice.length
    }
  })
}

/** 执行一条 shell 命令。命令交给 `bash -lc` 解释，与 bash-local 一致。 */
/**
 * 执行一条 shell 命令。
 *
 * `dir` 来自云端，是**相对标识**而非绝对路径：执行主机自己决定目录根。拼接后
 * 若目录还不存在，先用 `--prepare` 给的命令准备它（通常是建 git worktree），
 * 再执行用户的命令。准备命令失败时整个请求失败，不会在空目录里继续跑。
 */
function handleShellExec(id: number, params: ShellExecParams): void {
  const { spawnId, command, dir, env, graceMs, stdin, workspace } = params
  const supportedCapabilities = ['workspace-read', 'workspace-write', 'process', 'network', 'device']
  if (typeof spawnId !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(spawnId)) {
    return fail(id, 'spawnId is invalid', RpcErrorCodes.CapabilityDenied)
  }
  if (!Array.isArray(params.capabilities) || params.capabilities.length === 0 || params.capabilities.length > 5
    || params.capabilities.some(capability => !supportedCapabilities.includes(capability))
    || new Set(params.capabilities).size !== params.capabilities.length) {
    return fail(id, 'the cloud request did not include a supported capability set', RpcErrorCodes.CapabilityDenied)
  }
  if (!isExecutionAuthorizationContext(params.authorization)) {
    return fail(id, 'the cloud request did not include a valid versioned authorization decision', RpcErrorCodes.CapabilityDenied)
  }
  if (!['workspace-read', 'workspace-write', 'process'].every(capability => params.capabilities.includes(capability))) {
    return fail(id, 'remote Shell requires workspace-read, workspace-write, and process capabilities', RpcErrorCodes.CapabilityDenied)
  }
  if (params.capabilities.includes('device')) {
    return fail(id, 'device actions require a trusted local confirmation provider', RpcErrorCodes.CapabilityDenied)
  }
  const allowNetwork = params.capabilities.includes('network')
  if (allowNetwork && (SANDBOX_CONFIG.mode !== 'bubblewrap'
    || SANDBOX_CONFIG.networkAllowedDomains.length === 0 || SANDBOX_CONFIG.networkBridgeSocket === undefined)) {
    return fail(id, 'network capability exceeds the execution host sandbox configuration', RpcErrorCodes.CapabilityDenied)
  }
  if (typeof command !== 'string' || command === '') return fail(id, 'command is required')
  if (live.has(spawnId)) return fail(id, `spawnId ${spawnId} already active`)

  let target: string
  try {
    if (workspace !== undefined) {
      validateWorkspace(workspace)
      if (dir !== workspace.ticket) throw new Error('Ticket workspace directory does not match its ticket identifier')
      target = resolveDir(workspace.ticket)
    } else {
      target = resolveDir(dir)
    }
  } catch (error) {
    log('workspace-denied', error instanceof Error ? error.message : String(error))
    return fail(id, 'workspace path was rejected by the execution host', RpcErrorCodes.WorkspaceDenied)
  }

  logBashCommand('received', {
    requestId: id,
    spawnId,
    cwd: target,
    ticket: workspace?.ticket,
    capabilities: params.capabilities,
    authorization: {
      version: params.authorization.version,
      revision: params.authorization.revision,
      decision: params.authorization.decision,
      policy: params.authorization.policy,
      reference: redactSensitiveText(params.authorization.reference),
    },
  }, command)

  if (allowNetwork) networkAuthorizedSpawns.add(spawnId)
  preparingSpawns.add(spawnId)
  void runWithPrepare(id, spawnId, target, command, env, graceMs, stdin, workspace, allowNetwork)
    .finally(() => {
      preparingSpawns.delete(spawnId)
      cancelledSpawns.delete(spawnId)
      disconnectedSpawns.delete(spawnId)
      if (!live.has(spawnId)) networkAuthorizedSpawns.delete(spawnId)
    })
}

function validateWorkspace(workspace: NonNullable<ShellExecParams['workspace']>): void {
  const repositoryParts = workspace.repository.split('/')
  if (repositoryParts.length !== 2 || repositoryParts.some(part =>
    !/^[A-Za-z0-9_.-]{1,100}$/.test(part) || part === '.' || part === '..')) {
    throw new Error(`invalid GitHub repository identifier: ${workspace.repository}`)
  }
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(workspace.ticket)) {
    throw new Error(`invalid Superagent ticket identifier: ${workspace.ticket}`)
  }
  for (const [label, value] of [['name', workspace.name], ['number', workspace.number], ['pull request ref', workspace.prHead]] as const) {
    if (value !== undefined && (value.length > 256 || value.includes('\0'))) {
      throw new Error(`invalid ${label} in workspace context`)
    }
  }
}

/** Check untrusted authorization metadata received over the daemon wire. */
function isExecutionAuthorizationContext(value: unknown): value is ExecutionAuthorizationContext {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const allowedKeys = new Set(['version', 'revision', 'decision', 'policy', 'reference'])
  if (Object.keys(record).some(key => !allowedKeys.has(key))) return false
  if (record.version !== 1 || !Number.isSafeInteger(record.revision) || (record.revision as number) < 0
    || typeof record.reference !== 'string' || record.reference.length === 0 || record.reference.length > 256
    || /[\u0000-\u001f\u007f]/.test(record.reference)) return false
  if (record.decision === 'grant') {
    return record.policy === 'always' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(record.reference)
  }
  return record.decision === 'allowed-once' && (record.policy === 'delegate' || record.policy === 'ask')
}

/** 把云端给的相对标识拼到本机的 work-root 上，拒绝越界的标识。 */
function resolveDir(dir: string): string {
  const root = resolve(workRoot())
  if (dir === '' || dir === '.') return root
  const target = resolve(root, dir)
  if (!isWithin(root, target)) {
    throw new Error(`dir 超出工作根: ${dir} 解析为 ${target}，不在 ${root} 下`)
  }
  return target
}

function isWithin(root: string, target: string): boolean {
  return target === root || target.startsWith(root.endsWith(sep) ? root : root + sep)
}

/** 目录不存在时先跑准备命令，再执行用户命令；准备失败则整个请求失败。 */
async function runWithPrepare(id: number, spawnId: string, target: string, command: string,
  env: Record<string, string> | undefined, graceMs: number | undefined, stdin: string | undefined,
  workspace?: ShellExecParams['workspace'], allowNetwork = false): Promise<void> {
  const sandboxStatus = await SANDBOX_STATUS_PROMISE
  if (!sandboxStatus.available) {
    log('sandbox-denied', sandboxStatus.reason ?? 'sandbox unavailable')
    return fail(id, 'the configured operating-system sandbox is unavailable', RpcErrorCodes.SandboxUnavailable)
  }
  if (workspace !== undefined) {
    try { await ensureWorkspaceReady(target, env, workspace, allowNetwork, spawnId) }
    catch (error) {
      if (disconnectedSpawns.has(spawnId)) return
      log('workspace-preparation-failed', redactSensitiveText(error instanceof Error ? error.message : String(error)))
      return fail(id, 'workspace preparation failed on the execution host; inspect its service log', RpcErrorCodes.PreparationFailed)
    }
    if (cancelledSpawns.has(spawnId)) {
      if (!disconnectedSpawns.has(spawnId)) fail(id, 'execution cancelled during workspace preparation')
      return
    }
    await startCommand(id, spawnId, target, command, env, graceMs, stdin, workspace, allowNetwork)
    return
  }

  try { await ensureWithinWorkRoot(target) }
  catch (error) {
    if (disconnectedSpawns.has(spawnId)) return
    log('workspace-denied', error instanceof Error ? error.message : String(error))
    return fail(id, 'workspace path was rejected by the execution host', RpcErrorCodes.WorkspaceDenied)
  }

  if (cancelledSpawns.has(spawnId)) {
    if (!disconnectedSpawns.has(spawnId)) fail(id, 'execution cancelled during directory preparation')
    return
  }

  if (!existsSync(target)) {
    const prepare = prepareCommand()
    if (prepare === '') {
      // 没有准备命令时建空目录：与环境无关的命令（如 hostname）仍可执行。
      try { await mkdir(target, { recursive: true }) }
      catch (error) {
        if (disconnectedSpawns.has(spawnId)) return
        return fail(id, `创建目录失败: ${error instanceof Error ? error.message : String(error)}`)
      }
    } else {
      try { await runPrepare(prepare, target, env, workspace, allowNetwork, spawnId) }
      catch (error) {
        if (disconnectedSpawns.has(spawnId)) return
        log('workspace-preparation-failed', redactSensitiveText(error instanceof Error ? error.message : String(error)))
        return fail(id, 'workspace preparation failed on the execution host; inspect its service log', RpcErrorCodes.PreparationFailed)
      }
    }
  }

  if (cancelledSpawns.has(spawnId)) {
    if (!disconnectedSpawns.has(spawnId)) fail(id, 'execution cancelled during directory preparation')
    return
  }
  await startCommand(id, spawnId, target, command, env, graceMs, stdin, undefined, allowNetwork)
}

async function ensureWorkspaceReady(target: string, env: Record<string, string> | undefined,
  workspace: NonNullable<ShellExecParams['workspace']>, allowNetwork: boolean, spawnId: string): Promise<void> {
  let preparation = workspacePreparation.get(target)
  if (preparation === undefined) {
    preparation = Promise.resolve().then(async () => {
      await ensureWithinWorkRoot(target)
      let createdByPrepare = false
      if (!existsSync(target)) {
        const prepare = prepareCommand()
        if (prepare === '') throw new Error(`remote workspace ${workspace.repository} requires a daemon --prepare command`)
        try {
          await runPrepare(prepare, target, env, workspace, allowNetwork, spawnId)
          createdByPrepare = true
        } catch (error) {
          await rm(target, { recursive: true, force: true }).catch(() => {})
          throw error
        }
      }
      try {
        await ensureWithinWorkRoot(target)
        await verifyWorkspace(target, workspace.repository)
      } catch (error) {
        if (createdByPrepare) await rm(target, { recursive: true, force: true }).catch(() => {})
        throw error
      }
    })
    workspacePreparation.set(target, preparation)
  }
  try { await preparation }
  finally {
    if (workspacePreparation.get(target) === preparation) workspacePreparation.delete(target)
  }
}

async function ensureWithinWorkRoot(target: string): Promise<void> {
  const root = resolve(workRoot())
  await mkdir(root, { recursive: true })
  const canonicalRoot = await realpath(root)
  try {
    if ((await lstat(target)).isSymbolicLink()) throw new Error('Ticket workspace cannot be a symlink')
    const canonicalTarget = await realpath(target)
    if (!isWithin(canonicalRoot, canonicalTarget)) {
      throw new Error('Ticket workspace escapes work-root')
    }
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error
    let ancestor = dirname(target)
    while (!existsSync(ancestor) && ancestor !== dirname(ancestor)) ancestor = dirname(ancestor)
    const canonicalAncestor = await realpath(ancestor)
    if (!isWithin(canonicalRoot, canonicalAncestor)) {
      throw new Error('Ticket workspace escapes work-root')
    }
  }
}

function prepareEnvironment(env: Record<string, string> | undefined,
  workspace: ShellExecParams['workspace'], target: string): Record<string, string> {
  const result: Record<string, string> = { ...(env ?? {}) }
  for (const key of PREPARE_ENV_KEYS) delete result[key]
  delete result.DSH_SUPERAGENT_DIR
  delete result.SSH_AUTH_SOCK
  delete result.SSH_AGENT_PID
  if (workspace === undefined) return result
  const values: Record<string, string | undefined> = {
    DSH_SUPERAGENT_GITHUB_REPOSITORY: workspace.repository,
    DSH_SUPERAGENT_GITHUB_NUMBER: workspace.number,
    DSH_SUPERAGENT_GITHUB_PR_HEAD: workspace.prHead,
    DSH_SUPERAGENT_NAME: workspace.name,
    DSH_SUPERAGENT_TICKET: workspace.ticket,
  }
  for (const key of PREPARE_ENV_KEYS) {
    const value = values[key]
    if (value !== undefined) result[key] = value
  }
  result.DSH_SUPERAGENT_DIR = '/workspace'
  return result
}

async function verifyWorkspace(target: string, repository: string): Promise<void> {
  let origin: string
  try {
    const output = await execFileAsync('git', ['-C', target, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      env: scrubbedEnv(),
    })
    origin = output.stdout.trim()
  } catch (error) {
    throw new Error(`prepared workspace is not a Git checkout: ${error instanceof Error ? error.message : String(error)}`)
  }
  const actualRepository = repositoryFromOrigin(origin)
  if (actualRepository !== repository.toLowerCase()) {
    throw new Error(`prepared workspace origin mismatch: expected ${repository}, got ${actualRepository ?? 'an unrecognized GitHub origin'}`)
  }
}

function repositoryFromOrigin(origin: string): string | undefined {
  // HTTPS userinfo can persist in .git/config and become readable to authorized commands.
  const match = origin.match(/^(?:https?:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/]+\/[^/]+?)(?:\.git)?$/i)
  return match?.[1]?.toLowerCase()
}

/** 在 daemon 本机跑一次准备命令；`$DIR` 是远程 Ticket 目录。 */
async function runPrepare(template: string, target: string, env: Record<string, string> | undefined,
  workspace: ShellExecParams['workspace'], allowNetwork: boolean, spawnId: string): Promise<void> {
  await mkdir(target, { recursive: true })
  const command = template.replaceAll('$DIR', '/workspace')
  const startedAt = Date.now()
  logBashCommand('prepare-starting', { cwd: dirname(target), ticket: workspace?.ticket }, command)
  await new Promise<void>((done, reject) => {
    void spawnBash({
      command: 'bash',
      args: workspace === undefined ? ['-lc', command] : ['--noprofile', '--norc', '-c', command],
      cwd: target,
      workspaceRoot: target,
      env: prepareEnvironment(env, workspace, target),
      config: SANDBOX_CONFIG,
      allowNetwork,
      networkScopeId: spawnId,
    }).then(child => {
      child.stdin?.end()
      let err = ''
      let timedOut = false
      let forceKillTimer: NodeJS.Timeout | undefined
      const timeout = setTimeout(() => {
        timedOut = true
        try { child.kill('SIGTERM') } catch { /* 子进程可能已退出 */ }
        forceKillTimer = setTimeout(() => {
          try { child.kill('SIGKILL') } catch { /* 子进程可能已退出 */ }
        }, DEFAULT_GRACE_MS)
      }, PREPARE_TIMEOUT_MS)
      const clearTimers = (): void => {
        clearTimeout(timeout)
        if (forceKillTimer !== undefined) clearTimeout(forceKillTimer)
      }
      child.stderr?.on('data', (chunk: Buffer) => { err += chunk.toString('utf8') })
      child.on('spawn', () => {
        log('bash-command', JSON.stringify({ event: 'prepare-started', pid: child.pid, ticket: workspace?.ticket }))
      })
      child.on('error', (error: Error) => {
        clearTimers()
        log('bash-command', JSON.stringify({ event: 'prepare-spawn-error', ticket: workspace?.ticket, error: error.message }))
        reject(new Error(`${error.message}\n${err}`.trim()))
      })
      child.on('close', (code) => {
        clearTimers()
        log('bash-command', JSON.stringify({
          event: timedOut ? 'prepare-timed-out' : 'prepare-exited',
          ticket: workspace?.ticket,
          exitCode: code,
          durationMs: Date.now() - startedAt,
        }))
        if (timedOut) return reject(new Error(`prepare timed out after ${PREPARE_TIMEOUT_MS}ms\n${err}`.trim()))
        if (code === 0) done()
        else reject(new Error(err.trim() || `prepare exited with ${code}`))
      })
    }).catch(error => reject(error))
  })
}

async function startCommand(id: number, spawnId: string, target: string, command: string,
  env: Record<string, string> | undefined, graceMs: number | undefined, stdin: string | undefined,
  workspace?: ShellExecParams['workspace'], allowNetwork = false): Promise<void> {
  const commandEnv: Record<string, string> = { ...(env ?? {}) }
  for (const key of PREPARE_ENV_KEYS) delete commandEnv[key]
  delete commandEnv.DSH_SUPERAGENT_DIR
  delete commandEnv.SSH_AUTH_SOCK
  delete commandEnv.SSH_AGENT_PID
  if (workspace !== undefined) {
    commandEnv.DSH_SUPERAGENT_DIR = '/workspace'
    commandEnv.DSH_SUPERAGENT_GITHUB_REPOSITORY = workspace.repository
    commandEnv.DSH_SUPERAGENT_TICKET = workspace.ticket
    if (workspace.name !== undefined) commandEnv.DSH_SUPERAGENT_NAME = workspace.name
    if (workspace.number !== undefined) commandEnv.DSH_SUPERAGENT_GITHUB_NUMBER = workspace.number
    if (workspace.prHead !== undefined) commandEnv.DSH_SUPERAGENT_GITHUB_PR_HEAD = workspace.prHead
  }
  const startedAt = Date.now()
  logBashCommand('starting', {
    requestId: id,
    spawnId,
    cwd: target,
    ticket: workspace?.ticket,
  }, command)
  let child: ChildProcess
  try {
    const writableWorkspace = workspace === undefined ? target : resolveDir(workspace.ticket)
    child = await spawnBash({
      command: 'bash', args: ['-lc', command], cwd: target,
      workspaceRoot: writableWorkspace,
      env: commandEnv, config: SANDBOX_CONFIG, allowNetwork,
      networkScopeId: spawnId,
    })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    log('bash-command', JSON.stringify({ event: 'sandbox-denied', requestId: id, spawnId, ticket: workspace?.ticket, reason }))
    closeNetworkForSpawn(spawnId, 'command did not start')
    fail(id, 'the operating-system sandbox rejected this command', RpcErrorCodes.SandboxDenied)
    return
  }

  const entry: LiveProcess = {
    child,
    graceMs: graceMs ?? DEFAULT_GRACE,
    exited: false,
    exitInfo: null,
  }
  live.set(spawnId, entry)

  if (child.stdin !== null) {
    if (stdin === undefined) child.stdin.end()
    else child.stdin.end(String(stdin))
  }
  if (child.stdout !== null) pipeOutput(spawnId, 'stdout', child.stdout)
  if (child.stderr !== null) pipeOutput(spawnId, 'stderr', child.stderr)

  child.on('spawn', () => {
    log('bash-command', JSON.stringify({ event: 'started', requestId: id, spawnId, pid: child.pid }))
    emit(Events.Spawned, { spawnId, pid: child.pid })
    reply(id, { spawnId, pid: child.pid })
  })
  child.on('error', (error: Error) => {
    entry.exited = true
    const safeError = 'the shell process failed to start on the execution host; inspect its service log'
    entry.exitInfo = { exitCode: null, signal: null, error: safeError }
    log('bash-command', JSON.stringify({ event: 'spawn-error', requestId: id, spawnId, error: error.message }))
    closeNetworkForSpawn(spawnId, 'command failed to start')
    emit(Events.Exit, { spawnId, ...entry.exitInfo })
    fail(id, safeError)
  })
  child.on('close', (code, signal) => {
    entry.exited = true
    entry.exitInfo = { exitCode: code, signal: signal ?? null }
    log('bash-command', JSON.stringify({
      event: 'exited',
      requestId: id,
      spawnId,
      exitCode: code,
      signal: signal ?? null,
      durationMs: Date.now() - startedAt,
    }))
    closeNetworkForSpawn(spawnId, 'command finished')
    emit(Events.Exit, { spawnId, exitCode: code, signal: signal ?? null })
  })
}

/** 终止进程：先 SIGTERM，宽限期后升级为 SIGKILL。 */
function handleTerminate(id: number, params: TerminateParams): void {
  const entry = live.get(params.spawnId)
  if (entry === undefined) {
    if (preparingSpawns.has(params.spawnId)) {
      cancelledSpawns.add(params.spawnId)
      return reply(id, { terminated: true, reason: 'cancelled-before-spawn' })
    }
    return reply(id, { terminated: false, reason: 'unknown' })
  }
  if (entry.exited) return reply(id, { terminated: false, reason: 'already-exited' })

  const grace = params.graceMs ?? entry.graceMs
  try { entry.child.kill('SIGTERM') } catch { /* 已退出 */ }
  const timer = setTimeout(() => {
    try { entry.child.kill('SIGKILL') } catch { /* 已退出 */ }
  }, grace)
  entry.child.once('close', () => { clearTimeout(timer) })
  reply(id, { terminated: true })
}

/** Return one registered manifest; the request can never select an arbitrary command. */
function handleCapabilityManifest(id: number, params: Record<string, unknown>): void {
  const snapshotId = params.snapshotId
  const provider = params.provider
  const capability = params.capability
  if (typeof snapshotId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(snapshotId)
    || typeof provider !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(provider)
    || typeof capability !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(capability)) {
    return fail(id, 'capability manifest request is invalid', RpcErrorCodes.CapabilityDenied)
  }
  const manifest = capabilityRegistry.manifest(snapshotId, provider, capability)
  if (manifest === undefined) {
    return fail(id, 'capability is not registered on this daemon', RpcErrorCodes.CapabilityDenied)
  }
  reply(id, manifest)
}

async function handleEnvironmentInvoke(id: number, value: Record<string, unknown>): Promise<void> {
  const params = value as unknown as EnvironmentInvokeParams
  if (!isExecutionAuthorizationContext(params.authorization)
    || typeof params.invocationId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(params.invocationId)
    || typeof params.taskId !== 'string' || params.taskId.length === 0 || params.taskId.length > 128
    || typeof params.stepId !== 'string' || params.stepId.length === 0 || params.stepId.length > 128
    || (params.projectId !== undefined && (typeof params.projectId !== 'string' || params.projectId.length > 128))
    || ![params.provider, params.capability, params.capabilityVersion, params.operation, params.operationVersion, params.snapshotId]
      .every(field => typeof field === 'string' && field.length > 0 && field.length <= 128)
    || typeof params.limits !== 'object' || params.limits === null
    || ![params.limits.timeoutMs, params.limits.maxInputBytes, params.limits.maxOutputBytes]
      .every(limit => Number.isSafeInteger(limit) && Number(limit) > 0)
    || params.input === null || typeof params.input !== 'object' || Array.isArray(params.input)) {
    return fail(id, 'environment invocation is invalid', RpcErrorCodes.EnvironmentDenied)
  }
  const invocationSocket = ws
  reply(id, { accepted: true })
  const progress = (state: EnvironmentProgressParams['state'], value?: number): void => {
    emitOn(invocationSocket, Events.EnvironmentProgress, { invocationId: params.invocationId, state, ...(value === undefined ? {} : { progress: value }) })
  }
  progress('queued')
  progress('running')
  void capabilityRegistry.invoke(params, value => progress('running', value)).then(output => {
    emitOn(invocationSocket, Events.EnvironmentResult, { invocationId: params.invocationId, state: 'succeeded', output } satisfies EnvironmentResultParams)
  }).catch(error => {
    const message = error instanceof Error ? error.message : ''
    const cancelled = message.includes('cancelled')
    const result: EnvironmentResultParams = cancelled
      ? { invocationId: params.invocationId, state: 'cancelled' }
      : { invocationId: params.invocationId, state: 'failed', error: {
        code: message.includes('timed out') ? 'operation_timeout' : 'operation_failed',
        message: message.includes('timed out') ? 'provider operation timed out' : 'provider operation failed; inspect the execution device log',
      } }
    emitOn(invocationSocket, Events.EnvironmentResult, result)
  })
}

function handleEnvironmentCancel(params: Record<string, unknown>): boolean {
  const invocationId = params.invocationId
  if (typeof invocationId !== 'string' || !isExecutionAuthorizationContext(params.authorization)) return false
  return capabilityRegistry.cancel(invocationId)
}

function route(msg: Record<string, unknown>): void {
  const id = typeof msg.id === 'number' ? msg.id : undefined
  const method = msg.method
  if (typeof method !== 'string') return
  const params = (msg.params ?? {}) as Record<string, unknown>
  if (id === undefined) {
    handleNetworkEvent(method, params)
    return
  }
  try {
    switch (method) {
      case Methods.ShellExec:
        return handleShellExec(id, params as unknown as ShellExecParams)
      case Methods.WorkspaceExec: {
        const workspace = (params as unknown as ShellExecParams).workspace
        if (workspace === undefined) return fail(id, 'workspace context is required')
        return handleShellExec(id, params as unknown as ShellExecParams)
      }
      case Methods.Terminate:
        return handleTerminate(id, params as unknown as TerminateParams)
      case Methods.CapabilityManifest:
        return handleCapabilityManifest(id, params)
      case Methods.EnvironmentInvoke:
        void handleEnvironmentInvoke(id, params)
        return
      case Methods.EnvironmentCancel:
        return reply(id, { accepted: handleEnvironmentCancel(params) })
      default:
        return fail(id, `unknown method ${method}`)
    }
  } catch (error) { fail(id, error) }
}

function handleNetworkEvent(method: string, params: Record<string, unknown>): void {
  const tunnelId = typeof params.tunnelId === 'string' ? params.tunnelId : undefined
  if (tunnelId === undefined) return
  if (method === Events.NetworkReady) {
    const pending = pendingNetworkTunnels.get(tunnelId)
    if (pending === undefined) return
    if (params.accepted !== true) return rejectPendingNetworkTunnel(tunnelId, 'cloud network policy denied the target', false)
    void connectNetworkTunnel(tunnelId, pending)
    return
  }
  if (method === Events.NetworkClose) {
    rejectPendingNetworkTunnel(tunnelId, 'cloud closed the network tunnel', false)
    closeLocalNetworkTunnel(tunnelId, 'cloud closed the network tunnel', false)
    return
  }
  if (method === Events.NetworkDenied) {
    const spawnId = typeof params.spawnId === 'string' ? params.spawnId : undefined
    const reason = typeof params.reason === 'string' ? params.reason : 'cloud network policy denied the target'
    if (spawnId !== undefined) closeNetworkForSpawn(spawnId, reason)
  }
}

function rejectPendingNetworkTunnel(tunnelId: string, reason: string, notifyCloud: boolean): void {
  const pending = pendingNetworkTunnels.get(tunnelId)
  if (pending === undefined) return
  pendingNetworkTunnels.delete(tunnelId)
  clearTimeout(pending.timer)
  pending.upstream?.destroy()
  if (!pending.socket.destroyed) pending.socket.end(`${JSON.stringify({ accepted: false, reason })}\n`)
  if (notifyCloud) emit(Events.NetworkClose, { tunnelId, reason })
}

async function connectNetworkTunnel(tunnelId: string, pending: PendingNetworkTunnel): Promise<void> {
  let addresses
  try { addresses = await lookup(pending.host, { all: true, verbatim: true }) }
  catch {
    return rejectPendingNetworkTunnel(tunnelId, 'target DNS lookup failed on the execution host', true)
  }
  if (pendingNetworkTunnels.get(tunnelId) !== pending || pending.socket.destroyed
    || !networkAuthorizedSpawns.has(pending.spawnId)) return
  if (addresses.length === 0 || (!SANDBOX_CONFIG.networkAllowPrivate
    && addresses.some(address => !isPublicAddress(address.address)))) {
    denyNetworkRequest(pending.spawnId, tunnelId, 'target resolves to a private or non-public address', pending.host)
    return rejectPendingNetworkTunnel(tunnelId, 'target resolves to a private or non-public address', true)
  }
  const selected = addresses[0]!
  const upstream = new Socket()
  pending.upstream = upstream
  upstream.setTimeout(NETWORK_TUNNEL_TIMEOUT_MS, () => upstream.destroy(new Error('target connection timed out')))
  let connected = false
  upstream.once('connect', () => {
    if (pendingNetworkTunnels.get(tunnelId) !== pending || pending.socket.destroyed
      || !networkAuthorizedSpawns.has(pending.spawnId)) {
      upstream.destroy()
      return
    }
    connected = true
    pendingNetworkTunnels.delete(tunnelId)
    clearTimeout(pending.timer)
    upstream.setTimeout(0)
    const tunnel: NetworkTunnel = { bridge: pending.socket, upstream, spawnId: pending.spawnId }
    networkTunnels.set(tunnelId, tunnel)
    pending.socket.write(`${JSON.stringify({ accepted: true })}\n`)
    pending.socket.on('data', data => { if (!upstream.write(data)) pending.socket.pause() })
    upstream.on('drain', () => pending.socket.resume())
    upstream.on('data', data => { if (!pending.socket.write(data)) upstream.pause() })
    pending.socket.on('drain', () => upstream.resume())
    pending.socket.on('close', () => closeLocalNetworkTunnel(tunnelId, 'sandbox proxy closed', true))
    upstream.on('close', () => closeLocalNetworkTunnel(tunnelId, 'target connection closed', true))
    pending.socket.on('error', () => closeLocalNetworkTunnel(tunnelId, 'sandbox proxy failed', true))
    upstream.on('error', () => closeLocalNetworkTunnel(tunnelId, 'target connection failed', true))
  })
  upstream.once('error', () => {
    if (!connected) rejectPendingNetworkTunnel(tunnelId, 'target connection failed on the execution host', true)
  })
  upstream.connect({ host: selected.address, port: 443, family: selected.family })
}

function closeLocalNetworkTunnel(tunnelId: string, reason: string, notifyCloud: boolean): void {
  const tunnel = networkTunnels.get(tunnelId)
  if (tunnel === undefined) return
  networkTunnels.delete(tunnelId)
  tunnel.bridge.destroy()
  tunnel.upstream.destroy()
  if (notifyCloud) emit(Events.NetworkClose, { tunnelId, reason })
}

function closeNetworkForSpawn(spawnId: string, reason: string): void {
  for (const [tunnelId, pending] of pendingNetworkTunnels) {
    if (pending.spawnId === spawnId) rejectPendingNetworkTunnel(tunnelId, reason, true)
  }
  for (const [tunnelId, tunnel] of networkTunnels) {
    if (tunnel.spawnId === spawnId) closeLocalNetworkTunnel(tunnelId, reason, true)
  }
  networkAuthorizedSpawns.delete(spawnId)
}

function denyNetworkRequest(spawnId: string, tunnelId: string, reason: string, target?: string): void {
  if (!networkAuthorizedSpawns.has(spawnId)) return
  const safeTarget = target?.replace(/[^A-Za-z0-9.-]/g, '').slice(0, 253)
  const reference = safeTarget === undefined ? reason : `${reason}: ${safeTarget}`
  log('network-tunnel-denied', JSON.stringify({ spawnId, tunnelId, target: safeTarget, reason }))
  emit(Events.NetworkDenied, {
    spawnId,
    tunnelId,
    ...(safeTarget === undefined ? {} : { target: safeTarget }),
    reason: reference,
  })
  closeNetworkForSpawn(spawnId, reference)
}

/** 清理全部在跑进程。断连与退出时调用，避免遗留孤儿进程。 */
function cleanup(): void {
  capabilityRegistry.cancelAll()
  for (const [tunnelId] of pendingNetworkTunnels) rejectPendingNetworkTunnel(tunnelId, 'daemon disconnected', false)
  for (const [tunnelId] of networkTunnels) closeLocalNetworkTunnel(tunnelId, 'daemon disconnected', false)
  networkAuthorizedSpawns.clear()
  for (const spawnId of preparingSpawns) {
    cancelledSpawns.add(spawnId)
    disconnectedSpawns.add(spawnId)
  }
  for (const [, entry] of live) {
    try { entry.child.kill('SIGTERM') } catch { /* 已退出 */ }
  }
  live.clear()
}

function connect(): void {
  let capabilityRefreshTimer: NodeJS.Timeout | undefined
  let refreshingCapabilities = false
  advertisedEnvironment = undefined
  const socket = new WebSocket(ENDPOINT, {
    headers: TOKEN === '' ? {} : { authorization: `Bearer ${TOKEN}` },
  })
  ws = socket

  socket.on('open', () => {
    reconnectDelay = 1_000
    log(`已连接 ${ENDPOINT}`)
    void SANDBOX_STATUS_PROMISE.then(sandbox => {
      if (sandbox.mode === 'off') log('警告: 沙箱已通过显式配置关闭，命令将以未隔离模式运行')
      else if (!sandbox.available) log('沙箱不可用，执行请求将失败关闭:', sandbox.reason)
      else log('沙箱已就绪:', sandbox.capabilities.join(','))
      return refreshEnvironmentSummary().then(environment => {
      if (socket.readyState !== WebSocket.OPEN || ws !== socket) return
      advertisedEnvironment = environment
      emit(Events.Ready, {
        protocolVersion: PROTOCOL_VERSION,
        hostRole: 'shell',
        ...(DEVICE_ID === undefined ? {} : { deviceId: DEVICE_ID }),
        platform: process.platform,
        pid: process.pid,
        // 云端据此把绝对路径翻译成相对标识，因而无需知道本机的磁盘布局。
        workRoot: resolve(workRoot()),
        sandbox,
        environment: advertisedEnvironment,
      })
      })
    })
    capabilityRefreshTimer = setInterval(() => {
      if (refreshingCapabilities || socket.readyState !== WebSocket.OPEN || advertisedEnvironment === undefined) return
      refreshingCapabilities = true
      void refreshEnvironmentSummary().then(environment => {
        if (environment.digest === advertisedEnvironment?.digest) return
        advertisedEnvironment = environment
        emit(Events.CapabilitiesUpdated, { environment })
      }).catch(error => {
        log('能力健康刷新失败:', error instanceof Error ? error.message : String(error))
      }).finally(() => { refreshingCapabilities = false })
    }, CAPABILITY_REFRESH_INTERVAL_MS)
  })

  socket.on('message', (raw: unknown) => {
    const msg = parse(raw)
    if (msg !== undefined) route(msg)
  })

  socket.on('close', () => {
    log('连接断开，正在重连…')
    if (capabilityRefreshTimer !== undefined) clearInterval(capabilityRefreshTimer)
    advertisedEnvironment = undefined
    cleanup()
    setTimeout(connect, reconnectDelay)
    reconnectDelay = Math.min(reconnectDelay * 2, 30_000)
  })

  socket.on('error', (error: Error) => { log('连接错误:', error.message) })
}

log(`端侧 daemon 启动 | endpoint=${ENDPOINT} | workRoot=${resolve(workRoot())}`)
connect()

process.on('SIGINT', () => {
  log('收到 SIGINT，清理进程')
  cleanup()
  ws?.close()
  process.exit(0)
})
