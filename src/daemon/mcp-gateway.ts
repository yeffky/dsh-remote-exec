/** Config-driven gateway from reviewed local MCP tools to stable typed operations. */
import { assertJsonSchema, normalizeJsonSchema } from '../shared/json-schema.ts'
import type { OperationDescriptor } from '../shared/capabilities.ts'
import type { JsonValue } from '../shared/protocol.ts'
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import type { LocalCapabilityProvider } from './capability-registry.ts'
import type { McpStdioClient } from './mcp-stdio.ts'

export interface McpGatewayOperationConfig extends OperationDescriptor {
  readonly mcpTool: string
  readonly inputSchema: NonNullable<OperationDescriptor['inputSchema']>
  readonly outputSchema: NonNullable<OperationDescriptor['outputSchema']>
  /** Fingerprint captured during local review. Missing fingerprints keep the capability unavailable. */
  readonly schemaHash?: string
  /** Optional declarative tool-argument mapping. Omitting it passes the operation input directly. */
  readonly argumentMap?: Readonly<Record<string, McpArgumentBinding>>
  /** Optional public-output projection. Omitting it returns the MCP result after safety checks. */
  readonly outputMap?: Readonly<Record<string, string>>
  readonly enabled?: boolean
}

export type McpArgumentBinding =
  | { readonly from: string }
  | { readonly constant: JsonValue }
  | { readonly assetPath: string }
  | { readonly jsonFile: string; readonly assetPathFields?: readonly string[] }
  | { readonly workspaceDirectory: string }

