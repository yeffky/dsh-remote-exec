/** Device-bound UnifiedPush registrations and RFC 8291 reminder delivery. */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { createRequire } from 'node:module'

interface WebPushSubscription {
  readonly endpoint: string
  readonly keys: { readonly p256dh: string; readonly auth: string }
}

interface WebPushLibrary {
  setVapidDetails(subject: string, publicKey: string, privateKey: string): void
  sendNotification(subscription: WebPushSubscription, payload: string, options: {
    readonly TTL: number; readonly urgency: 'normal'; readonly contentEncoding: 'aes128gcm'
  }): Promise<{ readonly statusCode: number }>
}

interface PushRegistration {
  readonly endpoint: string
  readonly keys: { readonly p256dh: string; readonly auth: string }
  readonly instance: string
  readonly updatedAt: string
}

interface EncryptedRegistration {
  readonly iv: string
  readonly tag: string
  readonly data: string
}

interface RegistrationFile {
  readonly registrations: Readonly<Record<string, EncryptedRegistration>>
}

const REGISTRATION_FILE = 'unifiedpush-registrations.json'

/** Settings for the single deployment-owned UnifiedPush server and VAPID identity. */
export interface UnifiedPushOptions {
  readonly serverUrl: string
  readonly subject: string
  readonly vapidPublicKey: string
  readonly vapidPrivateKey: string
  readonly atRestKey: string
  readonly directory: string
  readonly allowedPrivateAddresses?: readonly string[]
  readonly onFailure?: (deviceId: string, deliveryId: string, reason: string) => void
}

/** Persist encrypted device registrations and send only opaque delivery reminders. */
export class UnifiedPushAdapter {
  private readonly registrations = new Map<string, EncryptedRegistration>()
  private readonly filePath: string
  private readonly encryptionKey: Buffer
  private readonly serverOrigin: string
  private readonly allowedPrivateAddresses: ReadonlySet<string>
  private webPushPromise: Promise<WebPushLibrary> | undefined

  /** Load registrations and configure the deployment's VAPID sender. */
  constructor(private readonly options: UnifiedPushOptions) {
    const server = new URL(options.serverUrl)
    if (server.protocol !== 'https:' || server.username !== '' || server.password !== '') {
      throw new TypeError('UnifiedPush server URL must use HTTPS without credentials')
    }
    if (!options.subject.startsWith('mailto:') && !options.subject.startsWith('https://')) {
      throw new TypeError('VAPID subject must be a mailto or HTTPS URL')
    }
    const key = Buffer.from(options.atRestKey, 'base64')
    if (key.byteLength !== 32) throw new TypeError('UnifiedPush at-rest key must be a 32-byte base64 value')
    if ((options.allowedPrivateAddresses ?? []).some(address => isIP(address) === 0)) {
      throw new TypeError('UnifiedPush private address allow-list must contain IP addresses')
    }
    this.encryptionKey = key
    this.filePath = `${options.directory}/${REGISTRATION_FILE}`
    this.serverOrigin = server.origin
    this.allowedPrivateAddresses = new Set(options.allowedPrivateAddresses ?? [])
    this.load()
  }

  /** Replace one device's endpoint and encrypted Web Push keys after destination checks. */
  async setRegistration(deviceId: string, value: {
    readonly endpoint: string; readonly p256dh: string; readonly auth: string; readonly instance: string
  }): Promise<void> {
    validateDeviceId(deviceId)
    if (value.endpoint.length > 1_000 || value.instance.length > 100 || /[\u0000-\u0020\u007f]/.test(value.instance)
      || !/^[A-Za-z0-9_-]{87}$/.test(value.p256dh) || Buffer.from(value.p256dh, 'base64url').byteLength !== 65
      || !/^[A-Za-z0-9_-]{22}$/.test(value.auth) || Buffer.from(value.auth, 'base64url').byteLength !== 16) {
      throw new TypeError('invalid UnifiedPush registration')
    }
    await this.assertAllowedEndpoint(value.endpoint)
    const record: PushRegistration = {
      endpoint: value.endpoint,
      keys: { p256dh: value.p256dh, auth: value.auth },
      instance: value.instance,
      updatedAt: new Date().toISOString(),
    }
    const previous = this.registrations.get(deviceId)
    this.registrations.set(deviceId, this.encrypt(record))
    try { this.persist() } catch (error) {
      if (previous === undefined) this.registrations.delete(deviceId)
      else this.registrations.set(deviceId, previous)
      throw error
    }
  }

  /** Remove a device endpoint after local unregistration or device revocation. */
  removeRegistration(deviceId: string): void {
    const previous = this.registrations.get(deviceId)
    if (previous === undefined) return
    this.registrations.delete(deviceId)
    try { this.persist() } catch (error) {
      this.registrations.set(deviceId, previous)
      throw error
    }
  }

  /** Remove records for devices that are no longer configured as mobile hosts. */
  retainDevices(deviceIds: ReadonlySet<string>): void {
    const removed = new Map<string, EncryptedRegistration>()
    for (const deviceId of this.registrations.keys()) {
      if (!deviceIds.has(deviceId)) {
        const registration = this.registrations.get(deviceId)
        if (registration !== undefined) removed.set(deviceId, registration)
      }
    }
    if (removed.size === 0) return
    for (const deviceId of removed.keys()) this.registrations.delete(deviceId)
    try { this.persist() } catch (error) {
      for (const [deviceId, registration] of removed) this.registrations.set(deviceId, registration)
      throw error
    }
  }

