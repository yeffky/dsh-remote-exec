/** Aggregate locally configured MCP tool servers behind one device-scoped catalog. */
import { createHash } from 'node:crypto'
import { assertJsonSchema, publicJsonSchema } from '../shared/json-schema.ts'
import type { JsonValue, McpToolDescriptor, McpToolsListResult } from '../shared/protocol.ts'
import type { InspectedMcpTool } from './mcp-stdio.ts'

const MAX_CATALOG_TOOLS = 512
const MAX_CATALOG_BYTES = 1_048_576
const MAX_TOOL_OUTPUT_BYTES = 1_048_576
const MAX_REMOTE_TIMEOUT_MS = 600_000

export interface McpServerToolsClient {
  inspectTools(signal?: AbortSignal): Promise<readonly InspectedMcpTool[]>
  callTool(toolName: string, input: Readonly<Record<string, JsonValue>>, signal: AbortSignal,
    timeoutMs?: number): Promise<Readonly<Record<string, JsonValue>>>
}

export interface McpAggregatorServer {
  readonly id: string
  readonly enabled: boolean
  readonly allowedTools: readonly string[]
  readonly client: McpServerToolsClient
}

interface CatalogEntry {
  readonly descriptor: McpToolDescriptor
  readonly client: McpServerToolsClient
}

/** Aggregate tool discovery and calls. Tool access is the intersection of local allowlists and cloud grants. */
export class McpDeviceAggregator {
  private readonly servers: readonly McpAggregatorServer[]
  private catalog: McpToolsListResult | undefined
  private readonly entries = new Map<string, CatalogEntry>()
  private readonly active = new Map<string, AbortController>()

  constructor(servers: readonly McpAggregatorServer[]) {
    if (servers.length > 64) throw new RangeError('too many local MCP servers')
    const ids = servers.map(server => server.id)
    if (new Set(ids).size !== ids.length || servers.some(server => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(server.id))) {
      throw new TypeError('local MCP server IDs must be unique stable identifiers')
    }
    this.servers = [...servers]
  }

  /** Discover a fresh, bounded catalog. One failed server does not hide other healthy servers. */
  async listTools(signal?: AbortSignal): Promise<McpToolsListResult> {
    const discovered = await Promise.all(this.servers.filter(server => server.enabled).map(async server => {
      try {
        signal?.throwIfAborted()
        const allowed = new Set(server.allowedTools)
        if (allowed.size === 0) return []
        const tools = await server.client.inspectTools(signal)
        return tools.flatMap(tool => {
          if (!allowed.has(tool.name) || tool.inputSchemaHash === undefined || !/^sha256-[a-f0-9]{64}$/.test(tool.inputSchemaHash)
            || tool.inputSchema === undefined
            || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(tool.name)) return []
          const inputSchema = publicJsonSchema(tool.inputSchema)
          if (inputSchema === undefined || !isJsonObject(inputSchema)) return []
          const descriptor: McpToolDescriptor = {
            name: `${server.id}__${tool.name}`,
            serverId: server.id,
            originalName: tool.name,
            schemaHash: tool.inputSchemaHash,
            inputSchema: inputSchema as Readonly<Record<string, JsonValue>>,
            ...(tool.description === undefined ? {} : { description: sanitizeDescription(tool.description) }),
          }
          return [{ descriptor, client: server.client } satisfies CatalogEntry]
        })
      } catch {
        return []
      }
    }))
    const entries = discovered.flat().sort((left, right) => left.descriptor.name.localeCompare(right.descriptor.name))
    if (entries.length > MAX_CATALOG_TOOLS) throw new RangeError('MCP tool catalog exceeds the tool count limit')
    const publicTools = entries.map(entry => entry.descriptor)
    const canonical = canonicalJson(publicTools)
    if (Buffer.byteLength(canonical, 'utf8') > MAX_CATALOG_BYTES) throw new RangeError('MCP tool catalog exceeds the byte limit')
    const catalogVersion = `sha256-${createHash('sha256').update(canonical).digest('hex')}`
    this.entries.clear()
    for (const entry of entries) this.entries.set(entry.descriptor.name, entry)
    this.catalog = { catalogVersion, tools: publicTools }
    return structuredClone(this.catalog)
  }

