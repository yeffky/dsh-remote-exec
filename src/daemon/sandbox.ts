/** Operating-system command confinement for the remote execution daemon. */
import { constants } from 'node:fs'
import { access, lstat, realpath } from 'node:fs/promises'
import { promisify } from 'node:util'
import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { isIP } from 'node:net'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { domainToASCII } from 'node:url'

const execFileAsync = promisify(execFile)
const SUPERAGENT_WORKSPACE_ENV = new Set([
  'DSH_SUPERAGENT_DIR', 'DSH_SUPERAGENT_GITHUB_REPOSITORY', 'DSH_SUPERAGENT_GITHUB_NUMBER',
  'DSH_SUPERAGENT_GITHUB_PR_HEAD', 'DSH_SUPERAGENT_NAME', 'DSH_SUPERAGENT_TICKET',
])
const NEVER_EXPOSE_READ_ONLY_ROOTS = ['/home', '/root', '/mnt', '/media', '/run', '/tmp', '/dev', '/proc', '/sys']

/** Linux namespace sandbox selection. */
export type SandboxMode = 'bubblewrap' | 'off'

/** Daemon-local sandbox settings; cloud requests cannot change these values. */
export interface SandboxConfig {
  readonly mode: SandboxMode
  readonly workspaceRoot: string
  readonly bwrapPath: string
  readonly commandPath: string
  readonly envAllowlist: ReadonlySet<string>
  readonly readOnlyPaths: readonly string[]
  readonly denyReadPaths: readonly string[]
  readonly denyWritePaths: readonly string[]
  readonly networkAllowedDomains: readonly string[]
  readonly networkAllowPrivate: boolean
  readonly networkBridgeSocket?: string
}

/** Result of probing whether the configured sandbox can enforce its limits. */
export interface SandboxStatus {
  readonly mode: SandboxMode
  readonly available: boolean
  readonly reason?: string
  readonly capabilities: readonly string[]
}

/** Settings needed to launch one Bash process. */
export interface BashLaunch {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  /** Writable directory for this request; defaults to cwd. */
  readonly workspaceRoot?: string
  readonly env: Readonly<Record<string, string>>
  readonly config: SandboxConfig
  /** Cloud authorization for this request; local target limits still apply. */
  readonly allowNetwork?: boolean
  /** Stable execution id used to bind proxy requests to this authorized Shell call. */
  readonly networkScopeId?: string
}

/** Probe namespace and mount support before accepting remote work. */
export async function probeSandbox(config: SandboxConfig): Promise<SandboxStatus> {
  if (config.mode === 'off') {
    return { mode: 'off', available: true, reason: 'sandbox explicitly disabled', capabilities: [] }
  }
  if (process.platform !== 'linux') {
    return { mode: config.mode, available: false, reason: 'bubblewrap sandbox requires Linux', capabilities: [] }
  }
  try {
    await access(config.bwrapPath, constants.X_OK)
    for (const pattern of config.networkAllowedDomains) {
      const suffix = domainToASCII(pattern.startsWith('*.') ? pattern.slice(2) : pattern)
      if (suffix === '' || suffix.length > 253 || isIP(suffix) !== 0
        || !suffix.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
        throw new Error(`invalid network allowlist domain: ${pattern}`)
      }
    }
    for (const path of config.readOnlyPaths) await access(path, constants.R_OK)
    const configuredWorkspaceRoot = await realpath(config.workspaceRoot)
    if (['/', '/home', '/root'].includes(configuredWorkspaceRoot)) {
      throw new Error(`workspace root must be a dedicated directory, not ${configuredWorkspaceRoot}`)
    }
    if (config.networkAllowedDomains.length > 0) {
      if (config.networkBridgeSocket === undefined) throw new Error('network allowlist requires the daemon network bridge')
      await access(config.networkBridgeSocket, constants.R_OK | constants.W_OK)
    }
    for (const path of config.denyWritePaths) {
      if (!isAbsolute(path) || path.includes('\0')) throw new Error(`invalid deny-write path: ${path}`)
      const info = await lstat(path)
      if (info.isSymbolicLink()) throw new Error(`deny-write path must not be a symlink: ${path}`)
      const canonical = await realpath(path)
      if (!inside(configuredWorkspaceRoot, canonical)) {
        throw new Error(`deny-write path must be inside the configured workspace root: ${path}`)
      }
    }
    const root = await realpath(process.cwd())
    const runtime = config.networkAllowedDomains.length > 0 ? await realpath(process.execPath) : undefined
    const args = await bubblewrapArgs(config, root, root,
      runtime === undefined ? ['/usr/bin/true'] : [runtime, '--version'], {}, true, runtime)
    await execFileAsync(config.bwrapPath, args, { timeout: 5_000, windowsHide: true })
    return {
      mode: config.mode,
      available: true,
      capabilities: [
        'workspace-write', 'sensitive-path-deny', 'write-path-deny', 'environment-scrub', 'process-isolation',
        'network-deny',
        ...(config.networkAllowedDomains.length > 0 ? ['network-proxy'] : []),
      ],
    }
  } catch (error) {
    return {
      mode: config.mode,
      available: false,
      reason: error instanceof Error ? error.message : String(error),
      capabilities: [],
    }
  }
}

