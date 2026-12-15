/**
 * Versioned, secret-free facts reported by an execution environment.
 *
 * The summary is intentionally smaller than a provider manifest.  Routers can
 * use it to select a device, while a worker can request one capability's
 * manifest when it is ready to execute a typed operation.
 */
import { createHash } from 'node:crypto'
import { normalizeJsonSchema, type JsonSchema } from './json-schema.ts'

/** Current wire format for capability declarations. */
export const CAPABILITY_SCHEMA_VERSION = 1 as const
/** Maximum UTF-8 size of the inline environment summary. */
export const MAX_ENVIRONMENT_SUMMARY_BYTES = 16 * 1024
/** Maximum UTF-8 size of one recalled capability manifest. */
export const MAX_CAPABILITY_MANIFEST_BYTES = 64 * 1024
/** Hard daemon ceilings; provider declarations and invocations cannot raise these limits. */
export const OPERATION_HARD_LIMITS: Required<OperationLimits> = {
  timeoutMs: 10 * 60_000,
  maxInputBytes: 1_048_576,
  maxOutputBytes: 1_048_576,
  maxArtifactBytes: 64 * 1_048_576,
}

export const CAPABILITY_HEALTH = ['ready', 'degraded', 'blocked', 'unavailable', 'expired', 'unknown'] as const
export type CapabilityHealth = typeof CAPABILITY_HEALTH[number]

export const CAPABILITY_INPUT_KINDS = ['json', 'text', 'binary-reference'] as const
export type CapabilityInputKind = typeof CAPABILITY_INPUT_KINDS[number]

export const CAPABILITY_OUTPUT_KINDS = ['json', 'text', 'binary-reference', 'artifact-reference'] as const
export type CapabilityOutputKind = typeof CAPABILITY_OUTPUT_KINDS[number]

export const CAPABILITY_APPROVAL = ['none', 'local', 'user'] as const
export type CapabilityApproval = typeof CAPABILITY_APPROVAL[number]

/** Per-operation ceilings; providers must enforce these in addition to local policy. */
export interface OperationLimits {
  readonly timeoutMs: number
  readonly maxInputBytes: number
  readonly maxOutputBytes: number
  readonly maxArtifactBytes?: number
}

/** A typed operation exposed by a provider; it is not an arbitrary command. */
export interface OperationDescriptor {
  readonly id: string
  readonly version: string
  readonly input: CapabilityInputKind
  readonly output: CapabilityOutputKind
  readonly idempotent: boolean
  readonly cancellable: boolean
  readonly sideEffects: readonly string[]
  readonly approval: CapabilityApproval
  readonly limits: OperationLimits
  /** Safe, model-facing JSON input contract for operations that accept structured input. */
  readonly inputSchema?: JsonSchema
  /** Safe JSON output contract validated before the result is cached or returned. */
  readonly outputSchema?: JsonSchema
}

/** Small capability entry suitable for routing decisions. */
export interface CapabilitySummary {
  readonly provider: string
  readonly id: string
  readonly version: string
  readonly status: CapabilityHealth
  readonly operations: readonly string[]
  readonly inputKinds: readonly CapabilityInputKind[]
  readonly outputKinds: readonly CapabilityOutputKind[]
  readonly updatedAt: string
  readonly reason?: string
}

/** Detailed manifest returned only when a worker asks for one capability. */
export interface CapabilityManifest {
  readonly provider: string
  readonly id: string
  readonly version: string
  readonly snapshotId: string
  readonly status: CapabilityHealth
  readonly operations: readonly OperationDescriptor[]
  readonly updatedAt: string
  readonly expiresAt: string
  readonly reason?: string
}

/** Inline environment facts carried by the daemon ready event. */
export interface EnvironmentSummary {
  readonly schemaVersion: typeof CAPABILITY_SCHEMA_VERSION
  readonly snapshotId: string
  readonly digest: string
  readonly health: CapabilityHealth
  readonly updatedAt: string
  readonly expiresAt: string
  readonly capabilities: readonly CapabilitySummary[]
}