const MCP_OPERATION_CONFIG_KEYS = new Set([
  'id', 'version', 'input', 'output', 'idempotent', 'cancellable', 'sideEffects', 'approval', 'limits',
  'inputSchema', 'outputSchema', 'mcpTool', 'schemaHash', 'argumentMap', 'outputMap', 'enabled',
])
const SENSITIVE_FIELD_NAME = /token|secret|password|credential|private[_-]?key|api[_-]?key|authorization/i
const HOST_FILE_PATH = /(?:^|[\s"'([{=])(?:[A-Za-z]:[\\/]|\\\\[^\\/\s]+[\\/]|\/(?!\/))[^\s"'<>]*/i

export interface McpGatewayCapabilityConfig {
  readonly id: string
  readonly version: string
  readonly operations: readonly McpGatewayOperationConfig[]
  readonly enabled?: boolean
}

export interface McpGatewayProviderConfig {
  readonly id: string
  readonly requiresInteractiveDesktop: boolean
  readonly capabilities: readonly McpGatewayCapabilityConfig[]
  readonly sandbox?: { readonly assetRoot?: string; readonly workspaceRoot?: string }
}

/** Validate configuration fields that must remain local and fail closed when a mapping is incomplete. */
export function validateMcpGatewayOperationConfig(value: unknown, label = 'MCP operation'): McpGatewayOperationConfig {
  if (!isRecord(value) || Object.keys(value).some(key => !MCP_OPERATION_CONFIG_KEYS.has(key))
    || typeof value.mcpTool !== 'string' || value.mcpTool.length === 0 || value.mcpTool.length > 256) {
    throw new TypeError(`${label} requires a valid MCP tool name`)
  }
  if (value.schemaHash !== undefined && (typeof value.schemaHash !== 'string' || !/^sha256-[a-f0-9]{64}$/.test(value.schemaHash))) {
    throw new TypeError(`${label} has an invalid MCP schema fingerprint`)
  }
  const inputSchema = normalizeJsonSchema(value.inputSchema, `${label} input schema`)
  const outputSchema = normalizeJsonSchema(value.outputSchema, `${label} output schema`)
  for (const [name, schema] of [['input', inputSchema], ['output', outputSchema]] as const) {
    if (schema.type !== 'object' || schema.additionalProperties !== false) {
      throw new TypeError(`${label} ${name} schema must be a closed object schema`)
    }
    assertClosedJsonSchema(schema, `${label} ${name} schema`)
    assertSafePublicSchema(schema, `${label} ${name} schema`)
  }
  if (value.argumentMap !== undefined) validateArgumentMap(value.argumentMap, `${label} argument map`)
  if (value.outputMap !== undefined) validateOutputMap(value.outputMap, `${label} output map`)
  return { ...value, inputSchema, outputSchema } as McpGatewayOperationConfig
}

/** Register only configured MCP tools and validate both sides of every typed operation. */
export function createMcpGatewayProvider(config: McpGatewayProviderConfig, client: McpStdioClient,
  probeDesktop: () => Promise<boolean>, authorizeLocally: (capability: string, operation: string) => Promise<boolean>): LocalCapabilityProvider {
  const capabilities = config.capabilities.map(capability => {
    const bindings = new Map(capability.operations.filter(operation => operation.enabled !== false)
      .map(operation => [operation.id, operation]))
    const operations: OperationDescriptor[] = [...bindings.values()].map(({ mcpTool: _mcpTool, schemaHash: _schemaHash,
      enabled: _enabled, argumentMap: _argumentMap, outputMap: _outputMap, ...descriptor }) => descriptor)
    return {
      id: capability.id,
      version: capability.version,
      inputKinds: [...new Set(operations.map(operation => operation.input))],
      outputKinds: [...new Set(operations.map(operation => operation.output))],
      operations,
      probe: async () => {
        if (config.requiresInteractiveDesktop && !await probeDesktop()) {
          return { status: 'blocked' as const, reason: 'desktop-session-unavailable' }
        }
        const tools = await client.tools()
        for (const operation of bindings.values()) {
          if (!tools.has(operation.mcpTool)) return { status: 'unavailable' as const, reason: 'configured-mcp-tool-unavailable' }
          if (operation.input !== 'json' || operation.output !== 'json' || operation.schemaHash === undefined) {
            return { status: 'unavailable' as const, reason: 'mcp-operation-schema-review-required' }
          }
          let toolSchema: unknown
          try {
            validateMcpGatewayOperationConfig(operation, `MCP operation ${operation.id}`)
            const requirements = requiredSandboxRoots(operation.argumentMap)
            if ((requirements.assetRoot && config.sandbox?.assetRoot === undefined)
              || (requirements.workspaceRoot && config.sandbox?.workspaceRoot === undefined)) {
              return { status: 'unavailable' as const, reason: 'mcp-operation-sandbox-root-required' }
            }
            toolSchema = await client.toolInputSchema(operation.mcpTool)
            if (toolSchema === undefined) return { status: 'unavailable' as const, reason: 'configured-mcp-tool-schema-unavailable' }
            if (normalizeJsonSchema(toolSchema, 'MCP tool input schema').type !== 'object') {
              return { status: 'blocked' as const, reason: 'mcp-tool-input-schema-not-object' }
            }
          } catch {
            return { status: 'blocked' as const, reason: 'mcp-operation-schema-invalid' }
          }
          if (await client.toolInputSchemaHash(operation.mcpTool) !== operation.schemaHash) {
            return { status: 'blocked' as const, reason: 'configured-mcp-tool-schema-changed' }
          }
        }
        return { status: 'ready' as const }
      },
      handlers: Object.fromEntries([...bindings].map(([id, operation]) => [id,
        async (input: Readonly<Record<string, JsonValue>>, signal: AbortSignal) => {
          const reviewed = validateMcpGatewayOperationConfig(operation, `MCP operation ${operation.id}`)
          assertJsonSchema(reviewed.inputSchema, input, 'operation input')
          // Refresh the tool list and its schema on every call so drift fails before tools/call.
          const tools = await client.tools()
          if (!tools.has(operation.mcpTool)) throw new Error('configured MCP tool is unavailable')
          if (await client.toolInputSchemaHash(operation.mcpTool) !== operation.schemaHash) {
            throw new Error('configured MCP tool schema changed after capability advertisement')
          }
          const toolSchema = await client.toolInputSchema(operation.mcpTool)
          if (toolSchema === undefined) throw new Error('configured MCP tool has no input schema')
          const validatedToolSchema = normalizeJsonSchema(toolSchema, 'MCP tool input schema')
          if (validatedToolSchema.type !== 'object') throw new Error('configured MCP tool input schema is not an object')
          const temporaryDirectories: string[] = []
          const outputDirectories: string[] = []
          let succeeded = false
          try {
            const args = buildArguments(input, operation, config.sandbox, temporaryDirectories, outputDirectories)
            assertJsonSchema(validatedToolSchema, args, 'MCP tool arguments')
            const rawOutput = await client.callTool(operation.mcpTool, args, signal, operation.limits.timeoutMs)
            assertSafeOutput(rawOutput as JsonValue)
            const output = projectOutput(rawOutput, operation.outputMap)
            assertSafeOutput(output)
            assertJsonSchema(reviewed.outputSchema, output, 'MCP tool output')
            succeeded = true
            return output
          } finally {
            for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true })
            if (!succeeded) for (const directory of outputDirectories) rmSync(directory, { recursive: true, force: true })
          }
        }])),
      authorizeLocally: async (operation: OperationDescriptor) => await authorizeLocally(capability.id, operation.id),
    }
  })
  return { id: config.id, capabilities }
}

