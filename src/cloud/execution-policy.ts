/** Scoped cloud authorization for one remote Shell request. */

export const EXECUTION_CAPABILITIES = [
  'workspace-read', 'workspace-write', 'process', 'network', 'device',
] as const

/** A capability the request requires and a grant may name. */
export type ExecutionCapability = typeof EXECUTION_CAPABILITIES[number]

/** Policy strength, ordered from least to most restrictive. */
export type ExecutionPolicyMode = 'always' | 'delegate' | 'ask' | 'never'

/** A denial raised after resolving the effective policy for one request. */
export class ExecutionAuthorizationError extends Error {
  constructor(message: string, readonly policy: ExecutionPolicyMode) {
    super(message)
    this.name = 'ExecutionAuthorizationError'
  }
}

/** Persistent grant scoped to one authenticated device and repository. */
export interface ExecutionGrant {
  readonly id: string
  readonly deviceId: string
  readonly repository: string
  readonly capabilities: readonly ExecutionCapability[]
  /** Missing on pre-mode persisted grants; interpreted as the former `always` behavior. */
  readonly mode?: ExecutionPolicyMode
  readonly expiresAt: string
  readonly revokedAt?: string
}

/** Facts used to decide one Shell request without sending host paths or credentials. */
export interface ExecutionAuthorizationRequest {
  readonly deviceId: string
  readonly repository?: string
  readonly capabilities: readonly ExecutionCapability[]
  readonly now?: number
}

/** Capability grant for a non-Shell provider operation. Exactly one resource scope is required. */
export interface EnvironmentGrant {
  readonly id: string
  readonly deviceId: string
  readonly provider: string
  readonly capability: string
  readonly projectId?: string
  readonly taskId?: string
  readonly mode: ExecutionPolicyMode
  /** Operations that do not need a second user prompt within this exact task. */
  readonly preapprovedOperations?: readonly { readonly id: string; readonly version: string }[]
  readonly expiresAt: string
  readonly revokedAt?: string
}

/** Resource and provider facts checked before contacting an execution daemon. */
export interface EnvironmentAuthorizationRequest {
  readonly deviceId: string
  readonly provider: string
  readonly capability: string
  readonly projectId?: string
  readonly taskId: string
  readonly operation?: string
  readonly operationVersion?: string
  readonly now?: number
}

/** Decision made before a remote execution RPC is sent. */
export type ExecutionAuthorizationDecision =
  | { readonly kind: 'granted'; readonly grantId: string; readonly mode: 'always' }
  | { readonly kind: 'review'; readonly mode: 'delegate' | 'ask' }
  | { readonly kind: 'denied'; readonly mode: 'never'; readonly reason?: 'policy' | 'local-device-confirmation' }

/** Authorization decision for one typed environment operation. */
export type EnvironmentAuthorizationDecision =
  | { readonly kind: 'granted'; readonly grantId: string; readonly mode: 'always'; readonly preapprovedOperation?: { readonly id: string; readonly version: string } }
  | { readonly kind: 'review'; readonly mode: 'delegate' | 'ask' }
  | { readonly kind: 'denied'; readonly mode: 'never'; readonly reason: 'policy' }

const STRENGTH: Readonly<Record<ExecutionPolicyMode, number>> = {
  always: 0,
  delegate: 1,
  ask: 2,
  never: 3,
}

