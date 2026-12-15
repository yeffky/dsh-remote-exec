/**
 * dsh-remote-exec 共享协议定义
 *
 * 云端与端侧 daemon 之间的消息契约。两端 import 同一个文件，避免协议漂移。
 *
 * 传输：WebSocket，JSON 文本帧。
 * 方向：端侧作为 client 主动连云端 server（NAT 友好）。
 */

import type { EnvironmentSummary, OperationLimits } from './capabilities.ts'

/** 协议版本；两端不一致时应拒绝握手而不是尽力兼容。 */
export const PROTOCOL_VERSION = 5

/** Optional features negotiated independently from the base protocol version. */
export const ProtocolFeatures = {
  McpToolsV1: 'mcp-tools-v1',
} as const

/** Stable JSON-RPC codes for policy failures that must be returned as Shell results. */
export const RpcErrorCodes = {
  WorkspaceDenied: -32020,
  SandboxUnavailable: -32021,
  SandboxDenied: -32022,
  PreparationFailed: -32023,
  CapabilityDenied: -32024,
  EnvironmentDenied: -32025,
} as const

/** 方法名常量，避免字符串拼写错误。 */
export const Methods = {
  ShellExec: 'shellExec',
  WorkspaceExec: 'workspaceExec',
  ShellStdin: 'shellStdin',
  Terminate: 'terminate',
  EnvironmentInvoke: 'environmentInvoke',
  CapabilityManifest: 'capabilityManifest',
  EnvironmentCancel: 'environmentCancel',
  McpToolsList: 'mcpToolsList',
  McpToolCall: 'mcpToolCall',
  McpToolCancel: 'mcpToolCancel',
} as const

export type MethodName = (typeof Methods)[keyof typeof Methods]

/** WebSocket 两端的单向推送事件。 */
export const Events = {
  Ready: 'ready',
  ReadyAccepted: 'readyAccepted',
  Spawned: 'spawned',
  Output: 'output',
  Exit: 'exit',
  Error: 'error',
  NetworkOpen: 'networkOpen',
  NetworkReady: 'networkReady',
  NetworkDenied: 'networkDenied',
  NetworkClose: 'networkClose',
  CapabilitiesUpdated: 'capabilitiesUpdated',
  EnvironmentProgress: 'environmentProgress',
  EnvironmentResult: 'environmentResult',
} as const

export type EventName = (typeof Events)[keyof typeof Events]

/** JSON data accepted by typed provider operations; binary data uses a reference. */
export type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue }

/**
 * 一次 shellExec 请求。
 *
 * `dir` 是**相对标识**（例如工单目录的最后一段），不是绝对路径：目录根由执行
 * 主机自己决定，它把 `dir` 拼到自己的 work-root 上。云端因此不需要知道执行
 * 主机的磁盘布局，这正是原文「按需读取其中的上下文」的含义。
 */
export interface ShellExecParams {
  spawnId: string
  command: string
  /** 相对于执行主机 work-root 的目录标识；空串表示 work-root 本身。 */
  dir: string
  /** Superagent Ticket 的远程工作区身份，不包含云端绝对路径。 */
  workspace?: {
    repository: string
    ticket: string
    name?: string
    number?: string
    prHead?: string
  }
  env?: Record<string, string>
  /** Capabilities approved by the cloud for this single request. */
  capabilities: readonly string[]
  /** Versioned cloud decision reference; daemon validates the shape and its local capability ceiling. */
  authorization: ExecutionAuthorizationContext
  graceMs?: number
  stdin?: string
}

/** Cloud decision metadata sent with exactly one authorized Shell request. */
export interface ExecutionAuthorizationContext {
  version: 1
  revision: number
  decision: 'grant' | 'allowed-once'
  policy: 'always' | 'delegate' | 'ask'
  reference: string
}

/** 终止请求；`graceMs` 是 SIGTERM 到 SIGKILL 的宽限。 */
export interface TerminateParams {
  spawnId: string
  graceMs?: number
}

/**
 * 端侧连上后上报的环境事实。
 *
 * `workRoot` 是执行主机存放工单目录的根，云端用它把绝对路径翻译成相对标识。
 * 这是环境探测的最小形态：云端只问「你的根在哪」，不问「你有什么工具链」。
 */
export interface ReadyParams {
  protocolVersion: number
  deviceId?: string
  /** Shell is the legacy default; other roles never expose shell methods. */
  hostRole?: 'shell' | 'typed' | 'mobile'
  /** Optional negotiated protocol features. Unknown feature names are ignored by older peers. */
  features?: readonly string[]
  platform: string
  pid: number
  workRoot?: string
  sandbox?: SandboxReport
  /** Versioned, size-bounded capability facts for routing. */
  environment: EnvironmentSummary
}

/** MCP tools/list request on the authenticated device connection. */
export interface McpToolsListParams {
  readonly refresh?: boolean
}

/** A safe projected MCP tool descriptor exposed through the device gateway. */
export interface McpToolDescriptor {
  readonly name: string
  readonly description?: string
  readonly inputSchema: Readonly<Record<string, JsonValue>>
  readonly serverId: string
  readonly originalName: string
  readonly schemaHash: string
}