function buildArguments(input: Readonly<Record<string, JsonValue>>, operation: McpGatewayOperationConfig,
  sandbox: McpGatewayProviderConfig['sandbox'], temporaryDirectories: string[], outputDirectories: string[]): Readonly<Record<string, JsonValue>> {
  if (operation.argumentMap === undefined) return input
  const args: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>
  for (const [name, binding] of Object.entries(operation.argumentMap)) {
    if ('from' in binding) args[name] = cloneJson(readPointer(input, binding.from))
    else if ('constant' in binding) args[name] = cloneJson(binding.constant)
    else if ('assetPath' in binding) args[name] = resolveAssetPath(requireRoot(sandbox?.assetRoot, 'assetRoot'), readPointerString(input, binding.assetPath))
    else if ('jsonFile' in binding) {
      const workspaceRoot = requireRoot(sandbox?.workspaceRoot, 'workspaceRoot')
      const content = cloneJson(readPointer(input, binding.jsonFile))
      if (binding.assetPathFields !== undefined) resolveAssetPathFields(content, binding.assetPathFields, requireRoot(sandbox?.assetRoot, 'assetRoot'))
      const directory = mkdtempSync(join(workspaceRoot, '.dsh-mcp-input-'))
      temporaryDirectories.push(directory)
      const path = join(directory, 'input.json')
      writeFileSync(path, `${JSON.stringify(content)}\n`, { encoding: 'utf8', flag: 'wx' })
      args[name] = path
    } else if ('workspaceDirectory' in binding) {
      const workspaceRoot = requireRoot(sandbox?.workspaceRoot, 'workspaceRoot')
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(binding.workspaceDirectory)) throw new TypeError('invalid workspace directory label')
      const directory = mkdtempSync(join(workspaceRoot, `${binding.workspaceDirectory}-`))
      outputDirectories.push(directory)
      args[name] = directory
    } else throw new TypeError('invalid MCP argument binding')
  }
  return args
}

function projectOutput(output: Readonly<Record<string, JsonValue>>, outputMap?: Readonly<Record<string, string>>): Readonly<Record<string, JsonValue>> {
  if (outputMap === undefined) return output
  const projected: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>
  for (const [key, pointer] of Object.entries(outputMap)) projected[key] = cloneJson(readPointer(output, pointer))
  return projected
}

function resolveAssetPathFields(value: JsonValue, fields: readonly string[], assetRootValue: string): void {
  const assetRoot = realpathSync(assetRootValue)
  for (const pointer of fields) {
    const parts = parsePointer(pointer)
    if (parts.length === 0 || !pointer.includes('*')) throw new TypeError('assetPathFields must be nonempty wildcard JSON Pointers')
    let matches = 0
    const visit = (node: JsonValue, index: number): JsonValue => {
      if (index === parts.length) {
        if (typeof node !== 'string') throw new TypeError('asset path field must contain a relative file path')
        matches += 1
        return resolveAssetPath(assetRoot, node)
      }
      const part = parts[index]!
      if (part === '*') {
        if (!Array.isArray(node)) throw new TypeError('asset path wildcard must address an array')
        node.forEach((child, childIndex) => { node[childIndex] = visit(child, index + 1) })
        return node
      }
      if (Array.isArray(node)) {
        if (!/^(0|[1-9][0-9]*)$/.test(part) || Number(part) >= node.length) throw new TypeError('JSON Pointer array index is unavailable')
        const childIndex = Number(part)
        node[childIndex] = visit(node[childIndex]!, index + 1)
        return node
      }
      if (node !== null && typeof node === 'object' && Object.hasOwn(node, part)) {
        (node as Record<string, JsonValue>)[part] = visit((node as Record<string, JsonValue>)[part]!, index + 1)
        return node
      }
      throw new TypeError('JSON Pointer field is unavailable')
    }
    visit(value, 0)
    if (matches === 0) throw new TypeError('configured asset path field was not present in the input')
  }
}