/** Validate persisted grants before using them to authorize a command. */
export function validateExecutionGrants(grants: readonly ExecutionGrant[]): void {
  const ids = new Set<string>()
  for (const grant of grants) {
    if (typeof grant.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(grant.id)) {
      throw new TypeError(`invalid execution grant id: ${String(grant.id)}`)
    }
    if (ids.has(grant.id)) throw new TypeError(`duplicate execution grant id: ${grant.id}`)
    ids.add(grant.id)
    if (typeof grant.deviceId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(grant.deviceId)) {
      throw new TypeError(`invalid execution grant device id: ${String(grant.deviceId)}`)
    }
    if (typeof grant.repository !== 'string' || !/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(grant.repository)
      || grant.repository.split('/').some(part => part === '.' || part === '..')) {
      throw new TypeError(`invalid execution grant repository: ${String(grant.repository)}`)
    }
    if (!Array.isArray(grant.capabilities) || grant.capabilities.length === 0
      || grant.capabilities.some(capability => !EXECUTION_CAPABILITIES.includes(capability))) {
      throw new TypeError(`execution grant ${grant.id} must name supported capabilities`)
    }
    if (grant.mode !== undefined && !Object.hasOwn(STRENGTH, grant.mode)) {
      throw new TypeError(`execution grant ${grant.id} has an unsupported decision mode`)
    }
    if (typeof grant.expiresAt !== 'string' || !Number.isFinite(Date.parse(grant.expiresAt))) {
      throw new TypeError(`execution grant ${grant.id} has an invalid expiry`)
    }
    if (grant.revokedAt !== undefined && (typeof grant.revokedAt !== 'string' || !Number.isFinite(Date.parse(grant.revokedAt)))) {
      throw new TypeError(`execution grant ${grant.id} has an invalid revocation time`)
    }
  }
}

/** Reject malformed persisted generic capability grants before they can authorize work. */
export function validateEnvironmentGrants(grants: readonly EnvironmentGrant[]): void {
  const ids = new Set<string>()
  for (const grant of grants) {
    if (!validPolicyId(grant.id) || ids.has(grant.id)) throw new TypeError(`invalid or duplicate environment grant id: ${String(grant.id)}`)
    ids.add(grant.id)
    if (!validPolicyId(grant.deviceId) || !validPolicyId(grant.provider) || !validPolicyId(grant.capability)) {
      throw new TypeError(`environment grant ${grant.id} has an invalid device or capability scope`)
    }
    if ((grant.projectId === undefined) === (grant.taskId === undefined)
      || (grant.projectId !== undefined && !validPolicyId(grant.projectId))
      || (grant.taskId !== undefined && !validPolicyId(grant.taskId))) {
      throw new TypeError(`environment grant ${grant.id} must have exactly one valid projectId or taskId`)
    }
    if (!Object.hasOwn(STRENGTH, grant.mode)) throw new TypeError(`environment grant ${grant.id} has an unsupported decision mode`)
    if (grant.preapprovedOperations !== undefined) {
      if (grant.taskId === undefined || grant.mode !== 'always' || !Array.isArray(grant.preapprovedOperations)
        || grant.preapprovedOperations.length === 0 || grant.preapprovedOperations.length > 64) {
        throw new TypeError(`environment grant ${grant.id} operation preapproval must be a non-empty task-scoped always grant`)
      }
      const operationKeys = new Set<string>()
      for (const operation of grant.preapprovedOperations) {
        if (operation === null || typeof operation !== 'object' || !validPolicyId(operation.id) || !validPolicyId(operation.version)) {
          throw new TypeError(`environment grant ${grant.id} has an invalid preapproved operation`)
        }
        const key = `${operation.id}\0${operation.version}`
        if (operationKeys.has(key)) throw new TypeError(`environment grant ${grant.id} has a duplicate preapproved operation`)
        operationKeys.add(key)
      }
    }
    if (!validTime(grant.expiresAt) || (grant.revokedAt !== undefined && !validTime(grant.revokedAt))) {
      throw new TypeError(`environment grant ${grant.id} has an invalid lifetime`)
    }
  }
}