/** MCP tools/list result tied to the exact live catalog version. */
export interface McpToolsListResult {
  readonly catalogVersion: string
  readonly tools: readonly McpToolDescriptor[]
}

/** MCP tools/call request. Authorization is device-bound by the peer and grant context. */
export interface McpToolCallParams {
  readonly invocationId: string
  readonly catalogVersion: string
  readonly serverId: string
  readonly toolName: string
  readonly schemaHash: string
  readonly arguments: Readonly<Record<string, JsonValue>>
  readonly authorization: ExecutionAuthorizationContext
  readonly timeoutMs: number
}

/** Cancel a single MCP tools/call request on its original device. */
export interface McpToolCancelParams {
  readonly invocationId: string
  readonly authorization: ExecutionAuthorizationContext
}

/** Structured operation request; raw shell/MCP method strings are not accepted. */
export interface EnvironmentInvokeParams {
  invocationId: string
  taskId: string
  stepId: string
  projectId?: string
  provider: string
  capability: string
  capabilityVersion: string
  operation: string
  operationVersion: string
  snapshotId: string
  idempotencyKey: string
  expiresAt: string
  limits: OperationLimits
  authorization: ExecutionAuthorizationContext
  input: { readonly [key: string]: JsonValue }
}

/** Request a single capability manifest for a worker step. */
export interface CapabilityManifestParams {
  snapshotId: string
  provider: string
  capability: string
}

/** Cancel a typed environment invocation. */
export interface EnvironmentCancelParams {
  invocationId: string
  authorization: ExecutionAuthorizationContext
}

/** Acknowledgement returned after a typed operation reaches a terminal state. */
export interface EnvironmentInvokeResult {
  readonly accepted: true
}

/** Progress emitted by a provider without exposing its raw MCP stream. */
export interface EnvironmentProgressParams {
  invocationId: string
  state: 'queued' | 'running' | 'cancelling'
  progress?: number
  message?: string
}

/** Final result of a typed provider operation. */
export interface EnvironmentResultParams {
  invocationId: string
  state: 'succeeded' | 'failed' | 'cancelled'
  output?: { readonly [key: string]: JsonValue }
  error?: { code: string; message: string }
}

/** Sandbox backend facts reported by the execution daemon. */
export interface SandboxReport {
  mode: 'bubblewrap' | 'off'
  available: boolean
  reason?: string
  capabilities: string[]
}

/** 子进程已启动。 */
export interface SpawnedParams {
  spawnId: string
  pid?: number
}

/** 一段输出。`offset` 是整流的字节偏移，云端据此实现非消费式读取。 */
export interface OutputParams {
  spawnId: string
  stream: 'stdout' | 'stderr'
  offset: number
  /** base64 编码的原始字节，避免 UTF-8 多字节字符被块边界切断。 */
  data: string
}

/** 子进程结束；`exitCode` 与 `signal` 至少一个表达结局。 */
export interface ExitParams {
  spawnId: string
  exitCode: number | null
  signal: string | null
  error?: string
}

/** Request one outbound HTTPS tunnel over the authenticated daemon connection. */
export interface NetworkOpenParams {
  tunnelId: string
  spawnId: string
  host: string
  port: number
}

/** Cloud-side result for one requested network tunnel. */
export interface NetworkReadyParams {
  tunnelId: string
  accepted: boolean
  reason?: string
}

/** Policy refusal for a network target in one authorized Shell execution. */
export interface NetworkDeniedParams {
  spawnId: string
  tunnelId: string
  target?: string
  reason: string
}

/** Close one network tunnel. */
export interface NetworkCloseParams {
  tunnelId: string
  reason?: string
}

interface RequestEnvelope<T> {
  jsonrpc: '2.0'
  id: number
  method: string
  params: T
}

interface EventEnvelope<T> {
  jsonrpc: '2.0'
  method: string
  params: T
}

interface ResultEnvelope<T> {
  jsonrpc: '2.0'
  id: number
  result: T
}

interface ErrorEnvelope {
  jsonrpc: '2.0'
  id: number
  error: { code: number; message: string }
}

/** 云端 → 端侧请求；`id` 用于匹配响应。 */
export function request<T>(id: number, method: string, params: T): RequestEnvelope<T> {
  return { jsonrpc: '2.0', id, method, params }
}

/** 端侧 → 云端成功响应。 */
export function result<T>(id: number, value?: T): ResultEnvelope<T | null> {
  return { jsonrpc: '2.0', id, result: value ?? null }
}

/** 端侧 → 云端错误响应。 */
export function failure(id: number, message: unknown, code = -32000): ErrorEnvelope {
  return { jsonrpc: '2.0', id, error: { code, message: String(message) } }
}

/** 端侧 → 云端推送事件（无 id）。 */
export function event<T>(method: string, params: T): EventEnvelope<T> {
  return { jsonrpc: '2.0', method, params }
}

/** 解析 JSON 消息，失败返回 undefined（忽略噪声帧）。 */
export function parse(raw: unknown): Record<string, unknown> | undefined {
  try {
    const text = typeof raw === 'string' ? raw : String(raw)
    const value: unknown = JSON.parse(text)
    return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}
