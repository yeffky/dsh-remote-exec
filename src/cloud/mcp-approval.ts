import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { McpToolInvocationRequest } from './hub.ts'

export type McpApprovalState = 'pending' | 'approved' | 'denied' | 'expired' | 'delivery_failed' | 'invalidated'
export type McpApprovalDecision = 'approve' | 'deny'
export type McpApprovalErrorCode = 'approval_unavailable' | 'approval_denied' | 'approval_stale'

export class McpApprovalError extends Error {
  constructor(readonly code: McpApprovalErrorCode, message: string, options?: ErrorOptions) {
    super(`${code}: ${message}`, options)
    this.name = 'McpApprovalError'
  }
}

export interface McpApprovalRequest {
  readonly requestId: string
  readonly invocationId: string
  readonly deviceId: string
  readonly taskId: string
  readonly projectId?: string
  readonly serverId: string
  readonly toolName: string
  readonly catalogVersion: string
  readonly schemaHash: string
  readonly argumentsHash: string
  readonly invocationFingerprint: string
  readonly authorizationRevision: number
  readonly createdAt: number
  readonly expiresAt: number
  readonly state: McpApprovalState
  readonly actorId?: string
  readonly decidedAt?: number
  readonly actionNonce: string
  readonly timeline: readonly McpApprovalEvent[]
}

export interface McpApprovalEvent {
  readonly type: 'created' | 'approved' | 'denied' | 'expired' | 'delivery_failed' | 'invalidated'
  readonly at: number
  readonly actorId?: string
  readonly reason?: string
}

export interface McpApprovalDecisionInput {
  readonly requestId: string
  readonly actorId: string
  readonly actionNonce: string
  readonly decision: McpApprovalDecision
  readonly authorizationRevision: number
  readonly invocationFingerprint: string
  readonly now?: number
}

export type McpApprovalDecisionResult =
  | { readonly accepted: true; readonly request: McpApprovalRequest }
  | { readonly accepted: false; readonly reason: 'not_found' | 'not_pending' | 'unauthorized' | 'invalid_nonce' | 'expired' | 'stale' }

export interface McpApprovalCoordinatorOptions {
  readonly approvers: readonly string[]
  readonly ttlMs?: number
  readonly now?: () => number
  readonly onEvent?: (request: McpApprovalRequest, event: McpApprovalEvent) => void
}

/**
 * In-memory, single-use approval state machine. Platform-specific Feishu signature,
 * tenant and encryption validation must happen before calling decide().
 */
export class McpApprovalCoordinator {
  private readonly requests = new Map<string, McpApprovalRequest>()
  private readonly approvers: ReadonlySet<string>
  private readonly ttlMs: number
  private readonly now: () => number
  private readonly onEvent?: McpApprovalCoordinatorOptions['onEvent']

  constructor(options: McpApprovalCoordinatorOptions) {
    if (options.approvers.length === 0 || options.approvers.some(id => id.trim() === '')) {
      throw new TypeError('MCP approval requires at least one configured approver')
    }
    this.approvers = new Set(options.approvers)
    this.ttlMs = options.ttlMs ?? 5 * 60_000
    if (!Number.isSafeInteger(this.ttlMs) || this.ttlMs < 1_000 || this.ttlMs > 30 * 60_000) {
      throw new RangeError('MCP approval TTL must be between 1000 and 1800000 milliseconds')
    }
    this.now = options.now ?? Date.now
    this.onEvent = options.onEvent
  }

  create(request: McpToolInvocationRequest, authorizationRevision: number): McpApprovalRequest {
    if (!request.invocationId || !request.deviceId || !request.taskId || !request.serverId || !request.toolName
      || !request.catalogVersion || !request.schemaHash || !Number.isSafeInteger(authorizationRevision)) {
      throw new TypeError('MCP approval request is missing a binding field')
    }
    if (this.requests.has(`invocation:${request.invocationId}`)) throw new Error('MCP approval already exists for invocation')
    const createdAt = this.now()
    const requestId = randomUUID()
    const argumentsHash = hashCanonicalJson(request.arguments)
    const invocationFingerprint = fingerprintMcpInvocation(request, authorizationRevision)
    const event: McpApprovalEvent = { type: 'created', at: createdAt }
    const record: McpApprovalRequest = {
      requestId,
      invocationId: request.invocationId,
      deviceId: request.deviceId,
      taskId: request.taskId,
      ...(request.projectId === undefined ? {} : { projectId: request.projectId }),
      serverId: request.serverId,
      toolName: request.toolName,
      catalogVersion: request.catalogVersion,
      schemaHash: request.schemaHash,
      argumentsHash,
      invocationFingerprint,
      authorizationRevision,
      createdAt,
      expiresAt: createdAt + this.ttlMs,
      state: 'pending',
      actionNonce: randomBytes(24).toString('base64url'),
      timeline: [event],
    }
    this.requests.set(requestId, record)
    this.requests.set(`invocation:${request.invocationId}`, record)
    this.onEvent?.(record, event)
    return structuredClone(record)
  }

