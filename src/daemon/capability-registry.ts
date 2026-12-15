/** Local registry for typed capabilities advertised by one execution daemon. */
import { createHash, randomUUID } from 'node:crypto'
import {
  CAPABILITY_SCHEMA_VERSION,
  environmentSummaryDigest,
  normalizeCapabilityManifest,
  normalizeEnvironmentSummary,
  type CapabilityHealth,
  type CapabilityInputKind,
  type CapabilityManifest,
  type CapabilityOutputKind,
  type CapabilitySummary,
  type EnvironmentSummary,
  type OperationDescriptor,
} from '../shared/capabilities.ts'
import { assertJsonSchema } from '../shared/json-schema.ts'
import type { EnvironmentInvokeParams, JsonValue } from '../shared/protocol.ts'

/** Read-only health result returned by a provider adapter. */
export interface CapabilityProbeResult {
  readonly status: CapabilityHealth
  readonly reason?: string
}

/** Capability declaration installed by a local provider adapter. */
export interface LocalCapabilityDefinition {
  readonly id: string
  readonly version: string
  readonly operations: readonly OperationDescriptor[]
  readonly inputKinds: readonly CapabilityInputKind[]
  readonly outputKinds: readonly CapabilityOutputKind[]
  readonly probe: () => Promise<CapabilityProbeResult>
  /** Trusted operation implementations keyed by descriptor ID; unregistered IDs are never dispatched. */
  readonly handlers?: Readonly<Record<string, (input: Readonly<Record<string, JsonValue>>, signal: AbortSignal,
    progress: (progress: number) => void) => Promise<Readonly<Record<string, JsonValue>>>>>
  /** Device-local confirmation for operations declared with `approval: local`. */
  readonly authorizeLocally?: (operation: OperationDescriptor, input: Readonly<Record<string, JsonValue>>) => Promise<boolean>
}

/** Provider registration; IDs are stable product names, not MCP method names. */
export interface LocalCapabilityProvider {
  readonly id: string
  readonly capabilities: readonly LocalCapabilityDefinition[]
}

interface CapabilitySnapshotRecord {
  readonly summary: EnvironmentSummary
  readonly manifests: ReadonlyMap<string, CapabilityManifest>
}

/** Owns local provider declarations and immutable snapshots for manifest recall. */
export class CapabilityRegistry {
  private readonly providers = new Map<string, LocalCapabilityProvider>()
  private readonly snapshots = new Map<string, CapabilitySnapshotRecord>()
  private latestSnapshot: EnvironmentSummary | undefined
  private readonly activeInvocations = new Map<string, { readonly controller: AbortController; readonly cancellable: boolean }>()
  private readonly activeIdempotencyKeys = new Map<string, string>()
  private readonly completedIdempotency = new Map<string, { readonly fingerprint: string; readonly output: Readonly<Record<string, JsonValue>> }>()

