import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { RemoteHub } from '../src/cloud/hub.ts'
import type { McpGrant } from '../src/cloud/execution-policy.ts'
import { CAPABILITY_SCHEMA_VERSION, environmentSummaryDigest } from '../src/shared/capabilities.ts'
import { Events, Methods, PROTOCOL_VERSION, ProtocolFeatures, event, result } from '../src/shared/protocol.ts'

const TOKEN = 'mcp-device-transport-token-0123456789'
const hubs: RemoteHub[] = []
const sockets: WebSocket[] = []

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close()
  for (const hub of hubs.splice(0)) hub.close()
  await new Promise(resolve => setTimeout(resolve, 30))
})

describe('optional MCP tools transport feature', () => {
  it('keeps a protocol v5 typed peer without the feature on existing APIs only', async () => {
    const { hub, peer } = await connectPeer(7871, [])

    expect(hub.listDevices()[0]?.protocolVersion).toBe(PROTOCOL_VERSION)
    expect(hub.listDevices()[0]?.features).toEqual([])
    await expect(peer.call(Methods.McpToolsList, {})).rejects.toThrow('does not advertise MCP tools support')
  })

  it('routes MCP requests only to a typed peer that advertised the feature', async () => {
    const { hub, peer, socket } = await connectPeer(7872, [ProtocolFeatures.McpToolsV1])
    socket.on('message', raw => {
      const message = JSON.parse(String(raw)) as { id?: number; method?: string }
      if (message.method === Methods.McpToolsList && typeof message.id === 'number') {
        socket.send(JSON.stringify(result(message.id, { catalogVersion: 'catalog-1', tools: [] })))
      }
    })

    expect(hub.listDevices()[0]?.features).toEqual([ProtocolFeatures.McpToolsV1])
    await expect(peer.call(Methods.McpToolsList, {})).resolves.toEqual({ catalogVersion: 'catalog-1', tools: [] })
  })

  it('discovers and invokes a tool only through its authorized exact device', async () => {
    const grant = { id: 'mcp-grant', deviceId: 'mcp-device-7873', serverId: 'jianying',
      toolName: 'jianying__assets_list', taskId: 'task-mcp', mode: 'always' as const,
      expiresAt: new Date(Date.now() + 60_000).toISOString() }
    const { hub, socket } = await connectPeer(7873, [ProtocolFeatures.McpToolsV1], [grant])
    const schema = { type: 'object', properties: {}, additionalProperties: false }
    const toolSchemaHash = 'sha256-' + 'a'.repeat(64)
    const tool = { name: 'jianying__assets_list', serverId: 'jianying', originalName: 'assets_list',
      schemaHash: toolSchemaHash, inputSchema: schema }
    const catalogVersion = 'sha256-' + 'b'.repeat(64)
    socket.on('message', raw => {
      const message = JSON.parse(String(raw)) as { id?: number; method?: string }
      if (typeof message.id !== 'number') return
      if (message.method === Methods.McpToolsList) {
        socket.send(JSON.stringify(result(message.id, { catalogVersion, tools: [tool] })))
      } else if (message.method === Methods.McpToolCall) {
        socket.send(JSON.stringify(result(message.id, { text: 'three assets' })))
      }
    })

    await expect(hub.invokeMcpTool({
      invocationId: 'call-1', deviceId: 'mcp-device-7873', taskId: 'task-mcp', sessionId: 'session-mcp',
      serverId: 'jianying', toolName: tool.name, catalogVersion, schemaHash: toolSchemaHash,
      arguments: {}, timeoutMs: 1_000,
    })).resolves.toEqual({ text: 'three assets' })
  })

  it('does not forward a tool call when the exact tool has no grant or approval', async () => {
    const { hub, socket } = await connectPeer(7874, [ProtocolFeatures.McpToolsV1])
    const schema = { type: 'object', properties: {}, additionalProperties: false }
    const toolSchemaHash = `sha256-${'c'.repeat(64)}`
    const catalogVersion = `sha256-${'d'.repeat(64)}`
    let forwarded = 0
    socket.on('message', raw => {
      const message = JSON.parse(String(raw)) as { id?: number; method?: string }
      if (typeof message.id !== 'number') return
      if (message.method === Methods.McpToolsList) {
        socket.send(JSON.stringify(result(message.id, { catalogVersion, tools: [{
          name: 'filesystem__read', serverId: 'filesystem', originalName: 'read', schemaHash: toolSchemaHash, inputSchema: schema,
        }] })))
      } else if (message.method === Methods.McpToolCall) {
        forwarded += 1
        socket.send(JSON.stringify(result(message.id, { text: 'should not run' })))
      }
    })

    await expect(hub.invokeMcpTool({
      invocationId: 'unapproved-call', deviceId: 'mcp-device-7874', taskId: 'task-mcp', sessionId: 'session-mcp',
      serverId: 'filesystem', toolName: 'filesystem__read', catalogVersion, schemaHash: toolSchemaHash,
      arguments: {}, timeoutMs: 1_000,
    })).rejects.toThrow('requires ask approval')
    expect(forwarded).toBe(0)
  })

  it('forwards cancellation to the original device and does not replay the call', async () => {
    const grant = { id: 'cancel-grant', deviceId: 'mcp-device-7875', serverId: 'filesystem',
      toolName: 'filesystem__read', taskId: 'task-mcp', mode: 'always' as const,
      expiresAt: new Date(Date.now() + 60_000).toISOString() }
    const { hub, socket } = await connectPeer(7875, [ProtocolFeatures.McpToolsV1], [grant])
    const toolSchemaHash = `sha256-${'e'.repeat(64)}`
    const catalogVersion = `sha256-${'f'.repeat(64)}`
    let calls = 0
    let resolveCallSeen: (() => void) | undefined
    const callSeen = new Promise<void>(resolve => { resolveCallSeen = resolve })
    socket.on('message', raw => {
      const message = JSON.parse(String(raw)) as { id?: number; method?: string }
      if (typeof message.id !== 'number') return
      if (message.method === Methods.McpToolsList) {
        socket.send(JSON.stringify(result(message.id, { catalogVersion, tools: [{
          name: 'filesystem__read', serverId: 'filesystem', originalName: 'read', schemaHash: toolSchemaHash,
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        }] })))
      } else if (message.method === Methods.McpToolCall) {
        calls += 1
        resolveCallSeen?.()
      } else if (message.method === Methods.McpToolCancel) {
        socket.send(JSON.stringify(result(message.id, { cancelled: true })))
      }
    })
    const controller = new AbortController()
    const invocation = hub.invokeMcpTool({
      invocationId: 'cancelled-call', deviceId: 'mcp-device-7875', taskId: 'task-mcp', sessionId: 'session-mcp',
      serverId: 'filesystem', toolName: 'filesystem__read', catalogVersion, schemaHash: toolSchemaHash,
      arguments: {}, timeoutMs: 5_000,
    }, { signal: controller.signal })
    await callSeen
    controller.abort(new Error('cancel requested by test'))

    await expect(invocation).rejects.toThrow('cancel requested by test')
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(calls).toBe(1)
  })
})

