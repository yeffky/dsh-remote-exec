/** Standalone typed execution host for an authenticated Windows user session. */
import { execFile } from 'node:child_process'
import { appendFileSync, chmodSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import WebSocket from 'ws'
import { CapabilityRegistry, type LocalCapabilityDefinition, type LocalCapabilityProvider } from './capability-registry.ts'
import { McpStdioClient, type McpStdioConfig } from './mcp-stdio.ts'
import { createMcpGatewayProvider, validateMcpGatewayOperationConfig, type McpGatewayCapabilityConfig, type McpGatewayOperationConfig } from './mcp-gateway.ts'
import { createJianyingEditProvider, createJianyingMcpToolsClient, JIAN_YING_SAFE_TOOL_NAMES, type JianyingEditAdapterConfig } from './jianying-edit-adapter.ts'
import { McpDeviceAggregator, type McpServerToolsClient } from './mcp-aggregator.ts'
import { CAPABILITY_SCHEMA_VERSION, type CapabilityInputKind, type CapabilityOutputKind, type EnvironmentSummary, type OperationDescriptor } from '../shared/capabilities.ts'
import { environmentSummaryDigest } from '../shared/capabilities.ts'
import { normalizeJsonSchema } from '../shared/json-schema.ts'
import { Events, Methods, ProtocolFeatures, PROTOCOL_VERSION, event, failure, parse, request as rpcRequest, result } from '../shared/protocol.ts'
import type { EnvironmentInvokeParams, JsonValue, McpToolCallParams, McpToolCancelParams } from '../shared/protocol.ts'

const execFileAsync = promisify(execFile)
const RECONNECT_MIN_MS = 1_000
const RECONNECT_MAX_MS = 30_000

type WindowsOperationConfig = McpGatewayOperationConfig
type WindowsCapabilityConfig = McpGatewayCapabilityConfig

interface WindowsProviderConfig {
  readonly id: string
  readonly mcp: McpStdioConfig
  readonly requiresInteractiveDesktop: boolean
  readonly capabilities: readonly WindowsCapabilityConfig[]
  readonly sandbox?: { readonly assetRoot?: string; readonly workspaceRoot?: string }
  readonly exposedTools?: readonly string[]
  readonly jianyingEdit?: JianyingEditAdapterConfig
  readonly enabled?: boolean
}

export type WindowsAgentConnectionState = 'connecting' | 'handshaking' | 'online' | 'reconnecting' | 'error' | 'stopped'

export interface WindowsAgentRuntimeStatus {
  readonly state: WindowsAgentConnectionState
  readonly updatedAt: string
  readonly reason?: string
}

/** User-session configuration for the Windows Agent. */
export interface WindowsAgentConfig {
  readonly endpoint: string
  readonly deviceId: string
  readonly token: string
  readonly refreshIntervalMs: number
  readonly logPath?: string
  readonly providers: readonly WindowsProviderConfig[]
  readonly onStatus?: (status: WindowsAgentRuntimeStatus) => void
  readonly onCapabilities?: (summary: EnvironmentSummary) => void
}

/** Load and validate the local Windows Agent configuration file. */
export function readWindowsAgentConfig(path: string): WindowsAgentConfig {
  if (!isAbsolute(path)) throw new TypeError('Windows Agent config path must be absolute')
  const stat = lstatSync(path)
  if (!stat.isFile()) throw new Error('Windows Agent config must be a regular file')
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  return validateWindowsAgentConfig(parsed, path)
}

/** Validate an in-memory configuration supplied by a trusted local host application. */
export function validateWindowsAgentConfig(value: unknown, sourcePath = join(homedir(), 'AppData', 'Local', 'dsh-remote-exec', 'windows-agent.json')): WindowsAgentConfig {
  if (!isAbsolute(sourcePath)) throw new TypeError('Windows Agent config path must be absolute')
  const path = resolve(sourcePath)
  const parsed: unknown = value
  if (!isRecord(parsed) || typeof parsed.endpoint !== 'string' || typeof parsed.deviceId !== 'string'
    || typeof parsed.token !== 'string' || !Array.isArray(parsed.providers)) throw new TypeError('invalid Windows Agent config')
  const endpoint = new URL(parsed.endpoint)
  if (!['wss:', 'ws:'].includes(endpoint.protocol) || endpoint.username !== '' || endpoint.password !== ''
    || (endpoint.protocol === 'ws:' && !['localhost', '127.0.0.1', '::1'].includes(endpoint.hostname))) {
    throw new TypeError('Windows Agent endpoint must use WSS except on loopback')
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(parsed.deviceId) || parsed.token.length < 32) {
    throw new TypeError('Windows Agent device identity or credential is invalid')
  }
  const configuredRefreshInterval = parsed.refreshIntervalMs
  const refreshIntervalMs = configuredRefreshInterval === undefined ? 30_000 : configuredRefreshInterval
  if (typeof refreshIntervalMs !== 'number' || !Number.isSafeInteger(refreshIntervalMs)
    || refreshIntervalMs < 10_000 || refreshIntervalMs > 3_600_000) {
    throw new RangeError('Windows Agent refreshIntervalMs must be between 10000 and 3600000')
  }
  const providers = parsed.providers.map((value, index) => readProviderConfig(value, index))
  if (new Set(providers.map(provider => provider.id)).size !== providers.length) throw new TypeError('duplicate Windows provider ID')
  return {
    endpoint: endpoint.toString(), deviceId: parsed.deviceId, token: parsed.token, refreshIntervalMs, providers,
    logPath: join(dirname(path), 'windows-agent.log'),
    ...(typeof parsed.onStatus === 'function' ? { onStatus: parsed.onStatus as WindowsAgentConfig['onStatus'] } : {}),
    ...(typeof parsed.onCapabilities === 'function'
      ? { onCapabilities: parsed.onCapabilities as WindowsAgentConfig['onCapabilities'] } : {}),
  }
}

/** Inspect a candidate MCP provider locally and return only tool names and schema fingerprints. */
export async function inspectWindowsProvider(value: unknown): Promise<readonly { readonly name: string; readonly description?: string; readonly inputSchemaHash?: string }[]> {
  const provider = readProviderConfig(value, 0)
  const client = new McpStdioClient(provider.mcp)
  try {
    return await client.inspectTools()
  } finally {
    await client.close()
  }
}

/** Connect the typed Windows host, publish local MCP capabilities, and reconnect until stopped. */
export async function startWindowsAgent(config: WindowsAgentConfig): Promise<() => Promise<void>> {
  if (process.platform !== 'win32') throw new Error('Windows Agent can run only on Windows')
  const registry = new CapabilityRegistry()
  const mcpClients = new Map<string, McpStdioClient>()
  const aggregatorServers: Array<{ id: string; enabled: boolean; allowedTools: readonly string[]; client: McpServerToolsClient }> = []
  registry.register(createWindowsLocalProvider())
  for (const configuredProvider of config.providers) {
    if (configuredProvider.enabled === false) continue
    const provider: WindowsProviderConfig = {
      ...configuredProvider,
      capabilities: configuredProvider.capabilities
        .filter(capability => capability.enabled !== false)
        .map(capability => ({ ...capability, operations: capability.operations.filter(operation => operation.enabled !== false) }))
        .filter(capability => capability.operations.length > 0),
    }
    if (provider.jianyingEdit === undefined && provider.capabilities.length === 0 && (provider.exposedTools?.length ?? 0) === 0) continue
    const client = new McpStdioClient(provider.mcp)
    mcpClients.set(provider.id, client)
    const probeDesktop = async (): Promise<boolean> => await probeInteractiveDesktop() === 'ready'
    if (provider.jianyingEdit !== undefined) {
      aggregatorServers.push({
        id: provider.id, enabled: true, allowedTools: JIAN_YING_SAFE_TOOL_NAMES,
        client: createJianyingMcpToolsClient(client, provider.jianyingEdit, probeDesktop),
      })
    } else if ((provider.exposedTools?.length ?? 0) > 0) {
      aggregatorServers.push({ id: provider.id, enabled: true, allowedTools: provider.exposedTools!, client })
    }
    if (provider.jianyingEdit !== undefined) {
      registry.register(createJianyingEditProvider(provider.id, client, provider.jianyingEdit, probeDesktop))
    } else if (provider.capabilities.length > 0) {
      registry.register(createMcpGatewayProvider(provider, client, probeDesktop,
        async (capability, operation) => await showLocalApproval(provider.id, capability, operation)))
    }
  }
  const mcpAggregator = new McpDeviceAggregator(aggregatorServers)
  let stopped = false
  let socket: WebSocket | undefined
  let retryTimer: NodeJS.Timeout | undefined
  let refreshTimer: NodeJS.Timeout | undefined
  let readinessTimer: NodeJS.Timeout | undefined
  let reconnectDelay = RECONNECT_MIN_MS
  const reportStatus = (state: WindowsAgentConnectionState, reason?: string): void => {
    try { config.onStatus?.({ state, updatedAt: new Date().toISOString(), ...(reason ? { reason } : {}) }) } catch { /* UI observers cannot disrupt the Agent. */ }
  }
  const reportCapabilities = (summary: EnvironmentSummary): void => {
    try { config.onCapabilities?.(summary) } catch { /* UI observers cannot disrupt the Agent. */ }
  }
  const send = (message: unknown): void => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message))
  }
  const connect = (): void => {
    if (stopped) return
    reportStatus('connecting')
    const current = new WebSocket(config.endpoint, { headers: { authorization: `Bearer ${config.token}` } })
    socket = current
    current.on('open', () => {
      reconnectDelay = RECONNECT_MIN_MS
      reportStatus('handshaking')
      readinessTimer = setTimeout(() => {
        if (socket === current) reportStatus('error', 'readiness-timeout')
      }, 15_000).unref()
      void advertise(current)
      refreshTimer = setInterval(() => { void publishChanges(current) }, config.refreshIntervalMs).unref()
    })
    current.on('message', (raw: unknown) => { void handleHubMessage(current, raw) })
    current.on('close', (code, rawReason) => {
      if (socket !== current) return
      socket = undefined
      mcpAggregator.cancelAll()
      if (readinessTimer !== undefined) clearTimeout(readinessTimer)
      readinessTimer = undefined
      const closeReason = rawReason.toString('utf8')
      const duplicateDevice = code === 1008 && closeReason === 'device already connected'
      if (duplicateDevice) {
        reportStatus('error', 'device-already-connected')
        return
      }
      reportStatus(stopped ? 'stopped' : 'reconnecting')
      if (refreshTimer !== undefined) clearInterval(refreshTimer)
      scheduleReconnect()
    })
    current.on('error', error => { writeAgentLog(config, 'WebSocket error', safeError(error)) })
  }
  const scheduleReconnect = (): void => {
    if (stopped || retryTimer !== undefined) return
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      connect()
    }, reconnectDelay)
    retryTimer.unref()
    reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS)
  }
  const advertise = async (current: WebSocket): Promise<void> => {
    try {
      const environment = await registry.refresh()
      if (socket !== current || current.readyState !== WebSocket.OPEN) return
      reportCapabilities(environment)
      send(event(Events.Ready, {
        protocolVersion: PROTOCOL_VERSION,
        hostRole: 'typed',
        features: [ProtocolFeatures.McpToolsV1],
        deviceId: config.deviceId,
        platform: 'win32',
        pid: process.pid,
        environment,
      }))
    } catch (error) {
      writeAgentLog(config, 'capability probe failed', safeError(error))
      current.close(1011, 'capability probe failed')
    }
  }
  const publishChanges = async (current: WebSocket): Promise<void> => {
    if (socket !== current || current.readyState !== WebSocket.OPEN) return
    try {
      const environment = await registry.refresh()
      if (socket === current && current.readyState === WebSocket.OPEN) {
        reportCapabilities(environment)
        send(event(Events.CapabilitiesUpdated, { environment }))
      }
    } catch (error) {
      writeAgentLog(config, 'capability refresh failed', safeError(error))
    }
  }
  const handleHubMessage = async (current: WebSocket, raw: unknown): Promise<void> => {
    if (socket !== current) return
    const message = parse(raw)
    if (message?.method === Events.ReadyAccepted) {
      const params = isRecord(message.params) ? message.params : undefined
      if (params?.deviceId === config.deviceId && params.protocolVersion === PROTOCOL_VERSION) {
        if (readinessTimer !== undefined) clearTimeout(readinessTimer)
        readinessTimer = undefined
        reportStatus('online')
      }
      return
    }
    if (message === undefined || typeof message.id !== 'number' || typeof message.method !== 'string') return
    const id = message.id
    const params = message.params
    try {
      switch (message.method) {
        case Methods.CapabilityManifest: {
          const value = readManifestRequest(params)
          const manifest = registry.manifest(value.snapshotId, value.provider, value.capability)
          if (manifest === undefined) throw new Error('capability manifest is unavailable')
          send(result(id, manifest))
          break
        }
        case Methods.EnvironmentInvoke: {
          const invocation = readEnvironmentInvocation(params)
          send(result(id, { accepted: true }))
          void registry.invoke(invocation, progress => send(event(Events.EnvironmentProgress, {
            invocationId: invocation.invocationId, state: 'running', progress,
          }))).then(output => {
            send(event(Events.EnvironmentResult, { invocationId: invocation.invocationId, state: 'succeeded', output }))
          }).catch(error => {
            send(event(Events.EnvironmentResult, {
              invocationId: invocation.invocationId,
              state: 'failed',
              error: { code: 'windows-provider-failed', message: safeError(error) },
            }))
          })
          break
        }
        case Methods.EnvironmentCancel: {
          const invocationId = readInvocationId(params)
          send(result(id, { cancelled: registry.cancel(invocationId) }))
          break
        }
        case Methods.McpToolsList: {
          send(result(id, await mcpAggregator.listTools()))
          break
        }
        case Methods.McpToolCall: {
          const invocation = readMcpToolCall(params)
          const startedAt = Date.now()
          writeAgentLog(config, 'MCP tool call started', `invocation=${invocation.invocationId} server=${invocation.serverId} tool=${invocation.toolName}`)
          try {
            const output = await mcpAggregator.callTool(invocation)
            writeAgentLog(config, 'MCP tool call succeeded', `invocation=${invocation.invocationId} server=${invocation.serverId} tool=${invocation.toolName} durationMs=${Date.now() - startedAt}`)
            send(result(id, output))
          } catch (error) {
            writeAgentLog(config, 'MCP tool call failed', `invocation=${invocation.invocationId} server=${invocation.serverId} tool=${invocation.toolName} durationMs=${Date.now() - startedAt} reason=${safeError(error)}`)
            throw error
          }
          break
        }
        case Methods.McpToolCancel: {
          const cancellation = readMcpToolCancel(params)
          const cancelled = mcpAggregator.cancel(cancellation.invocationId)
          writeAgentLog(config, 'MCP tool call cancellation', `invocation=${cancellation.invocationId} cancelled=${cancelled}`)
          send(result(id, { cancelled }))
          break
        }
        default:
          send(failure(id, 'unsupported typed operation method'))
      }
    } catch (error) {
      send(failure(id, safeError(error)))
    }
  }

  const stop = async (): Promise<void> => {
    if (stopped) return
    stopped = true
    if (retryTimer !== undefined) clearTimeout(retryTimer)
    if (refreshTimer !== undefined) clearInterval(refreshTimer)
    if (readinessTimer !== undefined) clearTimeout(readinessTimer)
    registry.cancelAll()
    mcpAggregator.cancelAll()
    socket?.close(1000, 'agent stopped')
    await Promise.all([...mcpClients.values()].map(client => client.close().catch(() => {})))
    reportStatus('stopped')
  }
  process.once('SIGINT', () => { void stop() })
  process.once('SIGTERM', () => { void stop() })
  reportStatus('connecting')
  connect()
  return stop
}