  /** Register one trusted in-process provider adapter and return its disposer. */
  register(provider: LocalCapabilityProvider): () => void {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(provider.id)) {
      throw new TypeError(`invalid capability provider ID: ${provider.id}`)
    }
    if (this.providers.has(provider.id)) throw new Error(`capability provider is already registered: ${provider.id}`)
    if (provider.capabilities.length === 0 || provider.capabilities.length > 64) {
      throw new RangeError(`capability provider has an invalid capability count: ${provider.id}`)
    }
    const ids = new Set<string>()
    for (const capability of provider.capabilities) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(capability.id)) {
        throw new TypeError(`invalid capability ID: ${capability.id}`)
      }
      if (ids.has(capability.id)) throw new Error(`duplicate capability ID in provider ${provider.id}: ${capability.id}`)
      ids.add(capability.id)
    }
    this.providers.set(provider.id, provider)
    return () => { this.providers.delete(provider.id) }
  }

  /** Probe providers and publish one bounded immutable snapshot. */
  async refresh(ttlMs = 60 * 60_000, now = Date.now()): Promise<EnvironmentSummary> {
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1_000 || ttlMs > 24 * 60 * 60_000) {
      throw new RangeError('capability snapshot TTL must be between 1 second and 24 hours')
    }
    const updatedAt = new Date(now).toISOString()
    const expiresAt = new Date(now + ttlMs).toISOString()
    const snapshotId = randomUUID()
    const summaries: CapabilitySummary[] = []
    const manifests = new Map<string, CapabilityManifest>()

    for (const provider of [...this.providers.values()].sort((left, right) => left.id.localeCompare(right.id))) {
      for (const capability of [...provider.capabilities].sort((left, right) => left.id.localeCompare(right.id))) {
        const probe = await probeCapability(capability)
        const summary: CapabilitySummary = {
          provider: provider.id,
          id: capability.id,
          version: capability.version,
          status: probe.status,
          operations: capability.operations.map(operation => operation.id).sort(),
          inputKinds: [...new Set(capability.inputKinds)].sort(),
          outputKinds: [...new Set(capability.outputKinds)].sort(),
          updatedAt,
          ...(probe.reason === undefined ? {} : { reason: probe.reason }),
        }
        summaries.push(summary)
        const manifest = normalizeCapabilityManifest({
          provider: provider.id,
          id: capability.id,
          version: capability.version,
          snapshotId,
          status: probe.status,
          operations: [...capability.operations].sort((left, right) => left.id.localeCompare(right.id)),
          updatedAt,
          expiresAt,
          ...(probe.reason === undefined ? {} : { reason: probe.reason }),
        })
        manifests.set(`${provider.id}\0${capability.id}`, manifest)
      }
    }

    summaries.sort((left, right) => left.id.localeCompare(right.id))
    const health = overallHealth(summaries)
    if (this.latestSnapshot !== undefined
      && Date.parse(this.latestSnapshot.expiresAt) > now
      && capabilityFingerprint(this.latestSnapshot.capabilities) === capabilityFingerprint(summaries)) {
      return structuredClone(this.latestSnapshot)
    }
    const withoutDigest = {
      schemaVersion: CAPABILITY_SCHEMA_VERSION,
      snapshotId,
      health,
      updatedAt,
      expiresAt,
      capabilities: summaries,
    }
    const summary = normalizeEnvironmentSummary({
      ...withoutDigest,
      digest: environmentSummaryDigest(withoutDigest),
    })
    this.snapshots.set(snapshotId, { summary, manifests })
    this.latestSnapshot = summary
    while (this.snapshots.size > 32) {
      const oldest = this.snapshots.keys().next().value
      if (oldest === undefined) break
      this.snapshots.delete(oldest)
    }
    return structuredClone(summary)
  }

  /** Read one manifest only from the exact snapshot that advertised it. */
  manifest(snapshotId: string, providerId: string, capabilityId: string): CapabilityManifest | undefined {
    const snapshot = this.snapshots.get(snapshotId)
    if (snapshot === undefined || Date.parse(snapshot.summary.expiresAt) <= Date.now()) return undefined
    const manifest = snapshot.manifests.get(`${providerId}\0${capabilityId}`)
    return manifest === undefined ? undefined : structuredClone(manifest)
  }

  /** Execute one registered typed operation after rechecking its exact live snapshot and limits. */
  async invoke(params: EnvironmentInvokeParams, onProgress: (progress: number) => void = () => {}): Promise<Readonly<Record<string, JsonValue>>> {
    if (this.activeInvocations.has(params.invocationId)) throw new Error('invocation is already running')
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(params.idempotencyKey)) throw new TypeError('invalid idempotency key')
    if (Date.parse(params.expiresAt) <= Date.now()) throw new Error('environment invocation expired')
    const snapshot = this.snapshots.get(params.snapshotId)
    if (snapshot === undefined || Date.parse(snapshot.summary.expiresAt) <= Date.now()) throw new Error('capability snapshot is expired or unavailable')
    const summary = snapshot.summary.capabilities.find(item => item.provider === params.provider && item.id === params.capability)
    const manifest = snapshot.manifests.get(`${params.provider}\0${params.capability}`)
    const operation = manifest?.operations.find(item => item.id === params.operation)
    if (summary?.status !== 'ready' || manifest?.version !== params.capabilityVersion
      || operation?.version !== params.operationVersion || operation === undefined) {
      throw new Error('environment operation is unknown, unhealthy, or stale')
    }
    if (!withinLimits(params.limits, operation.limits)) throw new Error('requested operation limits exceed the provider declaration')
    const handler = this.providers.get(params.provider)?.capabilities
      .find(item => item.id === params.capability)?.handlers?.[params.operation]
    if (handler === undefined) throw new Error('environment operation has no registered local handler')
    if (params.input === null || typeof params.input !== 'object' || Array.isArray(params.input)) throw new TypeError('operation input must be a JSON object')
    if (operation.inputSchema !== undefined) assertJsonSchema(operation.inputSchema, params.input, 'operation input')
    if (Buffer.byteLength(JSON.stringify(params.input), 'utf8') > Math.min(operation.limits.maxInputBytes, params.limits.maxInputBytes)) {
      throw new RangeError('environment operation input exceeds its byte limit')
    }
    const key = `${params.provider}\0${params.capability}\0${params.operation}\0${params.idempotencyKey}`
    const fingerprint = createHash('sha256').update(JSON.stringify({
      taskId: params.taskId, stepId: params.stepId, projectId: params.projectId,
      snapshotId: params.snapshotId, capabilityVersion: params.capabilityVersion,
      operationVersion: params.operationVersion, input: params.input,
    })).digest('hex')
    const completed = this.completedIdempotency.get(key)
    if (completed !== undefined) {
      if (completed.fingerprint !== fingerprint) throw new Error('idempotency key was reused for a different operation input')
      return structuredClone(completed.output)
    }
    if (this.activeIdempotencyKeys.has(key)) throw new Error('an invocation with this idempotency key is already running')
    const capability = this.providers.get(params.provider)?.capabilities.find(item => item.id === params.capability)
    if (operation.approval === 'local'
      && (capability?.authorizeLocally === undefined || !await capability.authorizeLocally(operation, params.input))) {
      throw new Error('operation requires explicit approval on the execution device')
    }
    if (Date.parse(params.expiresAt) <= Date.now()) throw new Error('environment invocation expired during local authorization')
    const controller = new AbortController()
    this.activeInvocations.set(params.invocationId, { controller, cancellable: operation.cancellable })
    this.activeIdempotencyKeys.set(key, fingerprint)
    const timeout = Math.min(operation.limits.timeoutMs, params.limits.timeoutMs, Date.parse(params.expiresAt) - Date.now())
    const timer = setTimeout(() => controller.abort(new Error('environment operation timed out')), timeout)
    try {
      const output = await Promise.race([
        handler(params.input, controller.signal, progress => {
          if (Number.isFinite(progress) && progress >= 0 && progress <= 1) onProgress(progress)
        }),
        new Promise<never>((_resolve, reject) => controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true })),
      ])
      if (output === null || typeof output !== 'object' || Array.isArray(output)) throw new TypeError('operation output must be a JSON object')
      if (operation.outputSchema !== undefined) assertJsonSchema(operation.outputSchema, output, 'operation output')
      if (Buffer.byteLength(JSON.stringify(output), 'utf8') > Math.min(operation.limits.maxOutputBytes, params.limits.maxOutputBytes)) {
        throw new RangeError('environment operation output exceeds its byte limit')
      }
      const copy = structuredClone(output)
      this.completedIdempotency.set(key, { fingerprint, output: copy })
      while (this.completedIdempotency.size > 256) {
        const oldest = this.completedIdempotency.keys().next().value
        if (oldest === undefined) break
        this.completedIdempotency.delete(oldest)
      }
      return copy
    } finally {
      clearTimeout(timer)
      this.activeInvocations.delete(params.invocationId)
      this.activeIdempotencyKeys.delete(key)
    }
  }

  /** Abort a cancellable in-flight operation by its opaque invocation ID. */
  cancel(invocationId: string): boolean {
    const active = this.activeInvocations.get(invocationId)
    if (active === undefined || !active.cancellable || active.controller.signal.aborted) return false
    active.controller.abort(new Error('environment operation cancelled'))
    return true
  }

  /** Abort every active operation that declared itself cancellable during connection teardown. */
  cancelAll(): void {
    for (const active of this.activeInvocations.values()) {
      if (active.cancellable && !active.controller.signal.aborted) active.controller.abort(new Error('environment operation cancelled after disconnect'))
    }
  }
}

