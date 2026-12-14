/** Durable private storage for explicitly selected task artifacts. */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const STORE_FILE = 'deliveries.json'
const OBJECT_DIRECTORY = 'objects'
const DELIVERY_STATES = ['pending', 'claimed', 'downloaded', 'completed', 'failed', 'expired', 'cancelled'] as const

/** State of one device-targeted artifact delivery. */
export type DeliveryState = typeof DELIVERY_STATES[number]

/** Authorization scope that must remain active when a target claims an artifact. */
export interface DeliveryAuthorization {
  readonly provider: string
  readonly capability: string
  readonly projectId?: string
  readonly grantId: string
  readonly revision: number
}

/** Public artifact fields safe to show in the mobile inbox. */
export interface DeliveryArtifact {
  readonly displayName: string
  readonly mediaType: string
  readonly byteLength: number
  readonly sha256: string
}

/** Persisted delivery record; it contains a storage key but never artifact bytes or credentials. */
export interface DeliveryRecord {
  readonly id: string
  readonly targetDeviceId: string
  readonly taskId: string
  readonly stepId: string
  readonly projectId?: string
  readonly authorization: DeliveryAuthorization
  readonly artifact: DeliveryArtifact
  readonly createdAt: string
  readonly expiresAt: string
  readonly state: DeliveryState
  readonly updatedAt: string
  readonly result?: string
}

/** Input for an explicitly selected artifact. */
export interface CreateDeliveryInput {
  readonly targetDeviceId: string
  readonly taskId: string
  readonly stepId: string
  readonly projectId?: string
  readonly authorization: DeliveryAuthorization
  readonly displayName: string
  readonly mediaType: string
  readonly bytes: Uint8Array
  readonly expiresAt: string
}

/** Local limits required to initialize private artifact storage. */
export interface DeliveryStoreOptions {
  readonly directory: string
  readonly maxArtifactBytes: number
  readonly maxStoredBytes: number
  readonly retentionDays: number
}

/** Persists delivery metadata and private artifact bytes under an operator-selected directory. */
export class DeliveryStore {
  private readonly directory: string
  private readonly objectDirectory: string
  private readonly metadataPath: string
  private readonly maxArtifactBytes: number
  private readonly maxStoredBytes: number
  private readonly retentionDays: number
  private records = new Map<string, DeliveryRecord>()

  /** Initialize storage, reject unsafe configured limits, and recover retained records. */
  constructor(options: DeliveryStoreOptions) {
    if (options.directory === '') throw new Error('delivery storage directory must be configured')
    if (!Number.isSafeInteger(options.maxArtifactBytes) || options.maxArtifactBytes < 1
      || !Number.isSafeInteger(options.maxStoredBytes) || options.maxStoredBytes < options.maxArtifactBytes
      || !Number.isSafeInteger(options.retentionDays) || options.retentionDays < 1 || options.retentionDays > 3_650) {
      throw new RangeError('invalid artifact storage limits')
    }
    this.directory = options.directory
    this.objectDirectory = join(this.directory, OBJECT_DIRECTORY)
    this.metadataPath = join(this.directory, STORE_FILE)
    this.maxArtifactBytes = options.maxArtifactBytes
    this.maxStoredBytes = options.maxStoredBytes
    this.retentionDays = options.retentionDays
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    this.assertPrivateDirectory(this.directory)
    mkdirSync(this.objectDirectory, { recursive: true, mode: 0o700 })
    this.assertPrivateDirectory(this.objectDirectory)
    this.load()
    this.expireAndPrune()
  }

  /** Store selected bytes and metadata; reject capacity or input violations before publication. */
  create(input: CreateDeliveryInput, now = Date.now()): DeliveryRecord {
    this.validateInput(input, now)
    const currentBytes = [...this.records.values()]
      .filter(record => record.state !== 'expired' && record.state !== 'cancelled')
      .reduce((total, record) => total + record.artifact.byteLength, 0)
    if (currentBytes + input.bytes.byteLength > this.maxStoredBytes) throw new Error('artifact storage capacity exceeded')
    const id = randomUUID()
    const objectPath = this.objectPath(id)
    const objectTemp = `${objectPath}.${randomBytes(8).toString('hex')}.tmp`
    const nowIso = new Date(now).toISOString()
    const record: DeliveryRecord = {
      id,
      targetDeviceId: input.targetDeviceId,
      taskId: input.taskId,
      stepId: input.stepId,
      ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
      authorization: structuredClone(input.authorization),
      artifact: {
        displayName: sanitizeDisplayName(input.displayName),
        mediaType: input.mediaType,
        byteLength: input.bytes.byteLength,
        sha256: createHash('sha256').update(input.bytes).digest('hex'),
      },
      createdAt: nowIso,
      expiresAt: input.expiresAt,
      state: 'pending',
      updatedAt: nowIso,
    }
    try {
      writeFileSync(objectTemp, input.bytes, { flag: 'wx', mode: 0o600 })
      renameSync(objectTemp, objectPath)
      chmodSync(objectPath, 0o600)
      this.records.set(id, record)
      this.persist()
      return structuredClone(record)
    } catch (error) {
      this.records.delete(id)
      rmSync(objectTemp, { force: true })
      rmSync(objectPath, { force: true })
      throw error
    }
  }