/** Immutable cloud-side reference to one environment declaration. */
export interface CapabilitySnapshot {
  readonly snapshotId: string
  readonly revision: number
  readonly digest: string
  readonly summary: EnvironmentSummary
  readonly createdAt: string
  readonly expiresAt: string
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+\-]{0,63}$/
const DIGEST = /^sha256-[a-f0-9]{64}$/
const ISO = (value: string): boolean => Number.isFinite(Date.parse(value))
const SECRET_FIELD = /token|secret|password|passwd|credential|private[_-]?key|api[_-]?key|authorization/i

function isCapabilityHealth(value: unknown): value is CapabilityHealth {
  return typeof value === 'string' && CAPABILITY_HEALTH.includes(value as CapabilityHealth)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function assertString(value: unknown, label: string, pattern: RegExp, max = 128): asserts value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || !pattern.test(value)) {
    throw new TypeError(`${label} is invalid`)
  }
}

function assertTimestamp(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !ISO(value)) throw new TypeError(`${label} is invalid`)
}

function assertNoSensitiveText(value: string, label: string): void {
  if (SECRET_FIELD.test(value)
    || /^(?:[A-Za-z]:[\\/]|[\\/]{1,2})/.test(value)
    || /(?:^|[\\/])(?:home|root|Users|AppData)(?:[\\/]|$)/i.test(value)) {
    throw new TypeError(`${label} contains a sensitive field or host path`)
  }
}

function sortedUnique(values: readonly string[], label: string): string[] {
  if (values.length > 64) throw new RangeError(`${label} exceeds the item limit`)
  const normalized = values.map((value, index) => {
    assertString(value, `${label}[${index}]`, ID)
    assertNoSensitiveText(value, `${label}[${index}]`)
    return value
  })
  if (new Set(normalized).size !== normalized.length) throw new TypeError(`${label} contains duplicates`)
  return [...normalized].sort()
}

/** Validate and canonicalize an environment summary received from a daemon. */
export function normalizeEnvironmentSummary(value: unknown): EnvironmentSummary {
  if (!isRecord(value)) throw new TypeError('environment summary must be an object')
  if (value.schemaVersion !== CAPABILITY_SCHEMA_VERSION) throw new TypeError('unsupported capability schema version')
  assertString(value.snapshotId, 'snapshotId', ID)
  assertString(value.digest, 'digest', DIGEST)
  if (!isCapabilityHealth(value.health)) throw new TypeError('environment health is invalid')
  assertTimestamp(value.updatedAt, 'updatedAt')
  assertTimestamp(value.expiresAt, 'expiresAt')
  if (Date.parse(value.expiresAt) <= Date.parse(value.updatedAt)) throw new TypeError('environment expiry must be after update time')
  if (!Array.isArray(value.capabilities) || value.capabilities.length > 64) throw new TypeError('capabilities is invalid')
  const capabilities = value.capabilities.map((item, index) => normalizeCapabilitySummary(item, index))
  if (new Set(capabilities.map(item => item.id)).size !== capabilities.length) throw new TypeError('capabilities contains duplicates')
  capabilities.sort((left, right) => left.id.localeCompare(right.id))
  const summary: EnvironmentSummary = {
    schemaVersion: CAPABILITY_SCHEMA_VERSION,
    snapshotId: value.snapshotId,
    digest: value.digest,
    health: value.health,
    updatedAt: value.updatedAt,
    expiresAt: value.expiresAt,
    capabilities,
  }
  const bytes = Buffer.byteLength(canonicalJson(summary), 'utf8')
  if (bytes > MAX_ENVIRONMENT_SUMMARY_BYTES) throw new RangeError('environment summary exceeds the size limit')
  return summary
}

