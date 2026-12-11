import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { RemoteHub } from '../src/cloud/hub.ts'
import { RemoteShellExecutor } from '../src/cloud/shell-remote.ts'
import { ExecutionAuthorizationError } from '../src/cloud/execution-policy.ts'
import { Events, Methods, PROTOCOL_VERSION, event, result } from '../src/shared/protocol.ts'

const PORT = 7821
const DEVICES = [
  { id: 'route-wsl', name: 'WSL', token: 'route-wsl-token-0123456789abcdef', workRoot: '/work/wsl' },
  { id: 'route-windows', name: 'Windows', token: 'route-windows-token-0123456789ab', workRoot: '/work/windows' },
] as const
const calls: string[] = []
const authorizedDevices: string[] = []
const audit: Array<{ event: string; deviceId: string; decision?: string; command?: string }> = []
const ticketTargets = new Map([['worker-ticket-123', 'route-windows']])

let hub: RemoteHub
let shell: RemoteShellExecutor
const daemons: WebSocket[] = []

const sleep = async (ms: number): Promise<void> => await new Promise(resolve => setTimeout(resolve, ms))

async function connectDevice(device: (typeof DEVICES)[number]): Promise<void> {
  const socket = new WebSocket(`ws://127.0.0.1:${PORT}`, { headers: { authorization: `Bearer ${device.token}` } })
  daemons.push(socket)
  await new Promise<void>((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', reject)
  })
  socket.on('message', raw => {
    let message: Record<string, unknown>
    try { message = JSON.parse(String(raw)) as Record<string, unknown> } catch { return }
    const method = message.method
    const id = message.id
    const params = message.params as Record<string, unknown> | undefined
    if (typeof method !== 'string' || typeof id !== 'number' || params === undefined) return
    if (method === Methods.ShellExec) {
      calls.push(device.id)
      const spawnId = String(params.spawnId)
      socket.send(JSON.stringify(result(id)))
      socket.send(JSON.stringify(event(Events.Spawned, { spawnId, pid: 1 })))
      socket.send(JSON.stringify(event(Events.Output, {
        spawnId, stream: 'stdout', offset: 0, data: Buffer.from(device.id).toString('base64'),
      })))
      socket.send(JSON.stringify(event(Events.Exit, { spawnId, exitCode: 0, signal: null })))
    }
  })
  socket.send(JSON.stringify(event(Events.Ready, {
    protocolVersion: 4,
    deviceId: device.id,
    hostRole: 'shell',
    platform: 'linux',
    pid: 1,
    workRoot: device.workRoot,
    sandbox: { mode: 'bubblewrap', available: true, capabilities: ['filesystem-write'] },
  })))
}

beforeAll(async () => {
  hub = new RemoteHub({ port: PORT, compatibilityMode: 'shell-only', devices: DEVICES })
  await sleep(100)
  await Promise.all(DEVICES.map(connectDevice))
  const deadline = Date.now() + 5_000
  while (hub.listDevices().length < 2 && Date.now() < deadline) await sleep(25)
  if (hub.listDevices().length !== 2) throw new Error('测试 shell peers 未能完成 Hub ready 握手')
  shell = new RemoteShellExecutor(hub, {
    executionDeviceForSession: sessionId => ticketTargets.get(sessionId),
    authorize: async request => {
      authorizedDevices.push(request.deviceId)
      return { kind: 'grant', policy: 'always', reference: `test-${request.deviceId}`, revision: 0 }
    },
    audit: entry => audit.push({ event: entry.event, deviceId: entry.deviceId, decision: entry.decision, command: entry.command }),
  })
}, 10_000)

afterAll(async () => {
  shell?.dispose()
  for (const daemon of daemons) daemon.close()
  await sleep(50)
  hub?.close()
})