function createWindowsLocalProvider(): LocalCapabilityProvider {
  const environment: LocalCapabilityDefinition = {
    id: 'environment.info', version: '1', inputKinds: ['json'], outputKinds: ['json'],
    operations: [{
      id: 'system.describe', version: '1', input: 'json', output: 'json', idempotent: true, cancellable: false,
      sideEffects: [], approval: 'none', limits: { timeoutMs: 5_000, maxInputBytes: 1_024, maxOutputBytes: 4_096 },
    }],
    probe: async () => ({ status: 'ready' }),
    handlers: {
      'system.describe': async () => ({ platform: 'win32', architecture: process.arch, nodeMajor: Number(process.versions.node.split('.')[0]) }),
    },
  }
  const desktop: LocalCapabilityDefinition = {
    id: 'desktop.interactive', version: '1', inputKinds: ['json'], outputKinds: ['json'],
    operations: [{
      id: 'session.status', version: '1', input: 'json', output: 'json', idempotent: true, cancellable: false,
      sideEffects: [], approval: 'none', limits: { timeoutMs: 8_000, maxInputBytes: 1_024, maxOutputBytes: 2_048 },
    }],
    probe: async () => {
      const state = await probeInteractiveDesktop()
      return state === 'ready' ? { status: 'ready' } : { status: 'blocked', reason: state }
    },
    handlers: { 'session.status': async () => ({ state: await probeInteractiveDesktop() }) },
  }
  return { id: 'dsh.windows.local', capabilities: [environment, desktop] }
}