function normalizeCapabilitySummary(value: unknown, index: number): CapabilitySummary {
  if (!isRecord(value)) throw new TypeError(`capabilities[${index}] is invalid`)
  assertString(value.provider, `capabilities[${index}].provider`, ID)
  assertNoSensitiveText(value.provider, `capabilities[${index}].provider`)
  assertString(value.id, `capabilities[${index}].id`, ID)
  assertNoSensitiveText(value.id, `capabilities[${index}].id`)
  assertString(value.version, `capabilities[${index}].version`, VERSION, 64)
  if (!isCapabilityHealth(value.status)) throw new TypeError(`capabilities[${index}].status is invalid`)
  assertTimestamp(value.updatedAt, `capabilities[${index}].updatedAt`)
  if (!Array.isArray(value.operations)) throw new TypeError(`capabilities[${index}].operations is invalid`)
  if (!Array.isArray(value.inputKinds) || value.inputKinds.some(item => !CAPABILITY_INPUT_KINDS.includes(item as CapabilityInputKind))) {
    throw new TypeError(`capabilities[${index}].inputKinds is invalid`)
  }
  if (!Array.isArray(value.outputKinds) || value.outputKinds.some(item => !CAPABILITY_OUTPUT_KINDS.includes(item as CapabilityOutputKind))) {
    throw new TypeError(`capabilities[${index}].outputKinds is invalid`)
  }
  const operations = sortedUnique(value.operations as string[], `capabilities[${index}].operations`)
  const inputKinds = [...new Set(value.inputKinds as CapabilityInputKind[])].sort()
  const outputKinds = [...new Set(value.outputKinds as CapabilityOutputKind[])].sort()
  if (value.reason !== undefined) {
    assertString(value.reason, `capabilities[${index}].reason`, /^[a-z0-9][a-z0-9._:-]{0,255}$/)
    assertNoSensitiveText(value.reason, `capabilities[${index}].reason`)
  }
  return {
    provider: value.provider,
    id: value.id,
    version: value.version,
    status: value.status,
    operations,
    inputKinds,
    outputKinds,
    updatedAt: value.updatedAt,
    ...(typeof value.reason === 'string' ? { reason: value.reason } : {}),
  }
}

/** Return stable JSON used for digesting and size checks. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(',')}]`
  if (isRecord(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  return JSON.stringify(value)
}

/** Compute the digest of a canonical environment summary without its digest field. */
export function environmentSummaryDigest(summary: Omit<EnvironmentSummary, 'digest'>): string {
  return `sha256-${createHash('sha256').update(canonicalJson(summary)).digest('hex')}`
}

/** Verify that the advertised digest matches the canonical summary contents. */
export function verifyEnvironmentSummaryDigest(summary: EnvironmentSummary): boolean {
  const { digest: _digest, ...withoutDigest } = summary
  return environmentSummaryDigest(withoutDigest) === summary.digest
}

/** Validate one daemon-supplied manifest before the Hub exposes it to a worker. */
export function normalizeCapabilityManifest(value: unknown): CapabilityManifest {
  if (!isRecord(value)) throw new TypeError('capability manifest must be an object')
  assertString(value.provider, 'manifest.provider', ID)
  assertNoSensitiveText(value.provider, 'manifest.provider')
  assertString(value.id, 'manifest.id', ID)
  assertNoSensitiveText(value.id, 'manifest.id')
  assertString(value.version, 'manifest.version', VERSION, 64)
  assertString(value.snapshotId, 'manifest.snapshotId', ID)
  if (!isCapabilityHealth(value.status)) throw new TypeError('manifest.status is invalid')
  assertTimestamp(value.updatedAt, 'manifest.updatedAt')
  assertTimestamp(value.expiresAt, 'manifest.expiresAt')
  if (Date.parse(value.expiresAt) <= Date.parse(value.updatedAt)) throw new TypeError('manifest expiry must be after update time')
  if (!Array.isArray(value.operations) || value.operations.length === 0 || value.operations.length > 64) {
    throw new TypeError('manifest.operations is invalid')
  }
  const operations = value.operations.map((item, index) => normalizeOperation(item, index))
  if (new Set(operations.map(operation => operation.id)).size !== operations.length) {
    throw new TypeError('manifest.operations contains duplicate IDs')
  }
  operations.sort((left, right) => left.id.localeCompare(right.id))
  if (value.reason !== undefined) {
    assertString(value.reason, 'manifest.reason', /^[a-z0-9][a-z0-9._:-]{0,255}$/)
    assertNoSensitiveText(value.reason, 'manifest.reason')
  }
  const manifest: CapabilityManifest = {
    provider: value.provider,
    id: value.id,
    version: value.version,
    snapshotId: value.snapshotId,
    status: value.status,
    operations,
    updatedAt: value.updatedAt,
    expiresAt: value.expiresAt,
    ...(typeof value.reason === 'string' ? { reason: value.reason } : {}),
  }
  if (Buffer.byteLength(canonicalJson(manifest), 'utf8') > MAX_CAPABILITY_MANIFEST_BYTES) {
    throw new RangeError('capability manifest exceeds the size limit')
  }
  return manifest
}

