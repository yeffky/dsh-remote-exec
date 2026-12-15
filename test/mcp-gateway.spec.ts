import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { canonicalJson } from '../src/shared/capabilities.ts'
import { createMcpGatewayProvider, validateMcpGatewayOperationConfig } from '../src/daemon/mcp-gateway.ts'
import type { McpGatewayOperationConfig } from '../src/daemon/mcp-gateway.ts'
import type { McpStdioClient } from '../src/daemon/mcp-stdio.ts'

const inputSchema = {
  type: 'object',
  properties: { name: { type: 'string', minLength: 1, maxLength: 32 } },
  required: ['name'],
  additionalProperties: false,
}
const outputSchema = {
  type: 'object',
  properties: { accepted: { type: 'boolean' } },
  required: ['accepted'],
  additionalProperties: false,
}
const schemaHash = `sha256-${createHash('sha256').update(canonicalJson(inputSchema)).digest('hex')}`
const limits = { timeoutMs: 5_000, maxInputBytes: 8_192, maxOutputBytes: 8_192 }

function makeOperation(overrides: Partial<McpGatewayOperationConfig> = {}) {
  return {
    id: 'inspect', version: '1', input: 'json', output: 'json', idempotent: true, cancellable: false,
    sideEffects: [], approval: 'none', limits,
    inputSchema, outputSchema,
    mcpTool: 'read_project', schemaHash,
    ...overrides,
  } as const
}

function makeProvider(options: {
  operation?: ReturnType<typeof makeOperation>
  actualSchema?: unknown
  currentSchemaHash?: string | undefined
  output?: Readonly<Record<string, unknown>>
  sandbox?: { assetRoot?: string; workspaceRoot?: string }
  onCall?: (args: Readonly<Record<string, unknown>>) => void
  availableTools?: ReadonlySet<string>
} = {}) {
  let calls = 0
  const actualSchema = options.actualSchema ?? inputSchema
  const actualHash = `sha256-${createHash('sha256').update(canonicalJson(actualSchema)).digest('hex')}`
  let lastArguments: Readonly<Record<string, unknown>> | undefined
  const client = {
    tools: async () => options.availableTools ?? new Set(['read_project']),
    toolInputSchemaHash: async () => options.currentSchemaHash === undefined ? actualHash : options.currentSchemaHash,
    toolInputSchema: async () => actualSchema,
    callTool: async (_toolName: string, args: Readonly<Record<string, unknown>>) => {
      calls += 1
      lastArguments = args
      options.onCall?.(args)
      return options.output ?? { accepted: true }
    },
  } as unknown as McpStdioClient
  const config = {
    id: 'provider.test', requiresInteractiveDesktop: false,
    ...(options.sandbox === undefined ? {} : { sandbox: options.sandbox }),
    capabilities: [{ id: 'test.capability', version: '1', operations: [options.operation ?? makeOperation()] }],
  }
  const provider = createMcpGatewayProvider(config, client, async () => true, async () => true)
  const capability = provider.capabilities[0]
  if (capability === undefined) throw new Error('gateway capability missing')
  const handler = capability.handlers?.inspect
  if (handler === undefined) throw new Error('gateway handler missing')
  return { capability, handler, get calls() { return calls }, get lastArguments() { return lastArguments } }
}

