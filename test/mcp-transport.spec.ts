import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { RemoteHub } from '../src/cloud/hub.ts'
import { McpApprovalCoordinator } from '../src/cloud/mcp-approval.ts'
import { FeishuMcpApprovalGateway } from '../src/cloud/mcp-approval-feishu.ts'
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

  it('keeps the configured Feishu environment approval provider when a Worker preset has no card config', async () => {
    const { hub } = await connectPeer(7880, [ProtocolFeatures.McpToolsV1])
    const configured = async () => undefined
    const workerFallback = async () => undefined
    hub.setEnvironmentApprovalProvider(configured, 10)
    hub.setEnvironmentApprovalProvider(workerFallback, 0)
    expect((hub as unknown as { environmentApprovalProvider: unknown }).environmentApprovalProvider).toBe(configured)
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
    })).rejects.toThrow('approval_unavailable: MCP tool requires ask approval')
    expect(forwarded).toBe(0)
  })

  it('forwards each approved Jianying invocation once to its bound device', async () => {
    const { hub, socket } = await connectPeer(7879, [ProtocolFeatures.McpToolsV1])
    const schemaHash = `sha256-${'8'.repeat(64)}`
    const catalogVersion = `sha256-${'9'.repeat(64)}`
    const tools = ['assets_inspect', 'draft_validate'].map(originalName => ({
      name: `jianying__${originalName}`, serverId: 'jianying', originalName, schemaHash,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    }))
    const calls: string[] = []
    socket.on('message', raw => {
      const message = JSON.parse(String(raw)) as { id?: number; method?: string; params?: { toolName?: string } }
      if (typeof message.id !== 'number') return
      if (message.method === Methods.McpToolsList) {
        socket.send(JSON.stringify(result(message.id, { catalogVersion, tools })))
      } else if (message.method === Methods.McpToolCall) {
        calls.push(message.params?.toolName ?? '')
        socket.send(JSON.stringify(result(message.id, { ok: true })))
      }
    })

    const gateway = new FeishuMcpApprovalGateway({ cli: 'unused-in-test', chatId: 'oc_test123',
      approvers: ['ou_approver123'], ttlMs: 30_000 })
    const state = gateway as unknown as {
      consumerReady: boolean
      coordinator: McpApprovalCoordinator
      sendCard(approval: { requestId: string; actionNonce: string }, request: { toolName: string }): Promise<void>
      handleEventLine(line: string): Promise<void>
      updateCard(token: string, approval: unknown, actorId: string): Promise<void>
    }
    state.consumerReady = true
    state.updateCard = async () => {}
    hub.setMcpApprovalProvider(gateway.request)

    try {
      for (const originalName of ['assets_inspect', 'draft_validate']) {
        let cardSent!: () => void
        const sent = new Promise<void>(resolve => { cardSent = resolve })
        let action!: { requestId: string; actionNonce: string }
        state.sendCard = async approval => { action = approval; cardSent() }
        const invocation = hub.invokeMcpTool({
          invocationId: `approved-${originalName}`, deviceId: 'mcp-device-7879', taskId: 'task-mcp',
          sessionId: 'session-mcp', serverId: 'jianying', toolName: `jianying__${originalName}`,
          catalogVersion, schemaHash, arguments: {}, timeoutMs: 1_000,
        })
        await sent
        await state.handleEventLine(JSON.stringify({
          type: 'card.action.trigger', event_id: `event-${originalName}`, timestamp: String(Date.now()),
          operator_id: 'ou_approver123', chat_id: 'oc_test123', action_tag: 'button', token: 'delay-token',
          card_content: '{"schema":"2.0"}',
          action_value: JSON.stringify({ requestId: action.requestId, nonce: action.actionNonce, decision: 'approve' }),
        }))
        await expect(invocation).resolves.toEqual({ ok: true })
      }

      let deniedCardSent!: () => void
      const deniedSent = new Promise<void>(resolve => { deniedCardSent = resolve })
      let deniedAction!: { requestId: string; actionNonce: string }
      state.sendCard = async approval => { deniedAction = approval; deniedCardSent() }
      const deniedInvocation = hub.invokeMcpTool({
        invocationId: 'denied-assets-inspect', deviceId: 'mcp-device-7879', taskId: 'task-mcp',
        sessionId: 'session-mcp', serverId: 'jianying', toolName: 'jianying__assets_inspect',
        catalogVersion, schemaHash, arguments: {}, timeoutMs: 1_000,
      })
      const deniedResult = expect(deniedInvocation).rejects.toThrow('approval_denied: MCP tool approval was denied')
      await deniedSent
      await state.handleEventLine(JSON.stringify({
        type: 'card.action.trigger', event_id: 'event-deny', timestamp: String(Date.now()),
        operator_id: 'ou_approver123', chat_id: 'oc_test123', action_tag: 'button', token: 'delay-token',
        card_content: '{"schema":"2.0"}',
        action_value: JSON.stringify({ requestId: deniedAction.requestId, nonce: deniedAction.actionNonce, decision: 'deny' }),
      }))
      await deniedResult
      expect(calls).toEqual(['jianying__assets_inspect', 'jianying__draft_validate'])
    } finally {
      await gateway.stop()
    }
  })

  it('does not invoke a tool when its catalog changes during one-time approval', async () => {
    const { hub, socket } = await connectPeer(7876, [ProtocolFeatures.McpToolsV1])
    const schema = { type: 'object', properties: {}, additionalProperties: false }
    const toolSchemaHash = `sha256-${'1'.repeat(64)}`
    const catalogVersion = `sha256-${'2'.repeat(64)}`
    let catalogReads = 0
    let calls = 0
    socket.on('message', raw => {
      const message = JSON.parse(String(raw)) as { id?: number; method?: string }
      if (typeof message.id !== 'number') return
      if (message.method === Methods.McpToolsList) {
        catalogReads += 1
        socket.send(JSON.stringify(result(message.id, {
          catalogVersion: catalogReads === 1 ? catalogVersion : `sha256-${'3'.repeat(64)}`,
          tools: [{ name: 'jianying__assets_inspect', serverId: 'jianying', originalName: 'assets_inspect',
            schemaHash: toolSchemaHash, inputSchema: schema }],
        })))
      } else if (message.method === Methods.McpToolCall) {
        calls += 1
        socket.send(JSON.stringify(result(message.id, { ok: true })))
      }
    })
    hub.setMcpApprovalProvider(async (_request, mode, revision) => ({
      version: 1, revision, decision: 'allowed-once', policy: mode, reference: 'test approval',
    }))

    await expect(hub.invokeMcpTool({
      invocationId: 'catalog-changed-call', deviceId: 'mcp-device-7876', taskId: 'task-mcp', sessionId: 'session-mcp',
      serverId: 'jianying', toolName: 'jianying__assets_inspect', catalogVersion, schemaHash: toolSchemaHash,
      arguments: {}, timeoutMs: 1_000,
    })).rejects.toThrow('approval_stale: MCP tool catalog changed while approval was pending')
    expect(catalogReads).toBe(2)
    expect(calls).toBe(0)
  })

  it('does not invoke the approved tool when arguments change while approval is pending', async () => {
    const { hub, socket } = await connectPeer(7877, [ProtocolFeatures.McpToolsV1])
    const toolSchemaHash = `sha256-${'4'.repeat(64)}`
    const catalogVersion = `sha256-${'5'.repeat(64)}`
    let calls = 0
    socket.on('message', raw => {
      const message = JSON.parse(String(raw)) as { id?: number; method?: string }
      if (typeof message.id !== 'number') return
      if (message.method === Methods.McpToolsList) {
        socket.send(JSON.stringify(result(message.id, {
          catalogVersion,
          tools: [{ name: 'jianying__draft_validate', serverId: 'jianying', originalName: 'draft_validate',
            schemaHash: toolSchemaHash, inputSchema: { type: 'object', properties: {}, additionalProperties: false } }],
        })))
      } else if (message.method === Methods.McpToolCall) {
        calls += 1
        socket.send(JSON.stringify(result(message.id, { ok: true })))
      }
    })
    hub.setMcpApprovalProvider(async request => {
      ;(request.arguments as Record<string, unknown>).path = 'D:\\other\\asset.mp4'
      return { version: 1, revision: 0, decision: 'allowed-once', policy: 'ask', reference: 'test approval' }
    })
    const request = {
      invocationId: 'arguments-changed-call', deviceId: 'mcp-device-7877', taskId: 'task-mcp', sessionId: 'session-mcp',
      serverId: 'jianying', toolName: 'jianying__draft_validate', catalogVersion, schemaHash: toolSchemaHash,
      arguments: { path: 'D:\\private\\asset.mp4' }, timeoutMs: 1_000,
    }

    await expect(hub.invokeMcpTool(request)).rejects.toThrow('approval_stale: MCP approval did not bind to the original invocation')
    expect(calls).toBe(0)
  })

  it('does not invoke the tool when authorization revision changes while approval is pending', async () => {
    const { hub, socket } = await connectPeer(7878, [ProtocolFeatures.McpToolsV1])
    const toolSchemaHash = `sha256-${'6'.repeat(64)}`
    const catalogVersion = `sha256-${'7'.repeat(64)}`
    let calls = 0
    socket.on('message', raw => {
      const message = JSON.parse(String(raw)) as { id?: number; method?: string }
      if (typeof message.id !== 'number') return
      if (message.method === Methods.McpToolsList) {
        socket.send(JSON.stringify(result(message.id, {
          catalogVersion,
          tools: [{ name: 'jianying__assets_inspect', serverId: 'jianying', originalName: 'assets_inspect',
            schemaHash: toolSchemaHash, inputSchema: { type: 'object', properties: {}, additionalProperties: false } }],
        })))
      } else if (message.method === Methods.McpToolCall) {
        calls += 1
        socket.send(JSON.stringify(result(message.id, { ok: true })))
      }
    })
    hub.setMcpApprovalProvider(async (_request, mode, revision) => {
      hub.updateAuthorization(revision, [], [], [])
      return { version: 1, revision, decision: 'allowed-once', policy: mode, reference: 'test approval' }
    })

    await expect(hub.invokeMcpTool({
      invocationId: 'authorization-revision-changed-call', deviceId: 'mcp-device-7878', taskId: 'task-mcp', sessionId: 'session-mcp',
      serverId: 'jianying', toolName: 'jianying__assets_inspect', catalogVersion, schemaHash: toolSchemaHash,
      arguments: {}, timeoutMs: 1_000,
    })).rejects.toThrow('approval_stale: authorization changed while MCP approval was pending')
    expect(calls).toBe(0)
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