function withinLimits(request: OperationDescriptor['limits'], declared: OperationDescriptor['limits']): boolean {
  return request.timeoutMs <= declared.timeoutMs && request.maxInputBytes <= declared.maxInputBytes
    && request.maxOutputBytes <= declared.maxOutputBytes
    && (request.maxArtifactBytes === undefined
      || Number.isSafeInteger(request.maxArtifactBytes) && request.maxArtifactBytes > 0
        && request.maxArtifactBytes <= (declared.maxArtifactBytes ?? 0))
    && Object.keys(request).every(key => ['timeoutMs', 'maxInputBytes', 'maxOutputBytes', 'maxArtifactBytes'].includes(key))
}

function capabilityFingerprint(capabilities: readonly CapabilitySummary[]): string {
  return JSON.stringify(capabilities.map(({ updatedAt: _updatedAt, ...capability }) => capability))
}

async function probeCapability(capability: LocalCapabilityDefinition): Promise<CapabilityProbeResult> {
  try {
    const result = await capability.probe()
    return result.reason === undefined ? result : { status: result.status, reason: safeReason(result.reason) }
  } catch {
    return { status: 'unavailable', reason: 'local-capability-health-probe-failed' }
  }
}

function overallHealth(capabilities: readonly CapabilitySummary[]): CapabilityHealth {
  if (capabilities.length === 0) return 'unknown'
  if (capabilities.every(capability => capability.status === 'ready')) return 'ready'
  if (capabilities.some(capability => capability.status === 'ready' || capability.status === 'degraded')) return 'degraded'
  if (capabilities.every(capability => capability.status === 'blocked')) return 'blocked'
  return 'unavailable'
}

function safeReason(reason: string): string {
  const normalized = reason.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 256)
  if (/(?:[A-Za-z]:[\\/]|[\\/]{1,2})/i.test(normalized)
    || /token|secret|password|credential|private[_-]?key|api[_-]?key|authorization/i.test(normalized)
    || !/^[a-z0-9][a-z0-9._:-]{0,255}$/.test(normalized)) {
    return 'provider-health-check-unavailable'
  }
  return normalized || 'provider-health-check-unavailable'
}
