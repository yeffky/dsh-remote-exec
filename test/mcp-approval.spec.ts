import { describe, expect, it } from 'vitest'
import { McpApprovalCoordinator, fingerprintMcpInvocation } from '../src/cloud/mcp-approval.ts'

const invocation = () => ({
  invocationId: 'invoke-1',
  deviceId: 'windows-desktop',
  taskId: 'task-1',
  sessionId: 'session-1',
  projectId: 'project-1',
  serverId: 'jianying-edit',
  toolName: 'assets.inspect',
  catalogVersion: `sha256-${'a'.repeat(64)}`,
  schemaHash: `sha256-${'b'.repeat(64)}`,
  arguments: { path: 'D:\\private\\video.mp4', token: 'secret-value' },
  timeoutMs: 30_000,
})

describe('MCP approval coordinator', () => {
  it('creates a pending single-invocation request with a safe hash-only argument record', () => {
    let now = 1_000
    const events: string[] = []
    const coordinator = new McpApprovalCoordinator({
      approvers: ['operator-1'], ttlMs: 2_000, now: () => now,
      onEvent: (_request, event) => events.push(event.type),
    })
    const request = coordinator.create(invocation(), 7)

    expect(request).toMatchObject({
      invocationId: 'invoke-1', deviceId: 'windows-desktop', serverId: 'jianying-edit',
      toolName: 'assets.inspect', authorizationRevision: 7, state: 'pending',
      expiresAt: 3_000, timeline: [{ type: 'created', at: 1_000 }],
    })
    expect(request.argumentsHash).toMatch(/^[a-f0-9]{64}$/)
    expect(JSON.stringify(request)).not.toContain('private')
    expect(JSON.stringify(request)).not.toContain('secret-value')
    expect(events).toEqual(['created'])

    now = 1_500
    const approved = coordinator.decide({
      requestId: request.requestId, actorId: 'operator-1', actionNonce: request.actionNonce,
      decision: 'approve', authorizationRevision: 7, invocationFingerprint: request.invocationFingerprint,
    })
    expect(approved.accepted).toBe(true)
    if (approved.accepted) expect(approved.request).toMatchObject({ state: 'approved', actorId: 'operator-1', decidedAt: 1_500 })
    expect(coordinator.decide({
      requestId: request.requestId, actorId: 'operator-1', actionNonce: request.actionNonce,
      decision: 'deny', authorizationRevision: 7, invocationFingerprint: request.invocationFingerprint,
    })).toEqual({ accepted: false, reason: 'not_pending' })
    expect(events).toEqual(['created', 'approved'])
  })

  it('requires an allowed approver and the request nonce', () => {
    const coordinator = new McpApprovalCoordinator({ approvers: ['operator-1'], now: () => 10_000 })
    const request = coordinator.create(invocation(), 1)
    expect(() => coordinator.create(invocation(), 1)).toThrow('already exists')
    const base = {
      requestId: request.requestId, actionNonce: request.actionNonce,
      decision: 'approve' as const, authorizationRevision: 1,
      invocationFingerprint: request.invocationFingerprint,
    }
    expect(coordinator.decide({ ...base, actorId: 'operator-2' })).toEqual({ accepted: false, reason: 'unauthorized' })
    expect(coordinator.decide({ ...base, actorId: 'operator-1', actionNonce: 'wrong' })).toEqual({ accepted: false, reason: 'invalid_nonce' })
    expect(coordinator.get(request.requestId)?.state).toBe('pending')
  })

  it('records denial and delivery failure as irreversible terminal states', () => {
    const coordinator = new McpApprovalCoordinator({ approvers: ['operator-1'], now: () => 10_000 })
    const denied = coordinator.create(invocation(), 1)
    const deniedResult = coordinator.decide({
      requestId: denied.requestId, actorId: 'operator-1', actionNonce: denied.actionNonce,
      decision: 'deny', authorizationRevision: 1, invocationFingerprint: denied.invocationFingerprint,
    })
    expect(deniedResult.accepted && deniedResult.request.state).toBe('denied')
    expect(coordinator.deliveryFailed(denied.requestId)).toBeUndefined()

    const undelivered = coordinator.create({ ...invocation(), invocationId: 'invoke-undelivered' }, 1)
    expect(coordinator.deliveryFailed(undelivered.requestId)?.state).toBe('delivery_failed')
    expect(coordinator.decide({
      requestId: undelivered.requestId, actorId: 'operator-1', actionNonce: undelivered.actionNonce,
      decision: 'approve', authorizationRevision: 1, invocationFingerprint: undelivered.invocationFingerprint,
    })).toEqual({ accepted: false, reason: 'not_pending' })
  })

  it('expires requests and rejects stale authorization revisions or invocation fingerprints', () => {
    let now = 5_000
    const coordinator = new McpApprovalCoordinator({ approvers: ['operator-1'], ttlMs: 1_000, now: () => now })
    const expired = coordinator.create(invocation(), 1)
    now = expired.expiresAt
    expect(coordinator.decide({
      requestId: expired.requestId, actorId: 'operator-1', actionNonce: expired.actionNonce,
      decision: 'approve', authorizationRevision: 1, invocationFingerprint: expired.invocationFingerprint,
    })).toEqual({ accepted: false, reason: 'expired' })
    expect(coordinator.get(expired.requestId)?.state).toBe('expired')

    now += 1
    const stale = coordinator.create({ ...invocation(), invocationId: 'invoke-2' }, 4)
    expect(coordinator.decide({
      requestId: stale.requestId, actorId: 'operator-1', actionNonce: stale.actionNonce,
      decision: 'approve', authorizationRevision: 5, invocationFingerprint: stale.invocationFingerprint,
    })).toEqual({ accepted: false, reason: 'stale' })
    expect(coordinator.get(stale.requestId)?.state).toBe('invalidated')
  })

  it('makes the invocation fingerprint sensitive to arguments and the catalog/schema binding', () => {
    const original = invocation()
    expect(fingerprintMcpInvocation(original, 1)).toBe(fingerprintMcpInvocation({ ...original,
      arguments: { token: 'secret-value', path: 'D:\\private\\video.mp4' } }, 1))
    expect(fingerprintMcpInvocation(original, 1)).not.toBe(fingerprintMcpInvocation({ ...original,
      arguments: { ...original.arguments, duration: 5 } }, 1))
    expect(fingerprintMcpInvocation(original, 1)).not.toBe(fingerprintMcpInvocation({ ...original,
      schemaHash: `sha256-${'c'.repeat(64)}` }, 1))
  })
})