async function probeInteractiveDesktop(): Promise<'ready' | 'desktop-session-unavailable'> {
  const script = `$source = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class DshDesktopProbe {
  [DllImport("user32.dll", SetLastError=true)] public static extern IntPtr GetProcessWindowStation();
  [DllImport("user32.dll", SetLastError=true)] public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder info, uint length, out uint needed);
  public static bool IsDefaultDesktop() {
    IntPtr station = GetProcessWindowStation();
    if (station == IntPtr.Zero) return false;
    uint stationNameLength; var stationName = new StringBuilder(128);
    if (!GetUserObjectInformation(station, 2, stationName, 128, out stationNameLength) || stationName.ToString() != "WinSta0") return false;
    IntPtr desktop = OpenInputDesktop(0, false, 1);
    if (desktop == IntPtr.Zero) return false;
    try { uint needed; var name = new StringBuilder(128); return GetUserObjectInformation(desktop, 2, name, 128, out needed) && name.ToString() == "Default"; }
    finally { CloseDesktop(desktop); }
  }
}
'@; Add-Type -TypeDefinition $source; if ([DshDesktopProbe]::IsDefaultDesktop()) { 'ready' } else { 'desktop-session-unavailable' }`
  try {
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-WindowStyle', 'Hidden', '-Command', script], {
      windowsHide: true, timeout: 5_000, maxBuffer: 1_024,
    })
    return stdout.trim() === 'ready' ? 'ready' : 'desktop-session-unavailable'
  } catch {
    return 'desktop-session-unavailable'
  }
}