function normalizeOperation(value: unknown, index: number): OperationDescriptor {
  if (!isRecord(value)) throw new TypeError(`manifest.operations[${index}] is invalid`)
  assertString(value.id, `manifest.operations[${index}].id`, ID)
  assertNoSensitiveText(value.id, `manifest.operations[${index}].id`)
  assertString(value.version, `manifest.operations[${index}].version`, VERSION, 64)
  if (!CAPABILITY_INPUT_KINDS.includes(value.input as CapabilityInputKind)) {
    throw new TypeError(`manifest.operations[${index}].input is invalid`)
  }
  if (!CAPABILITY_OUTPUT_KINDS.includes(value.output as CapabilityOutputKind)) {
    throw new TypeError(`manifest.operations[${index}].output is invalid`)
  }
  if (typeof value.idempotent !== 'boolean' || typeof value.cancellable !== 'boolean') {
    throw new TypeError(`manifest.operations[${index}] flags are invalid`)
  }
  if (!CAPABILITY_APPROVAL.includes(value.approval as CapabilityApproval)) {
    throw new TypeError(`manifest.operations[${index}].approval is invalid`)
  }
  if (!Array.isArray(value.sideEffects)) throw new TypeError(`manifest.operations[${index}].sideEffects is invalid`)
  const sideEffects = sortedUnique(value.sideEffects as string[], `manifest.operations[${index}].sideEffects`)
  if (!isRecord(value.limits)) throw new TypeError(`manifest.operations[${index}].limits is invalid`)
  if (Object.keys(value.limits).some(key => !['timeoutMs', 'maxInputBytes', 'maxOutputBytes', 'maxArtifactBytes'].includes(key))) {
    throw new TypeError(`manifest.operations[${index}].limits contains unsupported fields`)
  }
  const { timeoutMs, maxInputBytes, maxOutputBytes, maxArtifactBytes } = value.limits
  if (![timeoutMs, maxInputBytes, maxOutputBytes].every(item => Number.isSafeInteger(item) && Number(item) > 0)
    || (maxArtifactBytes !== undefined && (!Number.isSafeInteger(maxArtifactBytes) || Number(maxArtifactBytes) <= 0))) {
    throw new TypeError(`manifest.operations[${index}].limits is invalid`)
  }
  if (Number(timeoutMs) > OPERATION_HARD_LIMITS.timeoutMs
    || Number(maxInputBytes) > OPERATION_HARD_LIMITS.maxInputBytes
    || Number(maxOutputBytes) > OPERATION_HARD_LIMITS.maxOutputBytes
    || (maxArtifactBytes !== undefined && Number(maxArtifactBytes) > OPERATION_HARD_LIMITS.maxArtifactBytes)) {
    throw new RangeError(`manifest.operations[${index}].limits exceed daemon hard limits`)
  }
  return {
    id: value.id,
    version: value.version,
    input: value.input as CapabilityInputKind,
    output: value.output as CapabilityOutputKind,
    idempotent: value.idempotent,
    cancellable: value.cancellable,
    sideEffects,
    approval: value.approval as CapabilityApproval,
    limits: {
      timeoutMs: Number(timeoutMs),
      maxInputBytes: Number(maxInputBytes),
      maxOutputBytes: Number(maxOutputBytes),
      ...(maxArtifactBytes === undefined ? {} : { maxArtifactBytes: Number(maxArtifactBytes) }),
    },
    ...(value.inputSchema === undefined ? {} : { inputSchema: normalizeJsonSchema(value.inputSchema, `manifest.operations[${index}].inputSchema`) }),
    ...(value.outputSchema === undefined ? {} : { outputSchema: normalizeJsonSchema(value.outputSchema, `manifest.operations[${index}].outputSchema`) }),
  }
}