/** Resolve the strictest active grant for an exact device/provider/capability/resource scope. */
export function decideEnvironmentAuthorization(request: EnvironmentAuthorizationRequest,
  grants: readonly EnvironmentGrant[]): EnvironmentAuthorizationDecision {
  const now = request.now ?? Date.now()
  let selected: EnvironmentGrant | undefined
  let selectedOperation: { id: string; version: string } | undefined
  for (const grant of grants) {
    if (grant.deviceId !== request.deviceId || grant.provider !== request.provider
      || grant.capability !== request.capability || Date.parse(grant.expiresAt) <= now
      || grant.revokedAt !== undefined) continue
    const matches = grant.taskId !== undefined
      ? grant.taskId === request.taskId
      : grant.projectId === request.projectId
    if (!matches) continue
    const preapprovedOperation = request.operation !== undefined && request.operationVersion !== undefined
      && grant.taskId === request.taskId && grant.mode === 'always'
      && grant.preapprovedOperations?.some(operation => operation.id === request.operation
        && operation.version === request.operationVersion) === true
      ? { id: request.operation, version: request.operationVersion }
      : undefined
    if (selected === undefined || STRENGTH[grant.mode] > STRENGTH[selected.mode]
      || (STRENGTH[grant.mode] === STRENGTH[selected.mode]
        && preapprovedOperation !== undefined && selectedOperation === undefined)) {
      selected = grant
      selectedOperation = preapprovedOperation
    }
  }
  if (selected === undefined) return { kind: 'review', mode: 'ask' }
  if (selected.mode === 'never') return { kind: 'denied', mode: 'never', reason: 'policy' }
  if (selected.mode !== 'always') return { kind: 'review', mode: selected.mode }
  return { kind: 'granted', grantId: selected.id, mode: 'always',
    ...(selectedOperation === undefined ? {} : { preapprovedOperation: selectedOperation }) }
}

function validPolicyId(value: string): boolean {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)
}

function validTime(value: string): boolean {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

/** Resolve policy and find an active exact-scope grant, if one exists. */
export function decideExecutionAuthorization(
  request: ExecutionAuthorizationRequest,
  grants: readonly ExecutionGrant[],
): ExecutionAuthorizationDecision {
  if (request.capabilities.includes('device')) return { kind: 'denied', mode: 'never', reason: 'local-device-confirmation' }
  const now = request.now ?? Date.now()
  let grant: ExecutionGrant | undefined
  for (const candidate of grants) {
    if (candidate.deviceId !== request.deviceId
      || candidate.repository.toLowerCase() !== request.repository?.toLowerCase()
      || Date.parse(candidate.expiresAt) <= now
      || candidate.revokedAt !== undefined
      || !request.capabilities.every(capability => candidate.capabilities.includes(capability))) continue
    if (grant === undefined || STRENGTH[candidate.mode ?? 'always'] > STRENGTH[grant.mode ?? 'always']) grant = candidate
  }
  if (grant === undefined) return { kind: 'review', mode: 'ask' }
  const mode = grant.mode ?? 'always'
  if (mode === 'never') return { kind: 'denied', mode }
  if (mode !== 'always') return { kind: 'review', mode }
  return { kind: 'granted', grantId: grant.id, mode }
}

/** Redact common inline credential forms before writing a command to an audit sink. */
export function redactExecutionCommand(command: string): string {
  return command
    .replace(/(authorization\s*:\s*(?:bearer|basic)\s+)[^\s"'`]+/gi, '$1[REDACTED]')
    .replace(/(-----BEGIN [^-]*PRIVATE KEY-----)[\s\S]*?(-----END [^-]*PRIVATE KEY-----)/gi, '$1[REDACTED]$2')
    .replace(/(https?:\/\/)[^/@\s:]+:[^/@\s]+@/gi, '$1[REDACTED]@')
    .replace(/((?:--with-token|--user|-u)\s+)(?:"[^"]*"|'[^']*'|[^\s;&|]+)/gi, '$1[REDACTED]')
    .replace(/(^|[^\w])((?:[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|AUTHORIZATION)[A-Z0-9_]*|--(?:token|secret|password|passwd|credential|api-key|access-key|private-key|authorization))\s*(?:=|:)\s*)(?:"[^"]*"|'[^']*'|[^\s;&|]+)/gi, '$1$2[REDACTED]')
    .replace(/(--(?:token|secret|password|passwd|credential|api-key|access-key|private-key|authorization)\s+)(?:"[^"]*"|'[^']*'|[^\s;&|]+)/gi, '$1[REDACTED]')
}