async function showLocalApproval(provider: string, capability: string, operation: string): Promise<boolean> {
  const script = `Add-Type -AssemblyName System.Windows.Forms; $choice = [System.Windows.Forms.MessageBox]::Show($env:DSH_APPROVAL_MESSAGE, 'dsh-remote-exec local approval', [System.Windows.Forms.MessageBoxButtons]::YesNo, [System.Windows.Forms.MessageBoxIcon]::Warning); [Console]::Out.Write($choice.ToString())`
  try {
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-WindowStyle', 'Hidden', '-Command', script], {
      windowsHide: true,
      timeout: 120_000,
      maxBuffer: 1_024,
      env: minimalWindowsEnvironment({ DSH_APPROVAL_MESSAGE: `Allow ${provider}/${capability}/${operation} on this Windows device?` }),
    })
    return stdout.trim() === 'Yes'
  } catch {
    return false
  }
}

function readProviderConfig(value: unknown, index: number): WindowsProviderConfig {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.mcp !== 'object' || value.mcp === null
    || !Array.isArray(value.capabilities)) throw new TypeError(`invalid Windows provider at index ${index}`)
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value.id)) throw new TypeError(`invalid Windows provider ID at index ${index}`)
  const exposedTools = value.exposedTools === undefined ? [] : value.exposedTools
  if (!Array.isArray(exposedTools) || exposedTools.length > 256
    || !exposedTools.every(tool => typeof tool === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(tool))
    || new Set(exposedTools).size !== exposedTools.length) throw new TypeError(`invalid exposed MCP tools for ${value.id}`)
  const mcp = value.mcp as Record<string, unknown>
  if (typeof mcp.command !== 'string' || !isAbsolute(mcp.command) || !Array.isArray(mcp.args)
    || !mcp.args.every(argument => typeof argument === 'string')) throw new TypeError(`invalid MCP process config for ${value.id}`)
  if (mcp.cwd !== undefined && (typeof mcp.cwd !== 'string' || !isAbsolute(mcp.cwd))) throw new TypeError(`MCP working directory must be absolute for ${value.id}`)
  if (mcp.env !== undefined && !isStringRecord(mcp.env)) throw new TypeError(`invalid MCP environment for ${value.id}`)
  const capabilities = value.capabilities.map((entry, capabilityIndex) => readCapabilityConfig(entry, `${value.id}[${capabilityIndex}]`))
  if (typeof value.requiresInteractiveDesktop !== 'boolean') throw new TypeError(`requiresInteractiveDesktop must be configured for ${value.id}`)
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') throw new TypeError(`invalid enabled state for ${value.id}`)
  let sandbox: WindowsProviderConfig['sandbox']
  if (value.sandbox !== undefined) {
    if (!isRecord(value.sandbox) || Object.keys(value.sandbox).some(key => !['assetRoot', 'workspaceRoot'].includes(key))) {
      throw new TypeError(`invalid MCP sandbox roots for ${value.id}`)
    }
    const readRoot = (root: unknown, name: string): string | undefined => {
      if (root === undefined) return undefined
      if (typeof root !== 'string' || !isAbsolute(root)) throw new TypeError(`${name} must be an absolute path for ${value.id}`)
      const canonical = realpathSync(root)
      if (!statSync(canonical).isDirectory()) throw new TypeError(`${name} must be an existing directory for ${value.id}`)
      return canonical
    }
    const assetRoot = readRoot(value.sandbox.assetRoot, 'MCP assetRoot')
    const workspaceRoot = readRoot(value.sandbox.workspaceRoot, 'MCP workspaceRoot')
    if (assetRoot !== undefined && workspaceRoot !== undefined && pathsOverlap(assetRoot, workspaceRoot)) {
      throw new TypeError(`MCP assetRoot and workspaceRoot must be separate for ${value.id}`)
    }
    sandbox = { ...(assetRoot === undefined ? {} : { assetRoot }), ...(workspaceRoot === undefined ? {} : { workspaceRoot }) }
  }
  let jianyingEdit: JianyingEditAdapterConfig | undefined
  if (value.adapter !== undefined) {
    if (capabilities.length !== 0 || value.requiresInteractiveDesktop !== true) {
      throw new TypeError(`invalid fixed Windows adapter configuration for ${value.id}`)
    }
    if (value.adapter === 'jianying-edit-mcp' && isRecord(value.jianyingEdit)) {
      const adapter = value.jianyingEdit
      if (exposedTools.length > 0) throw new TypeError(`raw Jianying MCP tools cannot be exposed beside the path-safe adapter for ${value.id}`)
      if (typeof adapter.assetRoot !== 'string' || typeof adapter.workspaceRoot !== 'string'
        || typeof adapter.draftRoot !== 'string' || !isRecord(adapter.toolSchemaHashes)) {
        throw new TypeError(`invalid Jianying edit adapter roots or schema fingerprints for ${value.id}`)
      }
      const assetRoot = readExistingDirectory(adapter.assetRoot, 'Jianying asset root', value.id)
      const workspaceRoot = readExistingDirectory(adapter.workspaceRoot, 'Jianying workspace root', value.id)
      const draftRoot = readExistingDirectory(adapter.draftRoot, 'Jianying draft root', value.id)
      if (pathsOverlap(assetRoot, workspaceRoot) || pathsOverlap(assetRoot, draftRoot)
        || pathsOverlap(workspaceRoot, draftRoot)) {
        throw new TypeError(`Jianying asset, workspace, and draft roots must be separate for ${value.id}`)
      }
      const buildTool = adapter.toolSchemaHashes.build
      if (typeof buildTool !== 'string' || !/^sha256-[a-f0-9]{64}$/.test(buildTool)) {
        throw new TypeError(`Jianying edit MCP schema fingerprints must be reviewed for ${value.id}`)
      }
      if (adapter.ffprobePath !== undefined && (typeof adapter.ffprobePath !== 'string' || !isAbsolute(adapter.ffprobePath))) {
        throw new TypeError(`Jianying ffprobePath must be absolute for ${value.id}`)
      }
      jianyingEdit = {
        assetRoot, workspaceRoot, draftRoot, buildToolSchemaHash: buildTool,
        ...(typeof adapter.ffprobePath === 'string' ? { ffprobePath: adapter.ffprobePath } : {}),
      }
    } else {
      throw new TypeError(`invalid fixed Windows adapter configuration for ${value.id}`)
    }
  }
  return {
    id: value.id,
    mcp: {
      command: mcp.command,
      args: mcp.args as string[],
      ...(typeof mcp.cwd === 'string' ? { cwd: mcp.cwd } : {}),
      ...(isStringRecord(mcp.env) ? { env: mcp.env } : {}),
    },
    requiresInteractiveDesktop: value.requiresInteractiveDesktop,
    capabilities,
    ...(exposedTools.length === 0 ? {} : { exposedTools: exposedTools as string[] }),
    ...(sandbox === undefined ? {} : { sandbox }),
    enabled: value.enabled !== false,
    ...(jianyingEdit === undefined ? {} : { jianyingEdit }),
  }
}