  decide(input: McpApprovalDecisionInput): McpApprovalDecisionResult {
    const record = this.requests.get(input.requestId)
    if (record === undefined) return { accepted: false, reason: 'not_found' }
    if (record.state !== 'pending') return { accepted: false, reason: 'not_pending' }
    if (!this.approvers.has(input.actorId)) return { accepted: false, reason: 'unauthorized' }
    if (input.actionNonce.length !== record.actionNonce.length
      || !constantTimeEqual(input.actionNonce, record.actionNonce)) {
      return { accepted: false, reason: 'invalid_nonce' }
    }
    const now = input.now ?? this.now()
    if (now >= record.expiresAt) {
      this.transition(record, 'expired', now, 'approval request expired')
      return { accepted: false, reason: 'expired' }
    }
    if (input.authorizationRevision !== record.authorizationRevision
      || input.invocationFingerprint !== record.invocationFingerprint) {
      this.transition(record, 'invalidated', now, 'approval binding changed')
      return { accepted: false, reason: 'stale' }
    }
    const state = input.decision === 'approve' ? 'approved' : 'denied'
    return { accepted: true, request: this.transition(record, state, now, undefined, input.actorId) }
  }

  deliveryFailed(requestId: string, reason = 'approval card delivery failed'): McpApprovalRequest | undefined {
    const record = this.requests.get(requestId)
    if (record === undefined || record.state !== 'pending') return undefined
    return this.transition(record, 'delivery_failed', this.now(), reason)
  }

  expire(requestId: string, now = this.now()): McpApprovalRequest | undefined {
    const record = this.requests.get(requestId)
    if (record === undefined || record.state !== 'pending' || now < record.expiresAt) return undefined
    return this.transition(record, 'expired', now, 'approval request expired')
  }

  invalidate(requestId: string, reason = 'approval binding changed'): McpApprovalRequest | undefined {
    const record = this.requests.get(requestId)
    if (record === undefined || record.state !== 'pending') return undefined
    return this.transition(record, 'invalidated', this.now(), reason)
  }

  get(requestId: string): McpApprovalRequest | undefined {
    const record = this.requests.get(requestId)
    return record === undefined ? undefined : structuredClone(record)
  }

  list(): McpApprovalRequest[] {
    return [...new Set(this.requests.values())].map(record => structuredClone(record))
  }

  private transition(record: McpApprovalRequest, state: Exclude<McpApprovalState, 'pending'>, at: number,
    reason?: string, actorId?: string): McpApprovalRequest {
    if (record.state !== 'pending') throw new Error('MCP approval request is already terminal')
    const event: McpApprovalEvent = {
      type: state,
      at,
      ...(actorId === undefined ? {} : { actorId }),
      ...(reason === undefined ? {} : { reason }),
    }
    const updated: McpApprovalRequest = {
      ...record,
      state,
      ...(actorId === undefined ? {} : { actorId }),
      decidedAt: at,
      timeline: [...record.timeline, event],
    }
    this.requests.set(record.requestId, updated)
    this.requests.set(`invocation:${record.invocationId}`, updated)
    this.onEvent?.(structuredClone(updated), event)
    return structuredClone(updated)
  }
}

export function fingerprintMcpInvocation(request: McpToolInvocationRequest, authorizationRevision: number): string {
  return hashCanonicalJson({
    invocationId: request.invocationId,
    deviceId: request.deviceId,
    taskId: request.taskId,
    projectId: request.projectId ?? null,
    serverId: request.serverId,
    toolName: request.toolName,
    catalogVersion: request.catalogVersion,
    schemaHash: request.schemaHash,
    arguments: request.arguments,
    timeoutMs: request.timeoutMs,
    authorizationRevision,
  })
}

export function hashCanonicalJson(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`
}

function constantTimeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false
  const leftHash = createHash('sha256').update(left).digest()
  const rightHash = createHash('sha256').update(right).digest()
  return timingSafeEqual(leftHash, rightHash)
}