  /** Recheck the live server schema before forwarding each call. */
  async callTool(input: {
    readonly invocationId?: string
    readonly catalogVersion: string
    readonly serverId: string
    readonly toolName: string
    readonly schemaHash: string
    readonly arguments: Readonly<Record<string, JsonValue>>
    readonly timeoutMs: number
  }, parentSignal?: AbortSignal): Promise<Readonly<Record<string, JsonValue>>> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.invocationId ?? '')) throw new TypeError('invalid MCP invocation ID')
    if (this.active.has(input.invocationId!)) throw new Error('MCP invocation ID is already active')
    if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > MAX_REMOTE_TIMEOUT_MS) {
      throw new RangeError('MCP invocation timeout is outside the allowed range')
    }
    const server = this.servers.find(candidate => candidate.id === input.serverId && candidate.enabled
      && candidate.allowedTools.includes(this.originalToolName(input.toolName)))
    if (server === undefined) throw new Error('MCP server or tool is not enabled by local policy')
    const controller = new AbortController()
    const abortFromParent = (): void => controller.abort(parentSignal?.reason ?? new Error('MCP invocation cancelled'))
    if (parentSignal?.aborted) abortFromParent()
    else parentSignal?.addEventListener('abort', abortFromParent, { once: true })
    const timer = setTimeout(() => controller.abort(new Error('MCP invocation timed out')), input.timeoutMs)
    this.active.set(input.invocationId!, controller)
    try {
      controller.signal.throwIfAborted()
      const current = await this.listTools(controller.signal)
      controller.signal.throwIfAborted()
      if (current.catalogVersion !== input.catalogVersion) throw new Error('MCP tool catalog changed; refresh tools/list')
      const entry = this.entries.get(input.toolName)
      if (entry === undefined || entry.descriptor.serverId !== input.serverId
        || entry.descriptor.schemaHash !== input.schemaHash) throw new Error('MCP tool is unavailable or its schema changed')
      assertJsonSchema(entry.descriptor.inputSchema, input.arguments, 'MCP tool arguments')
      const result = await entry.client.callTool(entry.descriptor.originalName, input.arguments, controller.signal, input.timeoutMs)
      if (Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_TOOL_OUTPUT_BYTES) throw new RangeError('MCP tool output exceeds the size limit')
      if (controller.signal.aborted) throw controller.signal.reason
      return result
    } finally {
      clearTimeout(timer)
      parentSignal?.removeEventListener('abort', abortFromParent)
      this.active.delete(input.invocationId!)
    }
  }

  cancel(invocationId: string): boolean {
    const controller = this.active.get(invocationId)
    if (controller === undefined || controller.signal.aborted) return false
    controller.abort(new Error('MCP tool call cancelled'))
    return true
  }

  cancelAll(): void {
    for (const controller of this.active.values()) controller.abort(new Error('MCP gateway stopped'))
  }

  private originalToolName(exposedName: string): string {
    return this.entries.get(exposedName)?.descriptor.originalName ?? ''
  }
}

function sanitizeDescription(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/(?:[A-Za-z]:[\\/]|\\\\[^\\/\s]+[\\/]|\/(?!\/))(?:[^\s<>"']+[\\/]?)+/g, '[本机路径]')
    .replace(/\b(?:token|secret|password|credential|api[_-]?key)\s*[:=]\s*[^\s,;]+/ig, '[敏感字段已隐藏]')
    .trim().slice(0, 1_000)
}

function isJsonObject(value: unknown): value is Record<string, JsonValue> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}