function readExistingDirectory(value: unknown, label: string, providerId: string): string {
  if (typeof value !== 'string' || !isAbsolute(value)) throw new TypeError(`${label} must be an absolute path for ${providerId}`)
  const canonical = realpathSync(value)
  if (!statSync(canonical).isDirectory()) throw new TypeError(`${label} must be an existing directory for ${providerId}`)
  return canonical
}

function readCapabilityConfig(value: unknown, path: string): WindowsCapabilityConfig {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.version !== 'string' || !Array.isArray(value.operations)) {
    throw new TypeError(`invalid Windows capability config: ${path}`)
  }
  const operations = value.operations.map((entry, index) => {
    if (!isRecord(entry) || typeof entry.mcpTool !== 'string') throw new TypeError(`missing MCP tool mapping: ${path}.operations[${index}]`)
    const { mcpTool, ...descriptor } = entry
    if (typeof descriptor.id !== 'string' || typeof descriptor.version !== 'string'
      || descriptor.input !== 'json' || descriptor.output !== 'json'
      || typeof descriptor.idempotent !== 'boolean' || typeof descriptor.cancellable !== 'boolean'
      || !Array.isArray(descriptor.sideEffects) || !descriptor.sideEffects.every(item => typeof item === 'string')
      || !['none', 'local', 'user'].includes(String(descriptor.approval)) || !isRecord(descriptor.limits)) {
      throw new TypeError(`invalid operation config: ${path}.operations[${index}]`)
    }
    if (descriptor.enabled !== undefined && typeof descriptor.enabled !== 'boolean') {
      throw new TypeError(`invalid operation enabled state: ${path}.operations[${index}]`)
    }
    if (descriptor.schemaHash !== undefined
      && (typeof descriptor.schemaHash !== 'string' || !/^sha256-[a-f0-9]{64}$/.test(descriptor.schemaHash))) {
      throw new TypeError(`invalid MCP schema fingerprint: ${path}.operations[${index}]`)
    }
    const inputSchema = descriptor.inputSchema === undefined ? undefined : normalizeJsonSchema(descriptor.inputSchema, `${path}.operations[${index}].inputSchema`)
    const outputSchema = descriptor.outputSchema === undefined ? undefined : normalizeJsonSchema(descriptor.outputSchema, `${path}.operations[${index}].outputSchema`)
    if (inputSchema !== undefined && inputSchema.type !== 'object' || outputSchema !== undefined && outputSchema.type !== 'object') {
      throw new TypeError(`MCP operation schemas must describe JSON objects: ${path}.operations[${index}]`)
    }
    return validateMcpGatewayOperationConfig({ ...descriptor, ...(inputSchema === undefined ? {} : { inputSchema }),
      ...(outputSchema === undefined ? {} : { outputSchema }), mcpTool }, `${path}.operations[${index}]`)
  })
  if (operations.length === 0 || new Set(operations.map(operation => operation.id)).size !== operations.length
    || new Set(operations.map(operation => operation.mcpTool)).size !== operations.length) {
    throw new TypeError(`Windows operations must be nonempty and uniquely mapped: ${path}`)
  }
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') throw new TypeError(`invalid capability enabled state: ${path}`)
  return { id: value.id, version: value.version, operations, enabled: value.enabled !== false }
}

