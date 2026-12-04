import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { XiaomiPushAdapter } from '../src/cloud/xiaomi-push.ts'

let directory: string
let tokenFile: string
const originalFetch = globalThis.fetch

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'dsh-xiaomi-push-'))
  tokenFile = join(directory, 'tokens.json')
})

afterEach(() => {
  globalThis.fetch = originalFetch
  rmSync(directory, { recursive: true, force: true })
})

describe('Xiaomi MiPush reminders', () => {
  it('persists the refreshed registration ID and sends only an opaque delivery reference', async () => {
    const fetch = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => Response.json({ code: 0 }))
    globalThis.fetch = fetch
    const adapter = new XiaomiPushAdapter({ appSecret: 'server-secret', packageName: 'dev.dsh.mobile', tokenFile })
    adapter.setToken('phone-main', 'registration-token-0123456789')
    await adapter.remind('phone-main', '7d31b8e0-e7c3-4fa1-bde6-11295a69992d')

    expect(JSON.parse(readFileSync(tokenFile, 'utf8'))).toEqual({ tokens: { 'phone-main': 'registration-token-0123456789' } })
    const init = fetch.mock.calls[0]![1]!
    expect(init.headers).toMatchObject({ Authorization: 'key=server-secret' })
    const form = new URLSearchParams(String(init.body))
    expect(form.get('restricted_package_name')).toBe('dev.dsh.mobile')
    expect(JSON.parse(form.get('payload')!)).toEqual({
      deliveryId: '7d31b8e0-e7c3-4fa1-bde6-11295a69992d',
      deepLink: 'dshremoteexec://deliveries/7d31b8e0-e7c3-4fa1-bde6-11295a69992d',
    })
    expect(form.get('description')).not.toContain('private.apk')
  })

  it('keeps push-provider failure best effort and reports a sanitized outcome', async () => {
    globalThis.fetch = vi.fn(async () => Response.json({ code: 401, description: 'rejected' }))
    const onFailure = vi.fn()
    const adapter = new XiaomiPushAdapter({ appSecret: 'server-secret', packageName: 'dev.dsh.mobile', tokenFile, onFailure })
    adapter.setToken('phone-main', 'registration-token-0123456789')
    await expect(adapter.remind('phone-main', '7d31b8e0-e7c3-4fa1-bde6-11295a69992d')).resolves.toBeUndefined()
    expect(onFailure).toHaveBeenCalledWith('phone-main', '7d31b8e0-e7c3-4fa1-bde6-11295a69992d', 'MiPush rejected reminder (HTTP 200)')
    expect(JSON.parse(readFileSync(tokenFile, 'utf8')).tokens['phone-main']).toBe('registration-token-0123456789')
  })
})