function resolveAssetPath(rootValue: string, value: string): string {
  if (value.length === 0 || value.length > 1_024 || value.includes('\\') || value.includes(':') || value.startsWith('/')
    || value.split('/').some(part => part === '' || part === '.' || part === '..')) {
    throw new TypeError('media paths must be authorized relative paths')
  }
  const root = realpathSync(rootValue)
  const resolved = realpathSync(join(root, ...value.split('/')))
  const location = relative(root, resolved)
  if (location === '' || location === '..' || location.startsWith(`..${sep}`) || isAbsolute(location) || !statSync(resolved).isFile()) {
    throw new TypeError('media path is unavailable or outside the authorized root')
  }
  return resolved
}

function requireRoot(value: string | undefined, name: string): string {
  if (value === undefined) throw new Error(`MCP operation requires a configured ${name}`)
  return value
}

function readPointer(root: unknown, pointer: string): unknown {
  const parts = parsePointer(pointer)
  let current = root
  for (const part of parts) current = getChild(current, part)
  return current
}

function readPointerString(root: unknown, pointer: string): string {
  const value = readPointer(root, pointer)
  if (typeof value !== 'string') throw new TypeError('mapped MCP argument must be a string')
  return value
}

function parsePointer(pointer: string): string[] {
  if (pointer === '') return []
  if (typeof pointer !== 'string' || !pointer.startsWith('/') || pointer.length > 1_024) throw new TypeError('invalid JSON Pointer mapping')
  return pointer.slice(1).split('/').map(part => {
    if (/~(?![01])/.test(part)) throw new TypeError('invalid JSON Pointer escape')
    return part.replace(/~1/g, '/').replace(/~0/g, '~')
  })
}

function parseStaticPointer(pointer: string): string[] {
  if (pointer.includes('*')) throw new TypeError('wildcards are supported only for assetPathFields')
  return parsePointer(pointer)
}

function getChild(value: unknown, key: string): unknown {
  if (Array.isArray(value)) {
    if (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= value.length) throw new TypeError('JSON Pointer array index is unavailable')
    return value[Number(key)]
  }
  if (value !== null && typeof value === 'object' && Object.hasOwn(value, key)) return (value as Record<string, unknown>)[key]
  throw new TypeError('JSON Pointer field is unavailable')
}

function cloneJson(value: unknown): JsonValue {
  const encoded = JSON.stringify(value)
  if (encoded === undefined) throw new TypeError('MCP argument mapping did not resolve to JSON')
  return JSON.parse(encoded) as JsonValue
}

function validateArgumentMap(value: unknown, label: string): void {
  if (!isRecord(value) || Object.keys(value).length > 64) throw new TypeError(`${label} must be an object`)
  for (const [name, candidate] of Object.entries(value)) {
    if (!/^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/.test(name) || !isRecord(candidate)) throw new TypeError(`${label} contains an invalid argument`)
    const binding = candidate
    const keys = Object.keys(binding)
    if (typeof binding.from === 'string' && keys.length === 1) parseStaticPointer(binding.from)
    else if (Object.hasOwn(binding, 'constant') && keys.length === 1) cloneJson(binding.constant)
    else if (typeof binding.assetPath === 'string' && keys.length === 1) parseStaticPointer(binding.assetPath)
    else if (typeof binding.jsonFile === 'string' && (keys.length === 1 || keys.length === 2
      && keys.includes('assetPathFields') && keys.every(key => key === 'jsonFile' || key === 'assetPathFields'))
      && (binding.assetPathFields === undefined || Array.isArray(binding.assetPathFields) && binding.assetPathFields.length > 0
        && binding.assetPathFields.length <= 64 && new Set(binding.assetPathFields).size === binding.assetPathFields.length
        && binding.assetPathFields.every(pointer => typeof pointer === 'string' && pointer.includes('*')))) {
      parseStaticPointer(binding.jsonFile)
      if (Array.isArray(binding.assetPathFields)) for (const pointer of binding.assetPathFields) parsePointer(pointer)
    } else if (typeof binding.workspaceDirectory === 'string' && keys.length === 1
      && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(binding.workspaceDirectory)) {
      // The directory label is used only as a local mkdtemp prefix.
    } else throw new TypeError(`${label} contains an unsupported binding`)
  }
}