function readManifestRequest(value: unknown): { snapshotId: string; provider: string; capability: string } {
  if (!isRecord(value) || !isValidId(value.snapshotId) || !isValidId(value.provider) || !isValidId(value.capability)) {
    throw new TypeError('invalid capability manifest request')
  }
  return { snapshotId: value.snapshotId, provider: value.provider, capability: value.capability }
}

function readInvocationId(value: unknown): string {
  if (!isRecord(value) || !isValidId(value.invocationId)) throw new TypeError('invalid environment invocation ID')
  return value.invocationId
}

function readMcpToolCall(value: unknown): McpToolCallParams {
  if (!isRecord(value) || !isValidId(value.invocationId) || typeof value.catalogVersion !== 'string'
    || !/^sha256-[a-f0-9]{64}$/.test(value.catalogVersion)
    || typeof value.serverId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value.serverId)
    || typeof value.toolName !== 'string' || value.toolName.length > 256
    || typeof value.schemaHash !== 'string' || !/^sha256-[a-f0-9]{64}$/.test(value.schemaHash)
    || !isRecord(value.arguments) || !isJsonRecord(value.arguments)
    || !Number.isSafeInteger(value.timeoutMs) || Number(value.timeoutMs) < 1 || Number(value.timeoutMs) > 600_000) {
    throw new TypeError('invalid MCP tool call request')
  }
  const authorization = readMcpAuthorization(value.authorization)
  return {
    invocationId: value.invocationId,
    catalogVersion: value.catalogVersion,
    serverId: value.serverId,
    toolName: value.toolName,
    schemaHash: value.schemaHash,
    arguments: value.arguments,
    authorization,
    timeoutMs: Number(value.timeoutMs),
  }
}