  /** Read one immutable record. */
  get(id: string): DeliveryRecord | undefined {
    const record = this.records.get(id)
    return record === undefined ? undefined : structuredClone(record)
  }

  /** List active, unexpired deliveries addressed to one device. */
  list(deviceId: string, now = Date.now()): DeliveryRecord[] {
    this.cleanup(now)
    return [...this.records.values()]
      .filter(record => record.targetDeviceId === deviceId && !['expired', 'cancelled'].includes(record.state))
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
      .map(record => structuredClone(record))
  }

  /** Expire pending work and remove records/bytes beyond the configured retention window. */
  cleanup(now = Date.now()): void {
    this.expireAndPrune(now)
  }

  /** Move a delivery to a terminal or claimed state and persist before returning. */
  transition(id: string, state: DeliveryState, result?: string, now = Date.now()): DeliveryRecord {
    if (!DELIVERY_STATES.includes(state)) throw new TypeError('invalid delivery state')
    const current = this.records.get(id)
    if (current === undefined) throw new Error('delivery not found')
    if (current.state === state && (result === undefined || current.result === safeResult(result))) return structuredClone(current)
    if (['expired', 'cancelled', 'completed', 'failed'].includes(current.state)) {
      throw new Error(`delivery is already terminal: ${current.state}`)
    }
    if (state === 'pending' || state === 'expired' && Date.parse(current.expiresAt) > now) {
      throw new Error('invalid delivery state transition')
    }
    const allowedNext: Readonly<Record<'claimed' | 'downloaded', readonly DeliveryState[]>> = {
      claimed: ['claimed', 'downloaded', 'failed', 'expired', 'cancelled'],
      // Repeating downloaded with a new sanitized result records user deferral
      // without making the verified artifact terminal or unavailable.
      downloaded: ['downloaded', 'completed', 'failed', 'expired', 'cancelled'],
    }
    if (current.state === 'pending' && state !== 'claimed' && state !== 'expired' && state !== 'cancelled'
      || (current.state === 'claimed' || current.state === 'downloaded') && !allowedNext[current.state].includes(state)) {
      throw new Error(`invalid delivery state transition: ${current.state} -> ${state}`)
    }
    const updated: DeliveryRecord = {
      ...current,
      state,
      updatedAt: new Date(now).toISOString(),
      ...(result === undefined ? {} : { result: safeResult(result) }),
    }
    this.records.set(id, updated)
    try { this.persist() } catch (error) {
      this.records.set(id, current)
      throw error
    }
    return structuredClone(updated)
  }