describe('generic MCP gateway', () => {
  it('registers only configured tools and validates their JSON input and output', async () => {
    const provider = makeProvider()
    await expect(provider.capability.probe()).resolves.toEqual({ status: 'ready' })
    await expect(provider.handler({ name: 'Timeline' }, new AbortController().signal, () => {})).resolves.toEqual({ accepted: true })
    expect(provider.calls).toBe(1)
  })

  it('does not publish MCP tools that have no local operation mapping', () => {
    const provider = makeProvider({ availableTools: new Set(['read_project', 'delete_everything']) })
    expect(provider.capability.operations?.map(operation => operation.id)).toEqual(['inspect'])
    expect(provider.capability.handlers).not.toHaveProperty('delete_everything')
  })

  it('rejects additional operation input fields before calling the MCP tool', async () => {
    const provider = makeProvider()
    await expect(provider.handler({ name: 'Timeline', path: 'C:\\private' }, new AbortController().signal, () => {}))
      .rejects.toThrow(/unsupported property/)
    expect(provider.calls).toBe(0)
  })

  it('fails closed when the pinned MCP schema drifts after advertisement', async () => {
    const provider = makeProvider({ currentSchemaHash: 'sha256-' + '0'.repeat(64) })
    await expect(provider.handler({ name: 'Timeline' }, new AbortController().signal, () => {}))
      .rejects.toThrow(/schema changed/)
    expect(provider.calls).toBe(0)
  })

  it('keeps a missing mapped MCP tool unavailable and rejects it before dispatch', async () => {
    const provider = makeProvider({ availableTools: new Set() })
    await expect(provider.capability.probe()).resolves.toMatchObject({ status: 'unavailable', reason: 'configured-mcp-tool-unavailable' })
    await expect(provider.handler({ name: 'Timeline' }, new AbortController().signal, () => {}))
      .rejects.toThrow(/configured MCP tool is unavailable/)
    expect(provider.calls).toBe(0)
  })

  it('validates MCP output against the locally reviewed output schema', async () => {
    const provider = makeProvider({ output: { accepted: 'yes' } })
    await expect(provider.handler({ name: 'Timeline' }, new AbortController().signal, () => {}))
      .rejects.toThrow(/declared type/)
    expect(provider.calls).toBe(1)
  })

  it('maps a stable operation input to the pinned MCP tool arguments', async () => {
    const operationInput = {
      type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'], additionalProperties: false,
    }
    const toolInput = {
      type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false,
    }
    const mappedHash = `sha256-${createHash('sha256').update(canonicalJson(toolInput)).digest('hex')}`
    const provider = makeProvider({ actualSchema: toolInput, operation: makeOperation({
      inputSchema: operationInput, argumentMap: { query: { from: '/prompt' } }, schemaHash: mappedHash,
    }) })
    expect(provider.capability.operations?.[0]).not.toHaveProperty('mcpTool')
    expect(provider.capability.operations?.[0]).not.toHaveProperty('schemaHash')
    expect(provider.capability.operations?.[0]).not.toHaveProperty('argumentMap')
    await expect(provider.handler({ prompt: 'summarize' }, new AbortController().signal, () => {})).resolves.toEqual({ accepted: true })
    expect(provider.lastArguments).toEqual({ query: 'summarize' })
  })

  it('projects MCP output to the reviewed stable output schema', async () => {
    const provider = makeProvider({
      output: { result: true, trace: 'local-only' },
      operation: makeOperation({ outputMap: { accepted: '/result' } }),
    })
    await expect(provider.handler({ name: 'Timeline' }, new AbortController().signal, () => {})).resolves.toEqual({ accepted: true })
  })

  it('fails closed before tools/call when a configured pointer has no source value', async () => {
    const provider = makeProvider({ operation: makeOperation({ argumentMap: { name: { from: '/missing' } } }) })
    await expect(provider.handler({ name: 'Timeline' }, new AbortController().signal, () => {}))
      .rejects.toThrow(/JSON Pointer field is unavailable/)
    expect(provider.calls).toBe(0)
  })

  it('rejects sensitive provider output even when an output projection would omit it', async () => {
    const provider = makeProvider({
      output: { accepted: true, apiKey: 'private-value' },
      operation: makeOperation({ outputMap: { accepted: '/accepted' } }),
    })
    await expect(provider.handler({ name: 'Timeline' }, new AbortController().signal, () => {}))
      .rejects.toThrow(/sensitive field/)
  })

  it('rejects local file paths before projecting MCP output', async () => {
    const provider = makeProvider({
      output: { accepted: true, path: 'C:\\Users\\zjk\\private.mp4' },
      operation: makeOperation({ outputMap: { accepted: '/accepted' } }),
    })
    await expect(provider.handler({ name: 'Timeline' }, new AbortController().signal, () => {}))
      .rejects.toThrow(/host file path/)
  })

  it('keeps a mapped operation unavailable when its required local roots are missing', async () => {
    const provider = makeProvider({ operation: makeOperation({ argumentMap: { work: { workspaceDirectory: 'job' } } }) })
    await expect(provider.capability.probe()).resolves.toMatchObject({ status: 'unavailable', reason: 'mcp-operation-sandbox-root-required' })
  })

  it('rejects media paths that traverse outside the configured asset root', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-mcp-assets-'))
    const toolInput = {
      type: 'object', properties: { file: { type: 'string' } }, required: ['file'], additionalProperties: false,
    }
    const mappedHash = `sha256-${createHash('sha256').update(canonicalJson(toolInput)).digest('hex')}`
    const provider = makeProvider({
      actualSchema: toolInput,
      sandbox: { assetRoot: root },
      operation: makeOperation({ argumentMap: { file: { assetPath: '/name' } }, schemaHash: mappedHash }),
    })
    try {
      await expect(provider.handler({ name: '../private.mp4' }, new AbortController().signal, () => {}))
        .rejects.toThrow(/authorized relative paths/)
      expect(provider.calls).toBe(0)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('stages JSON inputs and resolves wildcard asset paths inside the configured media root', async () => {
    const base = mkdtempSync(join(tmpdir(), 'dsh-mcp-gateway-'))
    const assetRoot = join(base, 'assets')
    const workspaceRoot = join(base, 'workspace')
    mkdirSync(assetRoot)
    mkdirSync(workspaceRoot)
    writeFileSync(join(assetRoot, 'clip.mp4'), 'clip')
    const toolInput = {
      type: 'object', properties: { plan_file: { type: 'string' } }, required: ['plan_file'], additionalProperties: false,
    }
    const mappedHash = `sha256-${createHash('sha256').update(canonicalJson(toolInput)).digest('hex')}`
    let stagedPlanPath = ''
    let stagedPlanContent = ''
    const provider = makeProvider({
      actualSchema: toolInput,
      sandbox: { assetRoot, workspaceRoot },
      onCall: args => {
        stagedPlanPath = String(args.plan_file)
        stagedPlanContent = readFileSync(stagedPlanPath, 'utf8')
      },
      operation: makeOperation({
        inputSchema: {
          type: 'object', properties: { plan: { type: 'object', properties: {
            assets: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false } },
          }, required: ['assets'], additionalProperties: false } }, required: ['plan'], additionalProperties: false,
        },
        argumentMap: { plan_file: { jsonFile: '/plan', assetPathFields: ['/assets/*/path'] } },
        schemaHash: mappedHash,
      }),
    })
    try {
      await expect(provider.handler({ plan: { assets: [{ path: 'clip.mp4' }] } }, new AbortController().signal, () => {}))
        .resolves.toEqual({ accepted: true })
      expect(JSON.parse(stagedPlanContent)).toEqual({ assets: [{ path: join(assetRoot, 'clip.mp4') }] })
      expect(existsSync(stagedPlanPath)).toBe(false)
    } finally { rmSync(base, { recursive: true, force: true }) }
  })

  it('keeps an operation unavailable until both schemas and a fingerprint are reviewed', async () => {
    const provider = makeProvider({ operation: makeOperation({ inputSchema: undefined, outputSchema: undefined, schemaHash: undefined }) })
    await expect(provider.capability.probe()).resolves.toMatchObject({ status: 'unavailable', reason: 'mcp-operation-schema-review-required' })
  })

  it('rejects wildcard pointers outside assetPathFields and extra mapping keys', () => {
    expect(() => validateMcpGatewayOperationConfig({ ...makeOperation(), argumentMap: { name: { from: '/items/*' } } }))
      .toThrow(/wildcards are supported only/)
    expect(() => validateMcpGatewayOperationConfig({ ...makeOperation(), argumentMap: { name: { from: '/name', extra: true } } }))
      .toThrow(/unsupported binding/)
    expect(() => validateMcpGatewayOperationConfig({ ...makeOperation(), inputSchema: {
      type: 'object', properties: { settings: { type: 'object', properties: { mode: { type: 'string' } } } },
      required: ['settings'], additionalProperties: false,
    } })).toThrow(/open or untyped object schema/)
  })

  it.each(['apiKey', 'private_key', 'accessToken'])('rejects sensitive operation schema field %s', field => {
    const reviewedSchema = {
      type: 'object',
      properties: { metadata: { type: 'object', properties: { [field]: { type: 'string' } }, additionalProperties: false } },
      required: ['metadata'], additionalProperties: false,
    }
    expect(() => validateMcpGatewayOperationConfig(makeOperation({ inputSchema: reviewedSchema })))
      .toThrow(/sensitive field name/)
  })

  it.each([
    ['Windows drive path', 'C:\\Users\\operator\\private.mp4'],
    ['UNC path', '\\\\media-host\\share\\private.mp4'],
    ['POSIX path', '/home/operator/private.mp4'],
    ['file URL', 'file:///home/operator/private.mp4'],
  ])('rejects %s in a public schema constant', (_label, path) => {
    const reviewedSchema = {
      type: 'object', properties: { location: { type: 'string', const: path } },
      required: ['location'], additionalProperties: false,
    }
    expect(() => validateMcpGatewayOperationConfig(makeOperation({ outputSchema: reviewedSchema })))
      .toThrow(/host file path/)
  })

  it('rejects sensitive object keys and local paths inside public schema enums', () => {
    const sensitiveEnumSchema = {
      type: 'object', properties: { result: { type: 'object', enum: [{ apiKey: 'local-secret' }], additionalProperties: false } },
      required: ['result'], additionalProperties: false,
    }
    const pathEnumSchema = {
      type: 'object', properties: { result: { type: 'string', enum: ['/var/private/output.json'] } },
      required: ['result'], additionalProperties: false,
    }
    expect(() => validateMcpGatewayOperationConfig(makeOperation({ outputSchema: sensitiveEnumSchema })))
      .toThrow(/sensitive schema value/)
    expect(() => validateMcpGatewayOperationConfig(makeOperation({ outputSchema: pathEnumSchema })))
      .toThrow(/host file path/)
  })

  it('uses the same sensitive-name and host-path checks for projected outputs', async () => {
    const sensitiveProvider = makeProvider({ output: { private_key: 'local-secret', accepted: true } })
    await expect(sensitiveProvider.handler({ name: 'Timeline' }, new AbortController().signal, () => {}))
      .rejects.toThrow(/sensitive field/)
    const pathProvider = makeProvider({ output: { accepted: true, location: '/var/private/output.json' } })
    await expect(pathProvider.handler({ name: 'Timeline' }, new AbortController().signal, () => {}))
      .rejects.toThrow(/host file path/)
  })
})