function readMcpToolCancel(value: unknown): McpToolCancelParams {
  if (!isRecord(value) || !isValidId(value.invocationId)) throw new TypeError('invalid MCP cancellation request')
  return { invocationId: value.invocationId, authorization: readMcpAuthorization(value.authorization) }
}

function readMcpAuthorization(value: unknown): McpToolCallParams['authorization'] {
  if (!isRecord(value) || value.version !== 1 || !Number.isSafeInteger(value.revision) || Number(value.revision) < 0
    || (value.decision !== 'grant' && value.decision !== 'allowed-once')
    || (value.policy !== 'always' && value.policy !== 'delegate' && value.policy !== 'ask')
    || typeof value.reference !== 'string' || value.reference.length === 0 || value.reference.length > 256) {
    throw new TypeError('invalid MCP authorization context')
  }
  return {
    version: 1,
    revision: Number(value.revision),
    decision: value.decision,
    policy: value.policy,
    reference: value.reference,
  }
}

function readEnvironmentInvocation(value: unknown): EnvironmentInvokeParams {
  if (!isRecord(value) || !isRecord(value.limits) || !isRecord(value.input) || !isRecord(value.authorization)) {
    throw new TypeError('invalid environment invocation')
  }
  const expiresAt = readStringField(value, 'expiresAt')
  if (!Number.isFinite(Date.parse(expiresAt)) || (value.projectId !== undefined && !isValidId(value.projectId))) {
    throw new TypeError('invalid environment invocation identity')
  }
  const limits = value.limits
  const timeoutMs = readPositiveInteger(limits.timeoutMs)
  const maxInputBytes = readPositiveInteger(limits.maxInputBytes)
  const maxOutputBytes = readPositiveInteger(limits.maxOutputBytes)
  const maxArtifactBytes = limits.maxArtifactBytes === undefined ? undefined : readPositiveInteger(limits.maxArtifactBytes)
  if (!isJsonRecord(value.input)) throw new TypeError('invalid environment invocation data')
  const auth = value.authorization
  const decision = auth.decision
  const policy = auth.policy
  if (auth.version !== 1 || typeof auth.revision !== 'number' || !Number.isSafeInteger(auth.revision) || auth.revision < 0
    || typeof auth.reference !== 'string' || auth.reference.length > 1_024
    || (decision !== 'grant' && decision !== 'allowed-once')
    || (policy !== 'always' && policy !== 'delegate' && policy !== 'ask')) {
    throw new TypeError('invalid environment authorization context')
  }
  return {
    invocationId: readIdField(value, 'invocationId'),
    taskId: readIdField(value, 'taskId'),
    stepId: readIdField(value, 'stepId'),
    ...(value.projectId === undefined ? {} : { projectId: value.projectId }),
    provider: readIdField(value, 'provider'),
    capability: readIdField(value, 'capability'),
    capabilityVersion: readIdField(value, 'capabilityVersion'),
    operation: readIdField(value, 'operation'),
    operationVersion: readIdField(value, 'operationVersion'),
    snapshotId: readIdField(value, 'snapshotId'),
    idempotencyKey: readIdField(value, 'idempotencyKey'),
    expiresAt,
    limits: {
      timeoutMs, maxInputBytes, maxOutputBytes,
      ...(maxArtifactBytes === undefined ? {} : { maxArtifactBytes }),
    },
    authorization: {
      version: 1, revision: auth.revision, decision, policy, reference: auth.reference,
    },
    input: value.input,
  }
}