  /** Read private bytes only after the caller has authenticated and authorized the delivery. */
  readBytes(id: string): Buffer {
    const record = this.records.get(id)
    if (record === undefined || ['expired', 'cancelled', 'failed'].includes(record.state)
      || Date.parse(record.expiresAt) <= Date.now()) throw new Error('artifact is unavailable')
    const path = this.objectPath(id)
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.size !== record.artifact.byteLength) throw new Error('stored artifact is unavailable or corrupt')
    const bytes = readFileSync(path)
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (digest !== record.artifact.sha256) throw new Error('stored artifact digest mismatch')
    return bytes
  }

  /** Mark expired records unavailable and remove metadata and bytes after the retention window. */
  private expireAndPrune(now = Date.now()): void {
    let changed = false
    const pruneBefore = now - this.retentionDays * 24 * 60 * 60 * 1_000
    for (const [id, record] of this.records) {
      if (Date.parse(record.expiresAt) <= now && !['expired', 'cancelled', 'completed', 'failed'].includes(record.state)) {
        this.records.set(id, { ...record, state: 'expired', updatedAt: new Date(now).toISOString() })
        changed = true
      }
      const terminalAt = Date.parse(record.updatedAt)
      if (['expired', 'cancelled', 'completed', 'failed'].includes(record.state) && terminalAt <= pruneBefore) {
        rmSync(this.objectPath(id), { force: true })
        this.records.delete(id)
        changed = true
      }
    }
    if (changed) this.persist()
  }

  private validateInput(input: CreateDeliveryInput, now: number): void {
    const id = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
    if (!id.test(input.targetDeviceId) || !id.test(input.taskId) || !id.test(input.stepId)
      || (input.projectId !== undefined && !id.test(input.projectId))) throw new TypeError('invalid delivery identity')
    if (!id.test(input.authorization.provider) || !id.test(input.authorization.capability)
      || !id.test(input.authorization.grantId) || !Number.isSafeInteger(input.authorization.revision)
      || input.authorization.revision < 0) throw new TypeError('invalid delivery authorization reference')
    if (input.authorization.projectId !== undefined && !id.test(input.authorization.projectId)) throw new TypeError('invalid delivery authorization project')
    if (input.bytes.byteLength === 0 || input.bytes.byteLength > this.maxArtifactBytes) throw new RangeError('artifact size is outside configured limits')
    if (input.displayName.length === 0 || input.displayName.length > 255 || /[\u0000-\u001f\u007f]/.test(input.displayName)) {
      throw new TypeError('invalid artifact display name')
    }
    if (!/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/.test(input.mediaType)) throw new TypeError('invalid artifact media type')
    const expiry = Date.parse(input.expiresAt)
    if (!Number.isFinite(expiry) || expiry <= now || expiry - now > this.retentionDays * 24 * 60 * 60 * 1_000) {
      throw new RangeError('delivery expiry must be within the configured retention window')
    }
  }

  private objectPath(id: string): string {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new TypeError('invalid delivery ID')
    return join(this.objectDirectory, id)
  }

  private load(): void {
    if (!existsSync(this.metadataPath)) return
    if (!lstatSync(this.metadataPath).isFile()) throw new Error('delivery metadata must be a regular file')
    const parsed: unknown = JSON.parse(readFileSync(this.metadataPath, 'utf8'))
    if (!Array.isArray(parsed)) throw new Error('delivery metadata must contain a list')
    const loaded = new Map<string, DeliveryRecord>()
    for (const item of parsed) {
      const record = validateRecord(item)
      if (loaded.has(record.id)) throw new Error('duplicate delivery ID in persisted metadata')
      const path = this.objectPath(record.id)
      if (!existsSync(path) && !['expired', 'cancelled', 'completed', 'failed'].includes(record.state)) {
        throw new Error(`delivery artifact is missing: ${record.id}`)
      }
      loaded.set(record.id, record)
    }
    this.records = loaded
  }

  private persist(): void {
    const temp = `${this.metadataPath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
    try {
      writeFileSync(temp, `${JSON.stringify([...this.records.values()])}\n`, { flag: 'wx', mode: 0o600 })
      renameSync(temp, this.metadataPath)
      chmodSync(this.metadataPath, 0o600)
    } catch (error) {
      rmSync(temp, { force: true })
      throw error
    }
  }

  private assertPrivateDirectory(path: string): void {
    if (!lstatSync(path).isDirectory()) throw new Error('artifact storage directories must not be symlinks or files')
    chmodSync(path, 0o700)
  }
}

function validateRecord(value: unknown): DeliveryRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid delivery record')
  const record = value as Record<string, unknown>
  const artifact = record.artifact as Record<string, unknown> | undefined
  const authorization = record.authorization as Record<string, unknown> | undefined
  if (typeof record.id !== 'string' || !/^[0-9a-f-]{36}$/.test(record.id)
    || typeof record.targetDeviceId !== 'string' || typeof record.taskId !== 'string' || typeof record.stepId !== 'string'
    || typeof record.createdAt !== 'string' || !Number.isFinite(Date.parse(record.createdAt))
    || typeof record.expiresAt !== 'string' || !Number.isFinite(Date.parse(record.expiresAt))
    || typeof record.updatedAt !== 'string' || !Number.isFinite(Date.parse(record.updatedAt))
    || !DELIVERY_STATES.includes(record.state as DeliveryState)
    || artifact === undefined || typeof artifact.displayName !== 'string' || typeof artifact.mediaType !== 'string'
    || typeof artifact.byteLength !== 'number' || !Number.isSafeInteger(artifact.byteLength) || artifact.byteLength < 1
    || typeof artifact.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(artifact.sha256)
    || authorization === undefined || typeof authorization.provider !== 'string' || typeof authorization.capability !== 'string'
    || typeof authorization.grantId !== 'string' || typeof authorization.revision !== 'number'
    || !Number.isSafeInteger(authorization.revision) || authorization.revision < 0) {
    throw new Error('invalid persisted delivery fields')
  }
  return value as DeliveryRecord
}

function sanitizeDisplayName(value: string): string {
  return value.replace(/[\\/]/g, '_').trim()
}

function safeResult(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/(?:[A-Za-z]:[\\/]|\\\\[^\s]+|\/(?:home|root|Users)\/)[^\s]*/g, '[PATH]')
    .slice(0, 256)
}