/** Start Bash under the configured OS sandbox, or explicit legacy mode. */
export async function spawnBash(launch: BashLaunch): Promise<ChildProcess> {
  const cwd = await realpath(launch.cwd)
  const config = launch.allowNetwork === true
    ? launch.config
    : { ...launch.config, networkAllowedDomains: [] }
  const allowedRoot = await realpath(config.workspaceRoot)
  const workspaceRoot = await realpath(launch.workspaceRoot ?? cwd)
  if (!inside(allowedRoot, workspaceRoot) || !inside(workspaceRoot, cwd)) {
    throw new Error('working directory or writable workspace escapes the configured workspace root')
  }
  const env = filteredEnvironment(config, launch.env)
  if (config.mode === 'off') {
    return spawn(launch.command, [...launch.args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
  }
  if (launch.allowNetwork === true && config.networkAllowedDomains.length > 0 && launch.networkScopeId === undefined) {
    throw new Error('network-enabled command requires an execution scope id')
  }
  const runtime = config.networkAllowedDomains.length > 0 ? await realpath(process.execPath) : undefined
  const command = runtime !== undefined
    ? [runtime, '-e', NETWORK_PROXY_RUNNER, config.networkBridgeSocket!, launch.networkScopeId ?? '', launch.command, ...launch.args]
    : [launch.command, ...launch.args]
  const args = await bubblewrapArgs(config, workspaceRoot, cwd, command, env, false, runtime)
  const options: SpawnOptions = { cwd: '/', env: {}, stdio: ['pipe', 'pipe', 'pipe'] }
  return spawn(config.bwrapPath, args, options)
}

/** Build a minimal read-only root with one writable workspace mount. */
async function bubblewrapArgs(config: SandboxConfig, workspaceRoot: string, cwd: string,
  command: readonly string[], env: Readonly<Record<string, string>>, probe: boolean,
  runtimePath: string | undefined): Promise<string[]> {
  const userId = process.getuid?.()
  const groupId = process.getgid?.()
  if (userId === undefined || groupId === undefined) throw new Error('sandbox requires a POSIX user and group id')
  const args = [
    '--die-with-parent', '--new-session',
    '--unshare-user', '--uid', String(userId), '--gid', String(groupId), '--cap-drop', 'ALL',
    '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-net',
    '--dir', '/usr', '--ro-bind', '/usr', '/usr',
    '--dir', '/etc', '--ro-bind', '/etc', '/etc',
    '--symlink', 'usr/bin', '/bin',
    '--symlink', 'usr/sbin', '/sbin',
    '--symlink', 'usr/lib', '/lib',
    '--symlink', 'usr/lib64', '/lib64',
    '--dev', '/dev', '--proc', '/proc',
    '--tmpfs', '/tmp', '--chmod', '1777', '/tmp', '--tmpfs', '/run', '--tmpfs', '/home', '--tmpfs', '/root', '--tmpfs', '/mnt',
    '--dir', '/workspace',
  ]
  const createdMountParents = new Set(['/', '/usr', '/etc', '/dev', '/proc', '/tmp', '/run', '/home', '/root', '/mnt', '/workspace', '/bin', '/sbin', '/lib', '/lib64'])
  const denyReadCanonical: string[] = []

  if (!probe) args.push('--bind', workspaceRoot, '/workspace')
  if (config.networkAllowedDomains.length > 0) {
    const bridge = config.networkBridgeSocket
    if (bridge === undefined) throw new Error('network allowlist requires the daemon network bridge')
    if (runtimePath === undefined) throw new Error('network proxy requires a canonical Node.js runtime path')
    args.push('--ro-bind', bridge, '/run/dsh-network-bridge.sock')
    if (!inside('/usr', runtimePath)) {
      addDestinationParents(args, runtimePath, createdMountParents)
      args.push('--ro-bind', runtimePath, runtimePath)
    }
  }
  for (const path of ['/etc/ssh', '/etc/ssl/private', '/etc/sudoers.d']) {
    if (await exists(path)) args.push('--tmpfs', path)
  }
  for (const path of ['/etc/shadow', '/etc/gshadow', '/etc/sudoers']) {
    if (await exists(path)) args.push('--ro-bind', '/dev/null', path)
  }
  for (const path of config.readOnlyPaths) {
    const canonical = await realpath(path)
    if (canonical === '/' || NEVER_EXPOSE_READ_ONLY_ROOTS.some(root => inside(root, canonical))) {
      throw new Error(`read-only mount would expose a protected host path: ${canonical}`)
    }
    if (inside('/usr', canonical) || inside('/etc', canonical)) continue
    if (!probe && (inside(workspaceRoot, canonical) || inside(canonical, workspaceRoot))) {
      throw new Error(`read-only path overlaps the writable workspace: ${canonical}`)
    }
    addDestinationParents(args, canonical, createdMountParents)
    if (!(await lstat(canonical)).isDirectory()) throw new Error(`read-only mount must be a directory: ${canonical}`)
    args.push('--dir', canonical)
    args.push('--ro-bind', canonical, canonical)
  }
  for (const path of config.denyReadPaths) {
    if (!isAbsolute(path) || path.includes('\0')) throw new Error(`invalid deny-read path: ${path}`)
    if (!await exists(path)) continue
    const info = await lstat(path)
    if (info.isSymbolicLink()) throw new Error(`deny-read path must not be a symlink: ${path}`)
    const canonical = await realpath(path)
    denyReadCanonical.push(canonical)
    const mountPath = !probe && inside(workspaceRoot, canonical)
      ? resolve('/workspace', relative(workspaceRoot, canonical))
      : path
    addDestinationParents(args, mountPath, createdMountParents)
    args.push(info.isDirectory() ? '--tmpfs' : '--ro-bind', ...(info.isDirectory() ? [mountPath] : ['/dev/null', mountPath]))
  }
  for (const path of config.denyWritePaths) {
    const info = await lstat(path)
    if (info.isSymbolicLink()) throw new Error(`deny-write path must not be a symlink: ${path}`)
    const canonical = await realpath(path)
    if (denyReadCanonical.some(denied => inside(denied, canonical) || inside(canonical, denied))) {
      throw new Error(`deny-write path overlaps a deny-read path: ${canonical}`)
    }
    if (probe || !inside(workspaceRoot, canonical)) continue
    const mountPath = resolve('/workspace', relative(workspaceRoot, canonical))
    args.push('--ro-bind', canonical, mountPath)
  }
  args.push('--chdir', probe ? '/usr' : resolve('/workspace', relative(workspaceRoot, cwd)), '--clearenv')
  for (const [key, value] of Object.entries(env)) args.push('--setenv', key, value)
  args.push('--', ...command)
  return args
}

/** Start one loopback-only HTTPS CONNECT proxy inside the same network namespace as Bash. */
const NETWORK_PROXY_RUNNER = String.raw`
const http = require('node:http')
const net = require('node:net')
const { spawn } = require('node:child_process')
const [bridgePath, spawnId, command, ...args] = process.argv.slice(1)
const proxy = http.createServer()
const clients = new Set()
proxy.on('request', (_request, response) => { response.writeHead(405); response.end('HTTPS CONNECT only') })
proxy.on('connect', (request, client, head) => {
  clients.add(client)
  client.once('close', () => clients.delete(client))
  const match = /^([a-z0-9.-]+):443$/i.exec(request.url || '')
  if (!match || match[1].includes('..')) {
    client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
    return
  }
  const bridge = net.createConnection(bridgePath)
  let response = Buffer.alloc(0)
  let acknowledged = false
  const fail = () => { if (!client.destroyed) client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'); bridge.destroy() }
  bridge.once('connect', () => bridge.write(JSON.stringify({ spawnId, host: match[1], port: 443 }) + '\n'))
  const onHandshake = chunk => {
    response = Buffer.concat([response, chunk])
    if (response.length > 4096) return fail()
    const newline = response.indexOf(0x0a)
    if (newline < 0) return
    bridge.off('data', onHandshake)
    let result
    try { result = JSON.parse(response.subarray(0, newline).toString('utf8')) } catch { return fail() }
    if (result.accepted !== true) return fail()
    acknowledged = true
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    const trailing = response.subarray(newline + 1)
    if (head.length > 0) bridge.write(head)
    if (trailing.length > 0) client.write(trailing)
    client.pipe(bridge)
    bridge.pipe(client)
  }
  bridge.on('data', onHandshake)
  bridge.on('error', fail)
  bridge.on('close', () => { if (!client.destroyed) client.destroy() })
  client.on('error', () => bridge.destroy())
  client.on('close', () => bridge.destroy())
  proxy.once('close', () => { if (!acknowledged) bridge.destroy() })
})
proxy.listen(0, '127.0.0.1', () => {
  const address = proxy.address()
  if (!address || typeof address === 'string') process.exit(126)
  const proxyUrl = 'http://127.0.0.1:' + address.port
  const child = spawn(command, args, { stdio: 'inherit', env: {
    ...process.env,
    HTTPS_PROXY: proxyUrl,
    https_proxy: proxyUrl,
    HTTP_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    ALL_PROXY: proxyUrl,
    all_proxy: proxyUrl,
    NO_PROXY: 'localhost,127.0.0.1,::1',
    no_proxy: 'localhost,127.0.0.1,::1',
  } })
  const stop = signal => child.kill(signal)
  process.on('SIGTERM', () => stop('SIGTERM'))
  process.on('SIGINT', () => stop('SIGINT'))
  child.on('error', () => {
    for (const client of clients) client.destroy()
    proxy.close(() => process.exit(126))
  })
  child.on('exit', (code, signal) => {
    for (const client of clients) client.destroy()
    proxy.close(() => process.exit(code === null ? (signal ? 128 : 126) : code))
  })
})
`

/** Create only missing mountpoint parents in bubblewrap's initially empty root. */
function addDestinationParents(args: string[], destination: string, existing: Set<string>): void {
  const parts = resolve(destination).split(sep).filter(Boolean)
  let current = ''
  for (const part of parts.slice(0, -1)) {
    current += `/${part}`
    if (existing.has(current)) continue
    args.push('--dir', current)
    existing.add(current)
  }
}

/** Keep only explicitly allowed, non-credential environment values. */
function filteredEnvironment(config: SandboxConfig, input: Readonly<Record<string, string>>): Record<string, string> {
  const output: Record<string, string> = {
    PATH: config.commandPath,
    HOME: '/workspace',
    TMPDIR: '/tmp',
  }
  for (const [key, value] of Object.entries(input)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    if (/token|secret|password|passwd|credential|api[_-]?key|access[_-]?key|private[_-]?key|authorization/i.test(key)) {
      throw new Error(`credential-shaped environment variable is not permitted: ${key}`)
    }
    if (key.startsWith('DSH_') && !SUPERAGENT_WORKSPACE_ENV.has(key)) continue
    if (['PATH', 'HOME', 'TMPDIR', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'BASH_ENV', 'ENV', 'IFS', 'SHELLOPTS', 'BASHOPTS'].includes(key)) continue
    if (config.envAllowlist.has(key) || key.startsWith('LC_') || SUPERAGENT_WORKSPACE_ENV.has(key)) output[key] = value
  }
  return output
}

async function exists(path: string): Promise<boolean> {
  try { await lstat(path); return true }
  catch { return false }
}

function inside(root: string, target: string): boolean {
  const path = relative(resolve(root), resolve(target))
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path))
}