function readIdField(value: Record<string, unknown>, key: string): string {
  const item = value[key]
  if (!isValidId(item)) throw new TypeError(`invalid environment invocation field: ${key}`)
  return item
}

function readStringField(value: Record<string, unknown>, key: string): string {
  const item = value[key]
  if (typeof item !== 'string') throw new TypeError(`invalid environment invocation field: ${key}`)
  return item
}

function readPositiveInteger(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw new TypeError('invalid operation limit')
  return value
}

function isValidId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every(item => typeof item === 'string')
}

function pathsOverlap(left: string, right: string): boolean {
  const leftToRight = relative(left, right)
  const rightToLeft = relative(right, left)
  return leftToRight === '' || rightToLeft === ''
    || (!isAbsolute(leftToRight) && leftToRight !== '..' && !leftToRight.startsWith(`..${sep}`))
    || (!isAbsolute(rightToLeft) && rightToLeft !== '..' && !rightToLeft.startsWith(`..${sep}`))
}

function isJsonRecord(value: Record<string, unknown>): value is Record<string, JsonValue> {
  try { return Buffer.byteLength(JSON.stringify(value), 'utf8') <= 8 * 1024 * 1024 } catch { return false }
}

function minimalWindowsEnvironment(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = { ...extra }
  for (const name of ['PATH', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE']) {
    const value = process.env[name]
    if (value !== undefined) env[name] = value
  }
  return env
}

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/(?:[A-Za-z]:[\\/]|\\\\[^\s]+|\/(?:home|root|Users)\/)[^\s]*/g, '[PATH]')
    .replace(/token|secret|password|credential|authorization/gi, '[REDACTED]').slice(0, 256)
}

async function main(): Promise<void> {
  const configPathIndex = process.argv.indexOf('--config')
  const configPath = configPathIndex < 0 ? join(homedir(), 'AppData', 'Local', 'dsh-remote-exec', 'windows-agent.json')
    : process.argv[configPathIndex + 1]
  if (configPath === undefined) throw new Error('--config requires an absolute path')
  await startWindowsAgent(readWindowsAgentConfig(resolve(configPath)))
}

function writeAgentLog(config: Pick<WindowsAgentConfig, 'logPath'>, eventName: string, details: string): void {
  const line = `${new Date().toISOString()} ${eventName} ${details.replace(/[\r\n]/g, ' ').slice(0, 512)}\n`
  if (config.logPath === undefined) {
    console.error('[windows-agent]', line.trim())
    return
  }
  try {
    appendFileSync(config.logPath, line, { encoding: 'utf8', mode: 0o600 })
    chmodSync(config.logPath, 0o600)
  } catch {
    // A local log failure must not expose provider output or disrupt the device connection.
  }
}

if (process.argv[1]?.toLowerCase().endsWith('windows-agent.js')) {
  void main().catch(error => {
    writeAgentLog({ logPath: join(homedir(), 'AppData', 'Local', 'dsh-remote-exec', 'windows-agent.log') },
      'startup failed', safeError(error))
    process.exitCode = 1
  })
}