function validateOutputMap(value: unknown, label: string): void {
  if (!isRecord(value) || Object.keys(value).length > 64) throw new TypeError(`${label} must be an object`)
  for (const [name, pointer] of Object.entries(value)) {
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(name) || SENSITIVE_FIELD_NAME.test(name)
      || typeof pointer !== 'string') throw new TypeError(`${label} contains an invalid projection`)
    parseStaticPointer(pointer)
  }
}

function assertClosedJsonSchema(schema: Readonly<Record<string, unknown>>, label: string): void {
  if (schema.type === 'object' || schema.properties !== undefined || schema.additionalProperties !== undefined) {
    if (schema.type !== 'object' || schema.additionalProperties !== false) {
      throw new TypeError(`${label} contains an open or untyped object schema`)
    }
  }
  if (isRecord(schema.properties)) for (const [name, property] of Object.entries(schema.properties)) {
    if (!isRecord(property)) throw new TypeError(`${label}.${name} is not a schema object`)
    assertClosedJsonSchema(property, `${label}.${name}`)
  }
  if (isRecord(schema.items)) assertClosedJsonSchema(schema.items, `${label} items`)
}

function assertSafePublicSchema(schema: Readonly<Record<string, unknown>>, label: string): void {
  if (isRecord(schema.properties)) for (const [name, property] of Object.entries(schema.properties)) {
    if (SENSITIVE_FIELD_NAME.test(name)) throw new TypeError(`${label} contains a sensitive field name`)
    if (isRecord(property)) assertSafePublicSchema(property, `${label}.${name}`)
  }
  if (isRecord(schema.items)) assertSafePublicSchema(schema.items, `${label} items`)
  if (Object.hasOwn(schema, 'const')) assertSafeSchemaValue(schema.const, label)
  if (Array.isArray(schema.enum)) for (const value of schema.enum) assertSafeSchemaValue(value, label)
}

function assertSafeSchemaValue(value: unknown, label: string): void {
  if (typeof value === 'string' && (HOST_FILE_PATH.test(value) || /file:\/\//i.test(value))) {
    throw new TypeError(`${label} contains a host file path`)
  }
  if (Array.isArray(value)) {
    value.forEach(item => assertSafeSchemaValue(item, label))
    return
  }
  if (isRecord(value)) for (const [key, item] of Object.entries(value)) {
    if (SENSITIVE_FIELD_NAME.test(key)) throw new TypeError(`${label} contains a sensitive schema value`)
    assertSafeSchemaValue(item, label)
  }
}

function requiredSandboxRoots(argumentMap: McpGatewayOperationConfig['argumentMap']): { assetRoot: boolean; workspaceRoot: boolean } {
  const bindings = Object.values(argumentMap ?? {})
  return {
    assetRoot: bindings.some(binding => 'assetPath' in binding || 'assetPathFields' in binding),
    workspaceRoot: bindings.some(binding => 'jsonFile' in binding || 'workspaceDirectory' in binding),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function assertSafeOutput(value: JsonValue, depth = 0): void {
  if (depth > 16) throw new RangeError('MCP output exceeds the supported nesting depth')
  if (Array.isArray(value)) {
    value.forEach(item => assertSafeOutput(item, depth + 1))
    return
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (SENSITIVE_FIELD_NAME.test(key)) throw new Error('MCP output contains a sensitive field')
      assertSafeOutput(item, depth + 1)
    }
    return
  }
  if (typeof value === 'string' && (HOST_FILE_PATH.test(value)
    || /file:\/\//i.test(value))) {
    throw new Error('MCP output contains a host file path')
  }
}