  /** Deliver a best-effort encrypted reminder without changing Hub task state. */
  async remind(deviceId: string, deliveryId: string): Promise<void> {
    const encrypted = this.registrations.get(deviceId)
    if (encrypted === undefined) return
    try {
      const webPush = await this.loadWebPush()
      const registration = this.decrypt(encrypted)
      await this.assertAllowedEndpoint(registration.endpoint)
      const response = await webPush.sendNotification({
        endpoint: registration.endpoint,
        keys: registration.keys,
      }, JSON.stringify({ category: 'delivery', deliveryId }), {
        TTL: 300,
        urgency: 'normal',
        contentEncoding: 'aes128gcm',
      })
      if (response.statusCode === 404 || response.statusCode === 410) this.removeRegistration(deviceId)
      else if (response.statusCode < 200 || response.statusCode >= 300) throw new Error(`Web Push returned HTTP ${response.statusCode}`)
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Web Push send failed'
      this.options.onFailure?.(deviceId, deliveryId, reason.slice(0, 256))
    }
  }

  /** Load the optional Web Push dependency only when a reminder is actually sent. */
  private loadWebPush(): Promise<WebPushLibrary> {
    if (this.webPushPromise === undefined) {
      const require = createRequire(import.meta.url)
      this.webPushPromise = Promise.resolve().then(() => {
        const webPush = require('web-push') as WebPushLibrary
        webPush.setVapidDetails(this.options.subject, this.options.vapidPublicKey, this.options.vapidPrivateKey)
        return webPush
      })
    }
    return this.webPushPromise
  }

  private async assertAllowedEndpoint(endpoint: string): Promise<void> {
    const url = new URL(endpoint)
    if (url.protocol !== 'https:' || url.origin !== this.serverOrigin || url.username !== '' || url.password !== '') {
      throw new TypeError('UnifiedPush endpoint is outside the configured HTTPS server')
    }
    const addresses = await lookup(url.hostname, { all: true, verbatim: true })
    if (addresses.length === 0) throw new Error('UnifiedPush host did not resolve')
    for (const { address } of addresses) {
      if (isPrivateAddress(address) && !this.allowedPrivateAddresses.has(address)) {
        throw new Error('UnifiedPush server resolved to a private address that is not allow-listed')
      }
    }
  }

  private load(): void {
    if (!existsSync(this.filePath)) return
    const parsed: unknown = JSON.parse(readFileSync(this.filePath, 'utf8'))
    if (!isRecord(parsed) || !isRecord(parsed.registrations)) throw new Error('UnifiedPush registration file is invalid')
    for (const [deviceId, value] of Object.entries(parsed.registrations)) {
      validateDeviceId(deviceId)
      if (!isRecord(value) || typeof value.iv !== 'string' || typeof value.tag !== 'string' || typeof value.data !== 'string') {
        throw new Error('UnifiedPush registration file contains an invalid encrypted record')
      }
      const record = { iv: value.iv, tag: value.tag, data: value.data }
      this.decrypt(record)
      this.registrations.set(deviceId, record)
    }
  }

  private encrypt(value: PushRegistration): EncryptedRegistration {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.encryptionKey, iv)
    const data = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()])
    return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') }
  }

  private decrypt(value: EncryptedRegistration): PushRegistration {
    const decipher = createDecipheriv('aes-256-gcm', this.encryptionKey, Buffer.from(value.iv, 'base64'))
    decipher.setAuthTag(Buffer.from(value.tag, 'base64'))
    const bytes = Buffer.concat([decipher.update(Buffer.from(value.data, 'base64')), decipher.final()])
    const parsed: unknown = JSON.parse(bytes.toString('utf8'))
    if (!isRecord(parsed) || typeof parsed.endpoint !== 'string' || !isRecord(parsed.keys)
      || typeof parsed.keys.p256dh !== 'string' || typeof parsed.keys.auth !== 'string'
      || typeof parsed.instance !== 'string' || typeof parsed.updatedAt !== 'string') {
      throw new Error('UnifiedPush registration payload is invalid')
    }
    return {
      endpoint: parsed.endpoint,
      keys: { p256dh: parsed.keys.p256dh, auth: parsed.keys.auth },
      instance: parsed.instance,
      updatedAt: parsed.updatedAt,
    }
  }

  private persist(): void {
    const temporary = `${this.filePath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
    try {
      const document: RegistrationFile = { registrations: Object.fromEntries(this.registrations) }
      writeFileSync(temporary, `${JSON.stringify(document)}\n`, { flag: 'wx', mode: 0o600 })
      renameSync(temporary, this.filePath)
      chmodSync(this.filePath, 0o600)
    } catch (error) {
      rmSync(temporary, { force: true })
      throw error
    }
  }
}

function validateDeviceId(deviceId: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(deviceId)) throw new TypeError('invalid UnifiedPush device ID')
}

function isPrivateAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const octets = address.split('.').map(Number)
    const first = octets[0] ?? 0
    const second = octets[1] ?? 0
    return first === 0 || first === 10 || first === 127 || first >= 224
      || first === 100 && second >= 64 && second <= 127
      || first === 169 && second === 254 || first === 172 && second >= 16 && second <= 31
      || first === 192 && (second === 0 || second === 168)
      || first === 192 && second === 88 && octets[2] === 99
      || first === 198 && (second === 18 || second === 19 || second === 51 && octets[2] === 100)
      || first === 203 && second === 0 && octets[2] === 113
  }
  const normalized = address.toLowerCase()
  if (normalized.startsWith('::ffff:')) return isPrivateAddress(normalized.slice('::ffff:'.length))
  return normalized === '::' || normalized === '::1' || normalized.startsWith('fc') || normalized.startsWith('fd')
    || /^fe[89ab]/.test(normalized) || normalized.startsWith('100:') || normalized.startsWith('2001:db8:')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
