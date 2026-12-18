import { describe, expect, it } from 'vitest'
import { McpApprovalCoordinator } from '../src/cloud/mcp-approval.ts'
import { buildMcpApprovalCard, FeishuMcpApprovalGateway, safeArgumentSummary } from '../src/cloud/mcp-approval-feishu.ts'

const invocation = () => ({
  invocationId: 'invoke-feishu-1', deviceId: 'windows-desktop', taskId: 'task-42', sessionId: 'session-1',
  serverId: 'jianying-edit', toolName: 'assets.inspect', catalogVersion: `sha256-${'a'.repeat(64)}`,
  schemaHash: `sha256-${'b'.repeat(64)}`,
  arguments: { path: 'D:\\private\\clip.mp4', token: 'super-secret', offset: 2 }, timeoutMs: 30_000,
})

describe('Feishu MCP approval card', () => {
  it('reopens the event consumer instead of reusing a resolved promise after disconnect', async () => {
    const gateway = new FeishuMcpApprovalGateway({ cli: 'unused-in-test', chatId: 'oc_test123',
      approvers: ['ou_approver123'], ttlMs: 30_000 })
    const internal = gateway as unknown as {
      consumer?: unknown
      consumerReady: boolean
      startPromise?: Promise<void>
      openConsumer(): Promise<void>
    }
    internal.consumerReady = false
    internal.startPromise = Promise.resolve()
    let opens = 0
    internal.openConsumer = async () => {
      opens += 1
      internal.consumerReady = true
    }

    await gateway.start()

    expect(opens).toBe(1)
    expect(internal.consumerReady).toBe(true)
    await gateway.stop()
  })

  it('shows the exact one-call scope and callback actions while redacting parameter values and paths', () => {
    const request = invocation()
    const coordinator = new McpApprovalCoordinator({ approvers: ['ou_approver123'], now: () => 1_000 })
    const approval = coordinator.create(request, 9)
    const card = buildMcpApprovalCard(approval, request)
    const serialized = JSON.stringify(card)

    expect(card).toMatchObject({ schema: '2.0' })
    expect(serialized).toContain('windows-desktop')
    expect(serialized).toContain('task-42')
    expect(serialized).toContain('jianying-edit')
    expect(serialized).toContain('assets.inspect')
    expect(serialized).toContain('仅允许这一次调用')
    expect(serialized).toContain('callback')
    expect(serialized).toContain(approval.requestId)
    expect(serialized).toContain(approval.actionNonce)
    expect(serialized).not.toContain('D:\\private\\clip.mp4')
    expect(serialized).not.toContain('super-secret')
    expect(serialized).not.toContain('"path"')
    expect(serialized).not.toContain('"token"')
  })

  it('summarizes only harmless argument keys and never raw values', () => {
    const summary = safeArgumentSummary({ asset_id: 'sha-secret-path', token: 'opaque', password: 'x', file_path: '/private/x', duration_us: 5000 })
    expect(summary).toContain('asset_id')
    expect(summary).toContain('duration_us')
    expect(summary).not.toContain('sha-secret-path')
    expect(summary).not.toContain('opaque')
    expect(summary).not.toContain('/private/x')
  })

  it('allows only the allowlisted operator and completes once when the platform event timestamp is skewed', async () => {
    const now = Date.now()
    const gateway = new FeishuMcpApprovalGateway({ cli: 'unused-in-test', chatId: 'oc_test123',
      approvers: ['ou_approver123'], ttlMs: 30_000, now: () => now })
    const internal = gateway as unknown as {
      consumerReady: boolean
      sendCard(approval: unknown, request: unknown): Promise<void>
      handleEventLine(line: string): Promise<void>
      coordinator: McpApprovalCoordinator
      updateCard(token: string, approval: unknown, actorId: string): Promise<void>
      lastCallback?: { outcome: string; reason: string; requestId?: string }
    }
    internal.consumerReady = true
    internal.sendCard = async () => {}
    internal.updateCard = async () => {}
    const pending = gateway.request(invocation(), 'ask', 9)
    await Promise.resolve()
    const approval = internal.coordinator.list()[0]!
    const event = (eventId: string, operatorId: string) => JSON.stringify({
      type: 'card.action.trigger', event_id: eventId, timestamp: String(now - 10 * 60_000), operator_id: operatorId,
      chat_id: 'oc_test123', action_tag: 'button', token: 'delay-token', card_content: '{"schema":"2.0"}',
      action_value: JSON.stringify({ requestId: approval.requestId, nonce: approval.actionNonce, decision: 'approve' }),
    })
    await internal.handleEventLine(event('event-untrusted', 'ou_other123'))
    expect(internal.coordinator.get(approval.requestId)?.state).toBe('pending')
    expect(internal.lastCallback).toMatchObject({ outcome: 'ignored', reason: 'decision_unauthorized', requestId: approval.requestId })
    await internal.handleEventLine(event('event-allowed', 'ou_approver123'))
    await expect(pending).resolves.toMatchObject({ decision: 'allowed-once', revision: 9 })
    expect(internal.coordinator.get(approval.requestId)?.state).toBe('approved')
    expect(internal.lastCallback).toMatchObject({ outcome: 'accepted', reason: 'decision_approved', requestId: approval.requestId })
    await internal.handleEventLine(event('event-duplicate', 'ou_approver123'))
    expect(internal.coordinator.get(approval.requestId)?.state).toBe('approved')
    await gateway.stop()
  })

  it('fails closed when card delivery fails and records a terminal delivery failure', async () => {
    const gateway = new FeishuMcpApprovalGateway({ cli: 'unused-in-test', chatId: 'oc_test123',
      approvers: ['ou_approver123'], ttlMs: 30_000 })
    const internal = gateway as unknown as {
      consumerReady: boolean
      sendCard(approval: unknown, request: unknown): Promise<void>
      coordinator: McpApprovalCoordinator
    }
    internal.consumerReady = true
    internal.sendCard = async () => { throw new Error('simulated Feishu send failure') }
    await expect(gateway.request(invocation(), 'ask', 9)).rejects.toMatchObject({ code: 'approval_unavailable' })
    expect(internal.coordinator.list()[0]?.state).toBe('delivery_failed')
    await gateway.stop()
  })

  it('sends typed environment operations through a one-time Feishu card', async () => {
    const gateway = new FeishuMcpApprovalGateway({ cli: 'unused-in-test', chatId: 'oc_test123',
      approvers: ['ou_approver123'], ttlMs: 30_000, now: () => Date.now() })
    const internal = gateway as unknown as {
      consumerReady: boolean
      coordinator: McpApprovalCoordinator
      sendCard(approval: unknown, request: unknown): Promise<void>
      handleEventLine(line: string): Promise<void>
      updateCard(token: string, approval: unknown, actorId: string): Promise<void>
    }
    internal.consumerReady = true
    internal.updateCard = async () => {}
    let captured: { approval: Parameters<typeof buildMcpApprovalCard>[0]; request: Parameters<typeof buildMcpApprovalCard>[1] } | undefined
    let resolveCard!: () => void
    const cardSent = new Promise<void>(resolve => { resolveCard = resolve })
    internal.sendCard = async (approval, request) => {
      captured = { approval: approval as typeof captured extends { approval: infer T } ? T : never,
        request: request as typeof captured extends { request: infer T } ? T : never }
      resolveCard()
    }

    const invocation = gateway.requestEnvironment({
      invocationId: 'environment-invocation', deviceId: 'windows-desktop', sessionId: 'session-1',
      taskId: 'task-1', stepId: 'step-1', provider: 'dsh.jianying.local', capability: 'media.edit.jianying',
      capabilityVersion: '1.0', operation: 'assets.inspect', operationVersion: '2', snapshotId: 'snapshot-1',
      idempotencyKey: 'idempotency-1', expiresAt: new Date(Date.now() + 60_000).toISOString(),
      limits: { timeoutMs: 30_000, maxInputBytes: 1_024, maxOutputBytes: 4_096 },
      input: { file_path: 'C:\\private\\clip.mp4', secret: 'hidden' },
    }, 'ask', 9)
    await cardSent
    const card = buildMcpApprovalCard(captured!.approval, captured!.request)
    const serialized = JSON.stringify(card)
    expect(serialized).toContain('windows-desktop')
    expect(serialized).toContain('dsh.jianying.local')
    expect(serialized).toContain('media.edit.jianying')
    expect(serialized).toContain('assets.inspect')
    expect(serialized).not.toContain('C:\\private\\clip.mp4')
    expect(serialized).not.toContain('hidden')
    expect(serialized).not.toContain('MCP Server')

    const approval = internal.coordinator.list()[0]!
    await internal.handleEventLine(JSON.stringify({
      type: 'card.action.trigger', event_id: 'environment-approved', timestamp: String(Date.now()),
      operator_id: 'ou_approver123', chat_id: 'oc_test123', action_tag: 'button', token: 'delay-token',
      card_content: '{"schema":"2.0"}',
      action_value: JSON.stringify({ requestId: approval.requestId, nonce: approval.actionNonce, decision: 'approve' }),
    }))
    await expect(invocation).resolves.toMatchObject({ decision: 'allowed-once', policy: 'ask', revision: 9 })
    await gateway.stop()
  })
})
