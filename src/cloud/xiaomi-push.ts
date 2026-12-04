/** Xiaomi MiPush reminder delivery. Push payloads contain only an opaque delivery ID and deep link. */
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'

interface XiaomiTokenFile {
  readonly tokens: Readonly<Record<string, string>>
}

/** Store Xiaomi registration IDs and submit best-effort reminders through MiPush HTTP API. */
export class XiaomiPushAdapter {
  private readonly tokens = new Map<string, string>()

  /** Load protected token state. The Hub's delivery directory must be private. */
  constructor(private readonly options: {
    readonly appSecret: string
    readonly packageName: string
    readonly tokenFile: string
    readonly onFailure?: (deviceId: string, deliveryId: string, reason: string) => void
  }) {
    if (options.appSecret.length === 0 || !/^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+$/.test(options.packageName) || options.tokenFile.length === 0) {
      throw new TypeError('Xiaomi push requires appSecret, packageName, and tokenFile')
    }
    this.load()
  }

  /** Replace or remove the token for one authenticated mobile device. */
  setToken(deviceId: string, registrationId: string | undefined): void {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(deviceId)) throw new TypeError('invalid Xiaomi push device ID')
    if (registrationId !== undefined && (registrationId.length < 16 || registrationId.length > 512
      || /[\u0000-\u0020\u007f]/.test(registrationId))) throw new TypeError('invalid Xiaomi registration ID')
    const previous = this.tokens.get(deviceId)
    if (registrationId === undefined) this.tokens.delete(deviceId)
    else this.tokens.set(deviceId, registrationId)
    try { this.persist() } catch (error) {
      if (previous === undefined) this.tokens.delete(deviceId)
      else this.tokens.set(deviceId, previous)
      throw error
    }
  }

  /** Remove persisted tokens for devices that are no longer configured as mobile hosts. */
  retainDevices(deviceIds: ReadonlySet<string>): void {
    let changed = false
    for (const deviceId of this.tokens.keys()) {
      if (!deviceIds.has(deviceId)) {
        this.tokens.delete(deviceId)
        changed = true
      }
    }
    if (changed) this.persist()
  }

  /** Submit a reminder without changing delivery state when no token/provider is available. */
  async remind(deviceId: string, deliveryId: string): Promise<void> {
    const registrationId = this.tokens.get(deviceId)
    if (registrationId === undefined) return
    const deepLink = `dshremoteexec://deliveries/${encodeURIComponent(deliveryId)}`
    const payload = JSON.stringify({ deliveryId, deepLink })
    try {
      const response = await fetch('https://api.xmpush.xiaomi.com/v3/message/regid', {
        method: 'POST',
        headers: {
          Authorization: `key=${this.options.appSecret}`,
          'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
        },
        body: new URLSearchParams({
          registration_id: registrationId,
          restricted_package_name: this.options.packageName,
          title: '有新的交付任务',
          description: '打开应用查看待处理任务',
          payload,
          'extra.notify_effect': '1',
        }),
        signal: AbortSignal.timeout(10_000),
      })
      const result: unknown = await response.json()
      if (!response.ok || !isRecord(result) || result.code !== 0) {
        throw new Error(`MiPush rejected reminder (HTTP ${response.status})`)
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'MiPush request failed'
      this.options.onFailure?.(deviceId, deliveryId, reason.slice(0, 256))
    }
  }

  private load(): void {
    if (!existsSync(this.options.tokenFile)) return
    const parsed: unknown = JSON.parse(readFileSync(this.options.tokenFile, 'utf8'))
    if (!isRecord(parsed) || !isRecord(parsed.tokens)) throw new Error('Xiaomi token file is invalid')
    for (const [deviceId, token] of Object.entries(parsed.tokens)) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(deviceId)
        || typeof token !== 'string' || token.length < 16 || token.length > 512) throw new Error('Xiaomi token file contains an invalid token')
      this.tokens.set(deviceId, token)
    }
  }

  private persist(): void {
    const temporary = `${this.options.tokenFile}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
    try {
      const document: XiaomiTokenFile = { tokens: Object.fromEntries(this.tokens) }
      writeFileSync(temporary, `${JSON.stringify(document)}\n`, { flag: 'wx', mode: 0o600 })
      renameSync(temporary, this.options.tokenFile)
      chmodSync(this.options.tokenFile, 0o600)
    } catch (error) {
      rmSync(temporary, { force: true })
      throw error
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
