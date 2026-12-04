import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { RemoteHub } from '../src/cloud/hub.ts'

const TOKEN = 'delivery-mobile-0123456789abcdef0123456789'
const OTHER_TOKEN = 'delivery-other-phone-0123456789abcdef012345'
const PORT = 7828
const directory = mkdtempSync(join(tmpdir(), 'dsh-delivery-http-'))

afterEach(() => { rmSync(directory, { recursive: true, force: true }) })

describe('authenticated mobile artifact delivery', () => {
  it('lists, claims, downloads once, and records verified device outcomes', async () => {
    const hub = new RemoteHub({
      port: PORT,
      devices: [
        { id: 'phone-main', name: 'Phone', token: TOKEN, hostRole: 'mobile' },
        { id: 'phone-other', name: 'Other phone', token: OTHER_TOKEN, hostRole: 'mobile' },
      ],
      authorization: { environmentGrants: [{
        id: 'delivery-grant', deviceId: 'phone-main', provider: 'artifact.producer', capability: 'artifact.deliver',
        taskId: 'task-1', mode: 'always', expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }] },
      delivery: { directory, maxArtifactBytes: 1_024, maxStoredBytes: 4_096, retentionDays: 30, grantTtlMs: 30_000 },
    })
    try {
      await new Promise(resolve => setTimeout(resolve, 50))
      const created = hub.createDelivery({
        targetDeviceId: 'phone-main', taskId: 'task-1', stepId: 'step-1',
        provider: 'artifact.producer', capability: 'artifact.deliver',
        displayName: 'preview.png', mediaType: 'image/png', bytes: Buffer.from('image bytes'),
        expiresAt: new Date(Date.now() + 50_000).toISOString(),
      })
      const headers = { authorization: `Bearer ${TOKEN}` }
      const listed = await fetch(`http://127.0.0.1:${PORT}/api/v1/deliveries`, { headers })
      expect(listed.status).toBe(200)
      expect(await listed.json()).toMatchObject({ deliveries: [{ id: created.id, state: 'pending' }] })

      const wrongDeviceClaim = await fetch(`http://127.0.0.1:${PORT}/api/v1/deliveries/${created.id}/claim`, {
        method: 'POST', headers: { authorization: `Bearer ${OTHER_TOKEN}` },
      })
      expect(wrongDeviceClaim.status).toBe(403)

      const claim = await fetch(`http://127.0.0.1:${PORT}/api/v1/deliveries/${created.id}/claim`, { method: 'POST', headers })
      expect(claim.status).toBe(200)
      const claimed = await claim.json() as { delivery: { state: string; artifact: { sha256: string } }; downloadGrant: string }
      expect(claimed.delivery.state).toBe('claimed')
      expect(claimed.delivery.artifact.sha256).toMatch(/^[0-9a-f]{64}$/)

      const download = await fetch(`http://127.0.0.1:${PORT}/api/v1/artifacts/${created.id}`, {
        headers: { ...headers, 'x-dsh-artifact-grant': claimed.downloadGrant },
      })
      expect(download.status).toBe(200)
      expect(Buffer.from(await download.arrayBuffer())).toEqual(Buffer.from('image bytes'))
      const replay = await fetch(`http://127.0.0.1:${PORT}/api/v1/artifacts/${created.id}`, {
        headers: { ...headers, 'x-dsh-artifact-grant': claimed.downloadGrant },
      })
      expect(replay.status).toBe(403)

      const received = await fetch(`http://127.0.0.1:${PORT}/api/v1/deliveries/${created.id}/state`, {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ state: 'downloaded' }),
      })
      expect(received.status).toBe(200)
      const completed = await fetch(`http://127.0.0.1:${PORT}/api/v1/deliveries/${created.id}/state`, {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ state: 'completed', result: 'preview opened' }),
      })
      expect(completed.status).toBe(200)
    } finally {
      hub.close()
    }
  })

  it('rejects task claim after authorization revision changes', async () => {
    const hub = new RemoteHub({
      port: PORT + 1,
      devices: [{ id: 'phone-main', name: 'Phone', token: TOKEN, hostRole: 'mobile' }],
      authorization: { environmentGrants: [{
        id: 'delivery-grant', deviceId: 'phone-main', provider: 'artifact.producer', capability: 'artifact.deliver',
        taskId: 'task-1', mode: 'always', expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }] },
      delivery: { directory: join(directory, 'revocation'), maxArtifactBytes: 1_024, maxStoredBytes: 4_096, retentionDays: 30, grantTtlMs: 30_000 },
    })
    try {
      await new Promise(resolve => setTimeout(resolve, 50))
      const created = hub.createDelivery({
        targetDeviceId: 'phone-main', taskId: 'task-1', stepId: 'step-1', provider: 'artifact.producer', capability: 'artifact.deliver',
        displayName: 'preview.png', mediaType: 'image/png', bytes: Buffer.from('image bytes'),
        expiresAt: new Date(Date.now() + 50_000).toISOString(),
      })
      hub.updateAuthorization(0, [], [])
      const claim = await fetch(`http://127.0.0.1:${PORT + 1}/api/v1/deliveries/${created.id}/claim`, {
        method: 'POST', headers: { authorization: `Bearer ${TOKEN}` },
      })
      expect(claim.status).toBe(403)
    } finally {
      hub.close()
    }
  })

  it('keeps existing deliveries readable and cancellable when new delivery creation is disabled', async () => {
    const common = {
      port: PORT,
      devices: [{ id: 'phone-main', name: 'Phone', token: TOKEN, hostRole: 'mobile' as const }],
      authorization: { environmentGrants: [{
        id: 'delivery-grant', deviceId: 'phone-main', provider: 'artifact.producer', capability: 'artifact.deliver',
        taskId: 'task-rollback', mode: 'always' as const, expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }] },
      delivery: { directory, maxArtifactBytes: 1_024, maxStoredBytes: 4_096, retentionDays: 30, grantTtlMs: 30_000 },
    }
    const firstHub = new RemoteHub(common)
    const created = firstHub.createDelivery({
      targetDeviceId: 'phone-main', taskId: 'task-rollback', stepId: 'step-1',
      provider: 'artifact.producer', capability: 'artifact.deliver', displayName: 'preview.png',
      mediaType: 'image/png', bytes: Buffer.from('image bytes'), expiresAt: new Date(Date.now() + 50_000).toISOString(),
    })
    firstHub.close()

    const hub = new RemoteHub({ ...common, delivery: { ...common.delivery, createEnabled: false } })
    try {
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(() => hub.createDelivery({
        targetDeviceId: 'phone-main', taskId: 'task-rollback', stepId: 'step-2',
        provider: 'artifact.producer', capability: 'artifact.deliver', displayName: 'second.png',
        mediaType: 'image/png', bytes: Buffer.from('second'), expiresAt: new Date(Date.now() + 50_000).toISOString(),
      })).toThrow('artifact delivery creation is disabled')
      const listed = await fetch(`http://127.0.0.1:${PORT}/api/v1/deliveries`, { headers: { authorization: `Bearer ${TOKEN}` } })
      expect(await listed.json()).toMatchObject({ deliveries: [{ id: created.id, state: 'pending' }] })
      expect(hub.cancelDelivery(created.id).state).toBe('cancelled')
    } finally { hub.close() }
  })

  it('keeps delivery pending when UnifiedPush is not configured', async () => {
    const port = PORT + 2
    const hub = new RemoteHub({
      port,
      devices: [{ id: 'phone-main', name: 'Phone', token: TOKEN, hostRole: 'mobile' }],
      authorization: { environmentGrants: [{
        id: 'delivery-grant', deviceId: 'phone-main', provider: 'artifact.producer', capability: 'artifact.deliver',
        taskId: 'task-push', mode: 'always', expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }] },
      delivery: {
        directory: join(directory, 'no-push'), maxArtifactBytes: 1_024, maxStoredBytes: 4_096,
        retentionDays: 30, grantTtlMs: 30_000,
      },
    })
    try {
      await new Promise(resolve => setTimeout(resolve, 50))
      const registration = await fetch(`http://127.0.0.1:${port}/api/v1/devices/push-registration`, {
        method: 'PUT', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: '{}',
      })
      expect(registration.status).toBe(503)
      const created = hub.createDelivery({
        targetDeviceId: 'phone-main', taskId: 'task-push', stepId: 'step-1', provider: 'artifact.producer',
        capability: 'artifact.deliver', displayName: 'private-build.apk', mediaType: 'application/vnd.android.package-archive',
        bytes: Buffer.from('apk'), expiresAt: new Date(Date.now() + 50_000).toISOString(),
      })
      const pending = await fetch(`http://127.0.0.1:${port}/api/v1/deliveries`, { headers: { authorization: `Bearer ${TOKEN}` } })
      expect(await pending.json()).toMatchObject({ deliveries: [{ id: created.id, state: 'pending' }] })
    } finally {
      hub.close()
    }
  })
})