describe('多设备 Shell 路由', () => {
  it('由受信任 Ticket Session 绑定覆盖请求里可伪造的目标字段', async () => {
    calls.length = 0; authorizedDevices.length = 0
    const spec = shell.resolve({ command: 'hostname', workdir: '/work/ticket-123', dshEnv: {
      DSH_SESSION_ID: 'worker-ticket-123', DSH_EXECUTION_DEVICE_ID: 'route-wsl',
    } })
    expect(spec.dshEnv?.DSH_EXECUTION_DEVICE_ID).toBe('route-windows')
    // Workspace initialization uses a separate RPC; this routing test isolates the resolved managed target.
    const execution = await shell.execute({ ...spec, dshEnv: { DSH_EXECUTION_DEVICE_ID: spec.dshEnv!.DSH_EXECUTION_DEVICE_ID! } })
    const output = await execution.result()
    expect({ stdout: output.stdout.text, stderr: output.stderr.text, exitCode: output.exitCode }).toEqual({ stdout: 'route-windows', stderr: '', exitCode: 0 })
    expect(calls).toEqual(['route-windows'])
    expect(authorizedDevices).toEqual(['route-windows'])
  })

  it('把命令、授权和审计绑定到 Router 指定的设备', async () => {
    calls.length = 0; authorizedDevices.length = 0
    const execution = await shell.execute(shell.resolve({
      command: 'echo ACCESS_TOKEN=route-secret-value',
      dshEnv: { DSH_EXECUTION_DEVICE_ID: 'route-windows' },
    }))
    const output = await execution.result()

    expect(output.exitCode).toBe(0)
    expect(output.stdout.text).toBe('route-windows')
    expect(calls).toEqual(['route-windows'])
    expect(authorizedDevices).toEqual(['route-windows'])
    expect(audit).toContainEqual(expect.objectContaining({ event: 'decision', deviceId: 'route-windows' }))
    expect(audit).toContainEqual(expect.objectContaining({ event: 'finished', deviceId: 'route-windows' }))
    expect(JSON.stringify(audit)).not.toContain('route-secret-value')
    expect(audit.some(entry => entry.command?.includes('[REDACTED]'))).toBe(true)
  })

  it('另一设备的 grant 不会授权 Hub 实际解析出的目标设备', async () => {
    const before = calls.length
    const policyShell = new RemoteShellExecutor(hub, {
      authorize: async request => {
        const onlyGrant = { deviceId: 'route-wsl', repository: 'team/repo', capabilities: ['workspace-read', 'workspace-write', 'process'] }
        if (onlyGrant.deviceId !== request.deviceId) {
          throw new ExecutionAuthorizationError('no grant matches the authenticated execution device', 'ask')
        }
        return { kind: 'grant', policy: 'always', reference: 'wsl-only-grant', revision: 1 }
      },
      audit: entry => audit.push({ event: entry.event, deviceId: entry.deviceId, decision: entry.decision, command: entry.command }),
    })
    const execution = await policyShell.execute(policyShell.resolve({
      command: 'hostname',
      dshEnv: { DSH_EXECUTION_DEVICE_ID: 'route-windows' },
    }))
    const output = await execution.result()
    policyShell.dispose()

    expect(output.exitCode).toBe(126)
    expect(output.stderr.text).toContain('no grant matches')
    expect(calls).toHaveLength(before)
    expect(audit).toContainEqual(expect.objectContaining({ event: 'decision', deviceId: 'route-windows', decision: 'denied' }))
  })

  it('多台设备在线但没有目标时拒绝执行，不按连接顺序选择', async () => {
    const before = calls.length
    const beforeAudit = audit.length
    const execution = await shell.execute(shell.resolve({ command: 'hostname' }))
    const output = await execution.result()

    expect(output.exitCode).toBe(126)
    expect(output.stderr.text).toContain('必须指定目标 deviceId')
    expect(calls).toHaveLength(before)
    expect(audit).toHaveLength(beforeAudit)
  })

  it('目标设备离线时失败，不回退到其他在线设备', async () => {
    const before = calls.length
    const execution = await shell.execute(shell.resolve({
      command: 'hostname',
      dshEnv: { DSH_EXECUTION_DEVICE_ID: 'route-offline' },
    }))
    const output = await execution.result()

    expect(output.exitCode).toBe(126)
    expect(output.stderr.text).toContain('route-offline')
    expect(calls).toHaveLength(before)
  })
})