async function connectPeer(port: number, features: readonly string[], mcpGrants: readonly McpGrant[] = []): Promise<{
  hub: RemoteHub; peer: NonNullable<ReturnType<RemoteHub['peers']['get']>>; socket: WebSocket
}> {
  const hub = new RemoteHub({ port, host: '127.0.0.1', devices: [{
    id: `mcp-device-${port}`, name: 'MCP test device', token: TOKEN, hostRole: 'typed',
  }], authorization: { mcpGrants } })
  hubs.push(hub)
  await new Promise(resolve => setTimeout(resolve, 30))
  const socket = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { authorization: `Bearer ${TOKEN}` } })
  sockets.push(socket)
  await new Promise<void>((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', reject)
  })
  const updatedAt = new Date().toISOString()
  const expiresAt = new Date(Date.now() + 60_000).toISOString()
  const summaryWithoutDigest = {
    schemaVersion: CAPABILITY_SCHEMA_VERSION,
    snapshotId: `mcp-snapshot-${port}`,
    health: 'unknown' as const,
    updatedAt,
    expiresAt,
    capabilities: [],
  }
  socket.send(JSON.stringify(event(Events.Ready, {
    protocolVersion: PROTOCOL_VERSION,
    hostRole: 'typed',
    deviceId: `mcp-device-${port}`,
    platform: 'win32',
    pid: 1,
    features,
    environment: { ...summaryWithoutDigest, digest: environmentSummaryDigest(summaryWithoutDigest) },
  })))
  const deadline = Date.now() + 2_000
  let peer = [...hub.peers.values()][0]
  while ((!peer?.protocolReady || peer.socket.readyState !== WebSocket.OPEN) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
    peer = [...hub.peers.values()][0]
  }
  if (!peer?.protocolReady) throw new Error('test MCP peer failed to become ready')
  return { hub, peer, socket }
}
