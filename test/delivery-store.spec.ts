import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DeliveryStore } from '../src/cloud/delivery-store.ts'

const directories: string[] = []

function makeStore() {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-delivery-store-'))
  directories.push(directory)
  return { directory, store: new DeliveryStore({ directory, maxArtifactBytes: 1_024, maxStoredBytes: 4_096, retentionDays: 30 }) }
}

function input(overrides: Partial<Parameters<DeliveryStore['create']>[0]> = {}) {
  return {
    targetDeviceId: 'phone-main', taskId: 'task-1', stepId: 'step-1',
    authorization: { provider: 'artifact.producer', capability: 'artifact.deliver', grantId: 'grant-1', revision: 0 },
    displayName: 'preview.png', mediaType: 'image/png', bytes: Buffer.from('verified image'),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    ...overrides,
  }
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe('DeliveryStore', () => {
  it('persists records and bytes and verifies the digest after restart', () => {
    const { directory, store } = makeStore()
    const created = store.create(input())
    const reopened = new DeliveryStore({ directory, maxArtifactBytes: 1_024, maxStoredBytes: 4_096, retentionDays: 30 })
    expect(reopened.get(created.id)).toMatchObject({ state: 'pending', artifact: { byteLength: 14 } })
    expect(reopened.readBytes(created.id)).toEqual(Buffer.from('verified image'))
    const persisted = JSON.parse(readFileSync(join(directory, 'deliveries.json'), 'utf8')) as unknown[]
    expect(JSON.stringify(persisted)).not.toContain('verified image')
  })

  it('rejects oversized files and storage capacity exhaustion', () => {
    const { directory } = makeStore()
    const store = new DeliveryStore({ directory, maxArtifactBytes: 1_024, maxStoredBytes: 1_024, retentionDays: 30 })
    expect(() => store.create(input({ bytes: Buffer.alloc(1_025) }))).toThrow(/size/)
    store.create(input({ bytes: Buffer.alloc(900) }))
    expect(() => store.create(input({ bytes: Buffer.alloc(900) }))).toThrow(/capacity/)
  })

  it('does not allow a terminal delivery to be reopened', () => {
    const { store } = makeStore()
    const created = store.create(input())
    store.transition(created.id, 'claimed')
    store.transition(created.id, 'downloaded')
    store.transition(created.id, 'completed')
    expect(() => store.transition(created.id, 'claimed')).toThrow(/terminal/)
  })

  it('sanitizes artifact names before exposing them', () => {
    const { store } = makeStore()
    const created = store.create(input({ displayName: '..\\secret\\photo.png' }))
    expect(created.artifact.displayName).toBe('.._secret_photo.png')
  })
})
