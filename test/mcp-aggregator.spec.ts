import { describe, expect, it, vi } from 'vitest'
import { McpDeviceAggregator, type McpServerToolsClient } from '../src/daemon/mcp-aggregator.ts'
import type { InspectedMcpTool } from '../src/daemon/mcp-stdio.ts'
import { validateWindowsAgentConfig } from '../src/daemon/windows-agent.ts'
import type { JsonValue } from '../src/shared/protocol.ts'

const schema = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false }
const schemaHash = `sha256-${'a'.repeat(64)}`
const changedSchemaHash = `sha256-${'b'.repeat(64)}`

function fakeClient(tools: () => readonly InspectedMcpTool[] = () => [
  { name: 'open', description: 'Open C:\\Users\\private\\asset.mp4', inputSchemaHash: schemaHash, inputSchema: schema },
]): McpServerToolsClient & { callTool: ReturnType<typeof vi.fn> } {
  return {
    inspectTools: vi.fn(async () => tools()),
    callTool: vi.fn(async (_name: string, _input: Readonly<Record<string, JsonValue>>) => ({ ok: true })),
  }
}

describe('McpDeviceAggregator', () => {
  it('accepts independent MCP server configs with explicit tool exposure lists', () => {
    const config = validateWindowsAgentConfig({
      endpoint: 'ws://127.0.0.1:7777', deviceId: 'windows-test', token: 'windows-agent-token-0123456789abcdef',
      providers: [
        { id: 'jianying', mcp: { command: '/usr/bin/python3', args: ['-m', 'jianying_mcp'] },
          requiresInteractiveDesktop: true, capabilities: [], exposedTools: ['assets_list', 'draft_create'] },
        { id: 'filesystem', mcp: { command: '/usr/bin/node', args: ['server.js'] },
          requiresInteractiveDesktop: false, capabilities: [], exposedTools: ['search'] },
      ],
    }, '/tmp/windows-agent.json')

    expect(config.providers.map(provider => [provider.id, provider.exposedTools])).toEqual([
      ['jianying', ['assets_list', 'draft_create']], ['filesystem', ['search']],
    ])
    expect(() => validateWindowsAgentConfig({
      endpoint: 'ws://127.0.0.1:7777', deviceId: 'windows-test', token: 'windows-agent-token-0123456789abcdef',
      providers: [{ id: 'jianying', mcp: { command: '/usr/bin/python3', args: [] },
        requiresInteractiveDesktop: false, capabilities: [], exposedTools: ['search', 'search'] }],
    }, '/tmp/windows-agent.json')).toThrow('invalid exposed MCP tools')
  })

  it('keeps same-named tools distinct by configured server and exposes only allowlisted servers/tools', async () => {
    const first = fakeClient()
    const second = fakeClient()
    const disabled = fakeClient()
    const gateway = new McpDeviceAggregator([
      { id: 'jianying', enabled: true, allowedTools: ['open'], client: first },
      { id: 'filesystem', enabled: true, allowedTools: ['open'], client: second },
      { id: 'disabled', enabled: false, allowedTools: ['open'], client: disabled },
      { id: 'not-allowed', enabled: true, allowedTools: ['other'], client: fakeClient() },
    ])

    const catalog = await gateway.listTools()
    expect(catalog.tools.map(tool => tool.name)).toEqual(['filesystem__open', 'jianying__open'])
    expect(catalog.tools[0]?.description).toContain('[本机路径]')
    expect(catalog.tools[0]?.description).not.toContain('C:\\Users')
  })

  it('forwards the namespaced call to its exact source and validates arguments', async () => {
    const client = fakeClient()
    const gateway = new McpDeviceAggregator([{ id: 'jianying', enabled: true, allowedTools: ['open'], client }])
    const catalog = await gateway.listTools()
    const call = {
      invocationId: 'call-1', catalogVersion: catalog.catalogVersion, serverId: 'jianying',
      toolName: 'jianying__open', schemaHash, arguments: { path: 'clip.mp4' }, timeoutMs: 2_000,
    }

    await expect(gateway.callTool(call)).resolves.toEqual({ ok: true })
    expect(client.callTool).toHaveBeenCalledWith('open', { path: 'clip.mp4' }, expect.any(AbortSignal), 2_000)
    await expect(gateway.callTool({ ...call, invocationId: 'call-2', arguments: { path: 2 } as never }))
      .rejects.toThrow('does not match its declared type')
    expect(client.callTool).toHaveBeenCalledTimes(1)
  })

  it('fails closed when the schema changes after discovery', async () => {
    let current: Record<string, unknown> = schema
    const client = fakeClient(() => [
      { name: 'open', inputSchemaHash: current === schema ? schemaHash : changedSchemaHash, inputSchema: current },
    ])
    const gateway = new McpDeviceAggregator([{ id: 'jianying', enabled: true, allowedTools: ['open'], client }])
    const catalog = await gateway.listTools()
    current = { type: 'object', properties: { path: { type: 'string' }, mode: { type: 'string' } }, additionalProperties: false }

    await expect(gateway.callTool({
      invocationId: 'stale-call', catalogVersion: catalog.catalogVersion, serverId: 'jianying',
      toolName: 'jianying__open', schemaHash, arguments: { path: 'clip.mp4' }, timeoutMs: 2_000,
    })).rejects.toThrow('catalog changed')
    expect(client.callTool).not.toHaveBeenCalled()
  })

  it('isolates an unavailable MCP server and excludes malformed schema fingerprints', async () => {
    const healthy = fakeClient()
    const unavailable = { inspectTools: vi.fn(async () => { throw new Error('offline') }), callTool: vi.fn() }
    const malformed = fakeClient(() => [
      { name: 'open', inputSchemaHash: 'sha256-invalid', inputSchema: schema },
    ])
    const gateway = new McpDeviceAggregator([
      { id: 'healthy', enabled: true, allowedTools: ['open'], client: healthy },
      { id: 'offline', enabled: true, allowedTools: ['open'], client: unavailable },
      { id: 'malformed', enabled: true, allowedTools: ['open'], client: malformed },
    ])

    await expect(gateway.listTools()).resolves.toMatchObject({ tools: [{ name: 'healthy__open' }] })
    expect(unavailable.inspectTools).toHaveBeenCalledOnce()
  })

  it('cancels an active call without replaying it', async () => {
    let receivedSignal: AbortSignal | undefined
    const client: McpServerToolsClient = {
      inspectTools: async () => [{ name: 'open', inputSchemaHash: schemaHash, inputSchema: schema }],
      callTool: async (_name, _input, signal) => {
        receivedSignal = signal
        return await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
      },
    }
    const gateway = new McpDeviceAggregator([{ id: 'jianying', enabled: true, allowedTools: ['open'], client }])
    const catalog = await gateway.listTools()
    const pending = gateway.callTool({
      invocationId: 'cancel-call', catalogVersion: catalog.catalogVersion, serverId: 'jianying',
      toolName: 'jianying__open', schemaHash, arguments: { path: 'clip.mp4' }, timeoutMs: 2_000,
    })
    await new Promise(resolve => setImmediate(resolve))

    expect(receivedSignal).toBeDefined()
    expect(gateway.cancel('cancel-call')).toBe(true)
    await expect(pending).rejects.toThrow('cancelled')
    expect(gateway.cancel('cancel-call')).toBe(false)
  })
})
