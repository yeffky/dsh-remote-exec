import { describe, expect, it } from 'vitest'
import { RemoteHub } from '../src/cloud/hub.ts'
import { startWindowsAgent } from '../src/daemon/windows-agent.ts'

const TOKEN = 'windows-agent-0123456789abcdef0123456789'
const PORT = 7830

describe.skipIf(process.platform !== 'win32')('Windows typed execution Agent', () => {
  it('connects as typed-only and invokes a declared local operation without Shell fields', async () => {
    const hub = new RemoteHub({
      port: PORT,
      devices: [{ id: 'windows-main', name: 'Windows desktop', token: TOKEN, hostRole: 'typed' }],
      authorization: { environmentGrants: [{
        id: 'windows-env-grant', deviceId: 'windows-main', provider: 'dsh.windows.local', capability: 'environment.info',
        taskId: 'task-windows', mode: 'always', expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }] },
    })
    const stop = await startWindowsAgent({
      endpoint: `ws://127.0.0.1:${PORT}`,
      deviceId: 'windows-main',
      token: TOKEN,
      refreshIntervalMs: 30_000,
      providers: [],
    })
    try {
      await waitFor(() => hub.listDevices().some(device => device.id === 'windows-main'))
      const capability = hub.listCapabilities('windows-main').find(item => item.capability === 'environment.info')!
      expect(hub.listDevices()[0]).toMatchObject({ hostRole: 'typed', platform: 'win32' })
      expect(hub.listDevices()[0]).not.toHaveProperty('sandbox')
      const result = await hub.invokeEnvironment({
        deviceId: 'windows-main', invocationId: 'windows-invoke-1', taskId: 'task-windows', stepId: 'step-windows',
        provider: capability.provider, capability: capability.capability, capabilityVersion: capability.version,
        operation: 'system.describe', operationVersion: '1', snapshotId: capability.snapshotId,
        idempotencyKey: 'windows-task-step', expiresAt: new Date(Date.now() + 5_000).toISOString(),
        limits: { timeoutMs: 4_000, maxInputBytes: 1_024, maxOutputBytes: 4_096 }, input: {},
      })
      expect(result.output).toMatchObject({ platform: 'win32' })
    } finally {
      await stop()
      hub.close()
    }
  }, 15_000)
})

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50))
  if (!predicate()) throw new Error('Windows Agent did not become ready')
}
