import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createConnection } from 'node:net'
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync, unlinkSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, safeStorage, shell, Tray } from 'electron'

const execFileAsync = promisify(execFile)

if (process.platform !== 'win32') throw new Error('DSH Local Agent desktop is supported on Windows only')

const APP_ID = 'com.dsh.remoteexec.windowsagent'
const JIANYING_MCP_COMMIT = 'bbdc5b2bf8bc7d9ac2ec3184770fcfd8c6976731'
const JIANYING_MCP_REPOSITORY = 'https://github.com/Angelo236/jianying-draft-mcp'
// Keep the development and packaged app on the same per-user settings directory.
const USER_DATA_DIRECTORY = 'dsh-windows-agent-desktop'
app.setName(USER_DATA_DIRECTORY)
const userDataDirectory = path.join(process.env.APPDATA ?? app.getPath('appData'), USER_DATA_DIRECTORY)
app.setPath('userData', userDataDirectory)
const DEFAULT_PROFILE = Object.freeze({
  endpoint: '',
  deviceId: '',
  refreshIntervalMs: 30_000,
  providers: [],
  ssh: {
    hostAlias: '',
    agent: { enabled: false, localPort: 17_777, targetHost: '127.0.0.1', targetPort: 7_777 },
    web: { enabled: false, localPort: 3_082, targetHost: '127.0.0.1', targetPort: 3_082 },
  },
  startAtLogin: false,
  minimizeToTray: true,
})

const jianyingMcpDirectory = path.join(userDataDirectory, 'mcp', 'jianying-draft-mcp')
const jianyingMcpPython = path.join(jianyingMcpDirectory, 'venv', 'Scripts', 'python.exe')
const jianyingMcpExecutable = path.join(jianyingMcpDirectory, 'venv', 'Scripts', 'jianying-draft-mcp.exe')

const login = app.requestSingleInstanceLock()
if (!login) app.quit()

let mainWindow
let tray
let quitting = false
let allowQuit = false
let agentStop
let runningConfiguration
let agentModule
let activeProfile
let latestCapabilities
let runtimeStatus = { state: 'stopped', updatedAt: new Date().toISOString() }
let diagnosticPreview
const tunnels = new Map()
const tunnelStates = { agent: { state: 'stopped' }, web: { state: 'stopped' } }
const dataDirectory = path.join(userDataDirectory, 'dsh-remote-exec')
const settingsPath = path.join(dataDirectory, 'settings.bin')
const logPath = path.join(dataDirectory, 'windows-agent.log')
const legacyConfigPath = path.join(process.env.LOCALAPPDATA ?? '', 'dsh-remote-exec', 'windows-agent.json')

function assertMainFrame(event) {
  if (mainWindow === undefined || event.sender !== mainWindow.webContents
    || event.senderFrame !== mainWindow.webContents.mainFrame) throw new Error('renderer is not authorized')
}

function handle(channel, callback) {
  ipcMain.handle(channel, async (event, ...args) => {
    assertMainFrame(event)
    try {
      return await callback(...args)
    } catch (error) {
      throw new Error(safeDisplayError(error))
    }
  })
}

function safeDisplayError(error) {
  const message = error instanceof Error ? error.message : '本机操作失败'
  return message
    .replace(/(?:[A-Za-z]:[\\/]|\\\\[^\s]+|\/(?:home|root|Users)\/)[^\s]*/g, '[本机路径]')
    .replace(/((?:token|secret|password|credential|api[_-]?key|authorization)\s*[:=]\s*)[^\s,;]+/gi, '$1[已隐藏]')
    .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [已隐藏]')
    .replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 400)
}

function publishStatus() {
  if (!mainWindow?.webContents.isDestroyed()) {
    mainWindow.webContents.send('agent:status', getPublicState())
  }
}

function getPublicState() {
  const stored = readSettings()
  const profile = activeProfile ?? stored.profile
  const loginState = app.getLoginItemSettings()
  const jianyingProvider = profile.providers.find(provider => provider.adapter === 'jianying-draft-mcp')
  const jianyingEnvironment = jianyingProvider === undefined ? undefined : stored.providerEnv[jianyingProvider.id]
  return {
    configured: Boolean((profile.endpoint || profile.ssh.agent.enabled) && profile.deviceId),
    hasToken: typeof stored.token === 'string' && stored.token.length >= 32,
    settingsFileAvailable: existsSync(settingsPath),
    profile: publicProfile(profile),
    runtime: runtimeStatus,
    capabilities: runtimeStatus.state === 'online' ? latestCapabilities?.capabilities ?? [] : [],
    capabilityHealth: runtimeStatus.state === 'online'
      ? latestCapabilities?.health ?? 'unknown'
      : latestCapabilities === undefined ? 'unknown' : 'expired',
    tunnels: structuredClone(tunnelStates),
    startup: { enabled: loginState.openAtLogin, supported: loginState.wasOpenedAtLogin !== undefined },
    legacyConfigAvailable: existsSync(legacyConfigPath),
    secureStorageAvailable: safeStorage.isEncryptionAvailable(),
    jianyingMcpInstalled: existsSync(jianyingMcpExecutable),
    // 只把剪映编辑表单需要的三个目录回传给界面，不暴露其他 MCP 环境变量。
    jianyingSettings: jianyingProvider === undefined ? undefined : {
      assetRoot: jianyingProvider.jianyingDraft?.assetRoot ?? '',
      workspace: jianyingEnvironment?.JIANYING_WORKSPACE ?? '',
      draftRoot: jianyingEnvironment?.JIANYING_DRAFT_ROOT ?? '',
      network: jianyingProvider.review?.network ?? 'unknown',
    },
  }
}

function readProfile() {
  return readSettings().profile
}

function readSettings() {
  if (!existsSync(settingsPath)) return { profile: structuredClone(DEFAULT_PROFILE), token: undefined, providerEnv: {} }
  if (!safeStorage.isEncryptionAvailable()) throw new Error('无法解密当前用户的 Agent 设置；Windows 用户安全存储不可用')
  try {
    const value = JSON.parse(safeStorage.decryptString(readFileSync(settingsPath)))
    if (!isRecord(value) || !isRecord(value.profile) || !isRecord(value.providerEnv ?? {})) throw new TypeError('设置数据格式无效')
    return {
      profile: validateProfile(value.profile),
      token: typeof value.token === 'string' ? value.token : undefined,
      providerEnv: value.providerEnv ?? {},
    }
  } catch {
    throw new Error('无法读取加密的 Agent 设置；原始数据已保留')
  }
}

function publicProfile(profile) {
  return {
    ...profile,
    providers: profile.providers.map(provider => {
      const { env: _env, ...mcp } = provider.mcp
      return { ...provider, mcp: { ...mcp, envKeys: provider.mcp.envKeys ?? [] } }
    }),
  }
}

function persistSettings(profile, token, providerEnv) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows 用户安全存储不可用，不能保存 Agent 配置')
  mkdirSync(dataDirectory, { recursive: true })
  const serialized = JSON.stringify({ profile, token, providerEnv })
  const encrypted = safeStorage.encryptString(serialized)
  if (safeStorage.decryptString(encrypted) !== serialized) throw new Error('Windows 安全存储往返校验失败；现有设置未修改')
  const temporaryPath = `${settingsPath}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporaryPath, encrypted, { mode: 0o600, flag: 'wx' })
    renameSync(temporaryPath, settingsPath)
  } catch (error) {
    try { unlinkSync(temporaryPath) } catch { /* keep original failure */ }
    throw error
  }
}

function validateProfile(value) {
  if (!isRecord(value)) throw new TypeError('配置格式无效')
  const endpoint = readText(value.endpoint, 'Hub endpoint', 2_048, true)
  const deviceId = readText(value.deviceId, 'device ID', 128, true)
  const refreshIntervalMs = value.refreshIntervalMs ?? DEFAULT_PROFILE.refreshIntervalMs
  if (!Number.isSafeInteger(refreshIntervalMs) || refreshIntervalMs < 10_000 || refreshIntervalMs > 3_600_000) {
    throw new TypeError('刷新间隔必须介于 10 秒和 1 小时之间')
  }
  if (!Array.isArray(value.providers) || value.providers.length > 64) throw new TypeError('Provider 列表无效')
  for (const provider of value.providers) {
    if (!isRecord(provider) || typeof provider.id !== 'string') throw new TypeError('Provider 配置无效')
    if (provider.enabled !== false && provider.review?.approved !== true) {
      throw new TypeError(`Provider ${provider.id} 尚未完成本机审核，不能启用`)
    }
    if (provider.review?.approved === true
      && (!provider.review.source || !provider.review.license || provider.review.network === 'unknown' || !provider.review.sideEffects)) {
      throw new TypeError(`Provider ${provider.id} 的来源、许可证、网络和副作用审核信息不完整`)
    }
  }
  const ssh = validateSsh(value.ssh ?? DEFAULT_PROFILE.ssh)
  return {
    endpoint,
    deviceId,
    refreshIntervalMs,
    providers: value.providers,
    ssh,
    startAtLogin: value.startAtLogin === true,
    minimizeToTray: value.minimizeToTray !== false,
  }
}

function validateSsh(value) {
  if (!isRecord(value)) throw new TypeError('SSH 配置无效')
  const hostAlias = readText(value.hostAlias ?? '', 'SSH Host alias', 128, true)
  if (hostAlias && !/^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/.test(hostAlias)) throw new TypeError('SSH Host alias 格式无效')
  const channel = (name, defaults) => {
    const entry = value[name] ?? defaults
    if (!isRecord(entry)) throw new TypeError(`SSH ${name} 配置无效`)
    const enabled = entry.enabled === true
    const localPort = readPort(entry.localPort ?? defaults.localPort, `${name} 本地端口`)
    const targetPort = readPort(entry.targetPort ?? defaults.targetPort, `${name} 目标端口`)
    const targetHost = readText(entry.targetHost ?? defaults.targetHost, `${name} 目标主机`, 253)
    if (!/^(localhost|[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?|\d{1,3}(?:\.\d{1,3}){3})$/.test(targetHost)) {
      throw new TypeError(`${name} 目标主机格式无效`)
    }
    return { enabled, localPort, targetHost, targetPort }
  }
  const agent = channel('agent', DEFAULT_PROFILE.ssh.agent)
  const web = channel('web', DEFAULT_PROFILE.ssh.web)
  if ((agent.enabled || web.enabled) && !hostAlias) throw new TypeError('启用 SSH 转发前需要配置 Host alias')
  if (agent.enabled && web.enabled && agent.localPort === web.localPort) throw new TypeError('Agent 与 Web 面板不能使用相同的本地端口')
  return {
    hostAlias,
    agent,
    web,
  }
}

function readPort(value, label) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 65_535) throw new TypeError(`${label}必须介于 1 和 65535 之间`)
  return value
}

function readText(value, label, maxLength, allowEmpty = false) {
  if (typeof value !== 'string' || value.length > maxLength || (!allowEmpty && value.trim() === '')) {
    throw new TypeError(`${label}无效`)
  }
  return value.trim()
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

async function getAgentModule() {
  if (agentModule !== undefined) return agentModule
  const builtPath = app.isPackaged
    ? path.join(process.resourcesPath, 'agent-lib', 'windows-agent.js')
    : path.join(app.getAppPath(), 'agent-lib', 'windows-agent.js')
  agentModule = await import(pathToFileURL(builtPath).href)
  return agentModule
}

function buildAgentConfig(profile, token, providerEnv) {
  const endpoint = profile.ssh.agent.enabled
    ? `ws://127.0.0.1:${profile.ssh.agent.localPort}`
    : profile.endpoint
  return {
    endpoint,
    deviceId: profile.deviceId,
    token,
    refreshIntervalMs: profile.refreshIntervalMs,
    logPath,
    providers: profile.providers.map(provider => ({
      ...provider,
      mcp: { ...provider.mcp, env: providerEnv[provider.id] ?? {} },
    })),
  }
}

function providerFingerprint(provider, env) {
  const operations = provider.capabilities.map(capability => ({
    id: capability.id,
    version: capability.version,
    operations: capability.operations.map(({ enabled: _enabled, ...operation }) => operation),
  }))
  return createHash('sha256').update(JSON.stringify({
    id: provider.id,
    adapter: provider.adapter ?? null,
    jianyingDraft: provider.jianyingDraft ?? null,
    review: provider.adapter === 'jianying-draft-mcp' ? {
      source: provider.review?.source ?? '',
      license: provider.review?.license ?? '',
      network: provider.review?.network ?? '',
      sideEffects: provider.review?.sideEffects ?? '',
    } : undefined,
    mcp: { ...provider.mcp, env },
    requiresInteractiveDesktop: provider.requiresInteractiveDesktop,
    capabilities: operations,
  })).digest('hex')
}

async function confirmProviderReview(provider, env) {
  const toolNames = provider.adapter === 'jianying-draft-mcp'
    ? ['media.edit.jianying/draft.create-preview', 'get_capabilities', 'validate_draft_plan', 'create_draft', 'install_draft']
    : provider.capabilities.flatMap(capability => capability.operations.map(operation => operation.mcpTool))
  const response = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: '审核本机 MCP Provider',
    message: `确认审核并登记 ${provider.id}？`,
    detail: [
      `程序：${provider.mcp.command}`,
      `工具映射：${toolNames.join(', ') || '尚无 operation'}`,
      `来源：${provider.review.source}`,
      `许可证：${provider.review.license}`,
      `网络：${provider.review.network}`,
      `副作用：${provider.review.sideEffects}`,
      `本机环境变量：${Object.keys(env).join(', ') || '无'}`,
      '',
      '此程序将在本机用户权限下运行。只有你确认审核了来源、工具 schema 和副作用后才继续。',
    ].join('\n'),
    buttons: ['审核并登记', '取消'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  })
  if (response.response !== 0) throw new Error(`已取消 ${provider.id} 的 Provider 审核`)
}

async function saveProfile(input) {
  if (!isRecord(input) || !isRecord(input.profile)) throw new TypeError('配置请求无效')
  const profile = validateProfile(input.profile)
  const enteredToken = typeof input.token === 'string' ? input.token.trim() : ''
  const stored = readSettings()
  const token = enteredToken || stored.token
  if (token === undefined || token.length < 32) throw new TypeError('请输入至少 32 个字符的设备 token')
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows 用户安全存储不可用，不能保存 token')
  const { validateWindowsAgentConfig } = await getAgentModule()
  const endpoint = profile.ssh.agent.enabled ? `ws://127.0.0.1:${profile.ssh.agent.localPort}` : profile.endpoint
  const providerEnv = { ...stored.providerEnv }
  const persistedProviders = profile.providers.map(provider => {
    if (!isRecord(provider) || typeof provider.id !== 'string' || !isRecord(provider.mcp)) throw new TypeError('Provider 配置无效')
    const env = provider.mcp.env === undefined ? providerEnv[provider.id] ?? {} : provider.mcp.env
    if (!isRecord(env) || !Object.entries(env).every(([key, value]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && typeof value === 'string')) {
      throw new TypeError(`Provider ${provider.id} 的环境变量格式无效`)
    }
    providerEnv[provider.id] = env
    const { env: _env, ...mcp } = provider.mcp
    return { ...provider, mcp: { ...mcp, envKeys: Object.keys(env) } }
  })
  for (const key of Object.keys(providerEnv)) {
    if (!persistedProviders.some(provider => provider.id === key)) delete providerEnv[key]
  }
  const persistedProfile = { ...profile, providers: persistedProviders }
  const runtimeProviders = persistedProviders.map(provider => ({
    ...provider,
    mcp: { ...provider.mcp, env: providerEnv[provider.id] ?? {} },
  }))
  for (const provider of persistedProviders) {
    if (provider.review?.approved !== true) continue
    const fingerprint = providerFingerprint(provider, providerEnv[provider.id] ?? {})
    if (provider.review.approvedFingerprint !== fingerprint) {
      await confirmProviderReview(provider, providerEnv[provider.id] ?? {})
      provider.review = { ...provider.review, approvedFingerprint: fingerprint, approvedAt: new Date().toISOString() }
    }
    if (provider.enabled !== false && provider.review.approvedFingerprint !== fingerprint) {
      throw new Error(`Provider ${provider.id} 的映射尚未通过本机审核`)
    }
  }
  validateWindowsAgentConfig({ ...profile, endpoint, token, logPath, providers: runtimeProviders }, settingsPath)
  const previousLoginStartup = app.getLoginItemSettings().openAtLogin
  const startupChanged = previousLoginStartup !== profile.startAtLogin
  if (startupChanged && !syncLoginStartup(profile.startAtLogin)) throw new Error('Windows 未能应用登录启动设置；配置未保存')
  try { persistSettings(persistedProfile, token, providerEnv) }
  catch (error) {
    if (startupChanged) syncLoginStartup(previousLoginStartup)
    throw error
  }
  activeProfile = persistedProfile
  publishStatus()
  return { saved: true, state: getPublicState() }
}

function syncLoginStartup(enabled) {
  app.setLoginItemSettings({ openAtLogin: enabled, args: ['--hidden'] })
  return app.getLoginItemSettings().openAtLogin === enabled
}

async function startAgent(configurationOverride) {
  if (agentStop !== undefined) return getPublicState()
  const stored = configurationOverride ?? readSettings()
  const profile = stored.profile
  const token = stored.token
  if ((!profile.endpoint && !profile.ssh.agent.enabled) || !profile.deviceId || token === undefined) {
    throw new Error('请先填写并保存 Hub endpoint（或启用 Agent SSH 隧道）、device ID 和 token')
  }
  try {
    if (profile.ssh.agent.enabled) await startTunnel('agent')
    const { startWindowsAgent, validateWindowsAgentConfig } = await getAgentModule()
    const config = validateWindowsAgentConfig({
      ...buildAgentConfig(profile, token, stored.providerEnv),
      onStatus: status => { runtimeStatus = status; publishStatus() },
      onCapabilities: summary => { latestCapabilities = summary; publishStatus() },
    }, settingsPath)
    agentStop = await startWindowsAgent(config)
    runningConfiguration = { profile, token, providerEnv: stored.providerEnv }
    publishStatus()
    return getPublicState()
  } catch (error) {
    if (agentStop === undefined) await stopTunnel('agent')
    throw error
  }
}

async function stopAgent() {
  const stop = agentStop
  agentStop = undefined
  try {
    if (stop !== undefined) await stop()
  } finally {
    runningConfiguration = undefined
    runtimeStatus = { state: 'stopped', updatedAt: new Date().toISOString() }
    latestCapabilities = undefined
    await stopTunnel('agent')
    publishStatus()
  }
  return getPublicState()
}

async function restartAgent() {
  const previous = runningConfiguration
  await stopAgent()
  try {
    return await startAgent()
  } catch (error) {
    if (previous !== undefined) {
      try { await startAgent(previous) }
      catch {
        runtimeStatus = { state: 'error', updatedAt: new Date().toISOString(), reason: 'configuration-apply-and-rollback-failed' }
        publishStatus()
      }
    }
    throw error
  }
}

function setTunnelState(name, state, reason) {
  tunnelStates[name] = { state, updatedAt: new Date().toISOString(), ...(reason ? { reason } : {}) }
  publishStatus()
}

function localPortOpen(port, timeoutMs = 1_500) {
  return new Promise(resolve => {
    const socket = createConnection({ host: '127.0.0.1', port })
    const timer = setTimeout(() => { socket.destroy(); resolve(false) }, timeoutMs)
    socket.once('connect', () => { clearTimeout(timer); socket.destroy(); resolve(true) })
    socket.once('error', () => { clearTimeout(timer); resolve(false) })
  })
}

async function waitForTunnel(port, child) {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) return false
    if (await localPortOpen(port, 300)) return true
    await new Promise(resolve => setTimeout(resolve, 150))
  }
  return false
}

async function startTunnel(name) {
  if (name !== 'agent' && name !== 'web') throw new TypeError('SSH tunnel type is invalid')
  const profile = activeProfile ?? readProfile()
  const config = profile.ssh[name]
  if (!config.enabled) throw new Error(`SSH ${name === 'web' ? 'Web 面板' : 'Agent'} 通道尚未启用`)
  if (!profile.ssh.hostAlias) throw new Error('请填写本机 SSH config 中的 Host alias')
  if (tunnels.has(name)) return tunnelStates[name]
  if (await localPortOpen(config.localPort)) {
    setTunnelState(name, 'external', 'port-listener-not-managed')
    return tunnelStates[name]
  }
  if (tunnelStates[name].state === 'external') setTunnelState(name, 'stopped')
  setTunnelState(name, 'connecting')
  const args = [
    '-N', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes',
    '-L', `127.0.0.1:${config.localPort}:${config.targetHost}:${config.targetPort}`,
    profile.ssh.hostAlias,
  ]
  const child = spawn('ssh.exe', args, { windowsHide: true, stdio: 'ignore', shell: false })
  tunnels.set(name, child)
  child.once('error', error => {
    tunnels.delete(name)
    setTunnelState(name, 'error', error.code === 'ENOENT' ? '找不到系统 OpenSSH ssh.exe' : 'SSH 隧道启动失败')
  })
  child.once('exit', code => {
    if (tunnels.get(name) !== child) return
    tunnels.delete(name)
    setTunnelState(name, code === 0 ? 'stopped' : 'error', code === 0 ? undefined : `SSH 进程退出（${code ?? 'signal'}）`)
  })
  const ready = await waitForTunnel(config.localPort, child)
  if (!ready) {
    if (tunnels.get(name) === child) tunnels.delete(name)
    child.kill()
    setTunnelState(name, 'error', 'SSH 未建立转发。请检查 Host alias、密钥和 known_hosts。')
    throw new Error('SSH 隧道未能建立；没有跳过 host-key 检查')
  }
  setTunnelState(name, 'online')
  return tunnelStates[name]
}

async function stopTunnel(name) {
  if (name !== 'agent' && name !== 'web') throw new TypeError('SSH tunnel type is invalid')
  const child = tunnels.get(name)
  if (child !== undefined) {
    tunnels.delete(name)
    child.kill()
    setTunnelState(name, 'stopped')
    return tunnelStates[name]
  }
  const config = (activeProfile ?? readProfile()).ssh[name]
  const occupied = config.enabled && await localPortOpen(config.localPort)
  setTunnelState(name, occupied ? 'external' : 'stopped', occupied ? 'port-listener-not-managed' : undefined)
  return tunnelStates[name]
}

async function refreshTunnelStates() {
  const profile = activeProfile ?? readProfile()
  for (const name of ['agent', 'web']) {
    if (tunnels.has(name)) continue
    const config = profile.ssh[name]
    const occupied = config.enabled && await localPortOpen(config.localPort)
    if (occupied && tunnelStates[name].state !== 'external') {
      setTunnelState(name, 'external', 'port-listener-not-managed')
    } else if (!occupied && tunnelStates[name].state === 'external') {
      setTunnelState(name, 'stopped')
    }
  }
}

async function checkPanel() {
  const profile = activeProfile ?? readProfile()
  const config = profile.ssh.web
  if (!config.enabled || tunnelStates.web.state !== 'online') return { reachable: false, reason: 'Web 面板转发未连接' }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 3_000)
  try {
    const response = await fetch(`http://127.0.0.1:${config.localPort}/`, { signal: controller.signal, redirect: 'manual' })
    setTunnelState('web', 'online')
    return { reachable: true, statusCode: response.status }
  } catch {
    setTunnelState('web', 'error', '本机 Web 面板端口无响应')
    return { reachable: false, reason: '本机 Web 面板端口无响应' }
  } finally {
    clearTimeout(timer)
  }
}

async function readLogs() {
  if (!existsSync(logPath)) return { entries: [] }
  const entries = readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean).slice(-300)
    .map(line => line.replace(/(?:[A-Za-z]:[\\/]|\\\\[^\s]+|\/(?:home|root|Users)\/)[^\s]*/g, '[PATH]')
      .replace(/((?:token|secret|password|credential|api[_-]?key|authorization)\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]')
      .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [REDACTED]'))
  return { entries }
}

async function createDiagnosticPreview() {
  const state = getPublicState()
  const logs = await readLogs()
  let endpoint
  if (state.profile.endpoint) {
    try { endpoint = new URL(state.profile.endpoint).host } catch { endpoint = 'invalid-endpoint' }
  }
  const report = {
    generatedAt: new Date().toISOString(),
    agent: { configured: state.configured, deviceId: state.profile.deviceId || undefined, endpoint, runtime: state.runtime },
    capabilityHealth: state.capabilityHealth,
    capabilities: state.capabilities.map(item => ({
      provider: item.provider,
      id: item.id,
      version: item.version,
      status: item.status,
      ...(item.reason ? { reason: safeDisplayError(item.reason) } : {}),
    })),
    tunnels: state.tunnels,
    startup: state.startup,
    recentLogs: logs.entries.slice(-50).map(line => safeDisplayError(line)),
  }
  diagnosticPreview = JSON.stringify(report, null, 2)
  return { preview: diagnosticPreview }
}

async function copyDiagnosticPreview() {
  if (typeof diagnosticPreview !== 'string') throw new Error('先生成并检查诊断预览')
  clipboard.writeText(diagnosticPreview)
  return { copied: true }
}

async function importLegacyConfig() {
  if (!existsSync(legacyConfigPath)) throw new Error('没有找到现有 Windows Agent JSON 配置')
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows 用户安全存储不可用，无法导入 token')
  const { readWindowsAgentConfig } = await getAgentModule()
  const legacy = readWindowsAgentConfig(legacyConfigPath)
  const importedProviders = legacy.providers.map(provider => ({
    ...provider,
    enabled: false,
    review: { approved: false, state: 'imported-unreviewed' },
  }))
  const profile = validateProfile({ ...legacy, providers: importedProviders, ssh: DEFAULT_PROFILE.ssh, startAtLogin: false, minimizeToTray: true })
  const providerEnv = {}
  const providers = profile.providers.map(provider => {
    const env = provider.mcp.env ?? {}
    providerEnv[provider.id] = env
    const { env: _env, ...mcp } = provider.mcp
    return { ...provider, mcp: { ...mcp, envKeys: Object.keys(env) } }
  })
  const persistedProfile = { ...profile, providers }
  persistSettings(persistedProfile, legacy.token, providerEnv)
  activeProfile = persistedProfile
  publishStatus()
  return { imported: true, legacyFilePreserved: true, state: getPublicState() }
}

async function inspectProvider(provider) {
  if (!isRecord(provider) || !isRecord(provider.mcp) || typeof provider.mcp.command !== 'string'
    || !path.isAbsolute(provider.mcp.command) || provider.mcp.command.length > 2_048
    || typeof provider.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(provider.id)
    || !Array.isArray(provider.mcp.args) || provider.mcp.args.length > 64
    || !provider.mcp.args.every(argument => typeof argument === 'string' && argument.length <= 2_048)
    || provider.mcp.args.reduce((size, argument) => size + argument.length, 0) > 16_384
    || provider.mcp.cwd !== undefined && (typeof provider.mcp.cwd !== 'string' || !path.isAbsolute(provider.mcp.cwd) || provider.mcp.cwd.length > 2_048)
    || provider.mcp.env !== undefined && (!isRecord(provider.mcp.env)
      || Object.entries(provider.mcp.env).length > 64
      || !Object.entries(provider.mcp.env).every(([key, value]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && typeof value === 'string' && value.length <= 4_096))) {
    throw new TypeError('MCP provider 配置无效；请检查 ID、路径、参数和环境变量长度')
  }
  const confirmation = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: '运行本机 MCP 工具探测',
    message: '是否在本机启动这个 MCP 程序进行一次性工具探测？',
    detail: `程序：${provider.mcp.command}\n参数数量：${provider.mcp.args.length}\n\n探测程序将以当前 Windows 用户权限运行。继续前请确认来源可信。`,
    buttons: ['运行一次性探测', '取消'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  })
  if (confirmation.response !== 0) throw new Error('已取消本机 MCP 探测')
  const { inspectWindowsProvider } = await getAgentModule()
  const tools = await inspectWindowsProvider(provider)
  if (!Array.isArray(tools) || tools.length > 256) throw new Error('MCP 返回的工具清单超过本机界面限制')
  return tools.flatMap(tool => {
    if (!isRecord(tool) || typeof tool.name !== 'string' || tool.name.length > 256) return []
    return [{
      name: tool.name,
      ...(typeof tool.description === 'string' ? { description: tool.description.slice(0, 2_000) } : {}),
      ...(typeof tool.inputSchemaHash === 'string' && /^sha256-[a-f0-9]{64}$/.test(tool.inputSchemaHash)
        ? { inputSchemaHash: tool.inputSchemaHash } : {}),
    }]
  })
}

async function chooseJianyingDirectory(field) {
  if (!['assetRoot', 'workspace', 'draftRoot'].includes(field)) throw new TypeError('剪映目录类型无效')
  const result = await dialog.showOpenDialog(mainWindow, {
    title: field === 'assetRoot' ? '选择允许剪映读取的素材目录'
      : field === 'draftRoot' ? '选择剪映草稿目录' : '选择剪映 MCP 工作目录',
    properties: ['openDirectory', 'createDirectory'],
  })
  return result.canceled ? undefined : result.filePaths[0]
}

function validatedDirectory(value, label) {
  if (typeof value !== 'string' || value.length > 2_048 || !path.isAbsolute(value)) {
    throw new TypeError(`${label}必须是本机绝对路径`)
  }
  const canonical = realpathSync(value)
  if (!statSync(canonical).isDirectory()) throw new TypeError(`${label}必须是已存在的文件夹`)
  return canonical
}

function pathsOverlap(left, right) {
  const first = path.relative(left, right)
  const second = path.relative(right, left)
  const contains = value => value === '' || (!path.isAbsolute(value) && value !== '..' && !value.startsWith(`..${path.sep}`))
  return contains(first) || contains(second)
}

async function setupJianyingMcp(input) {
  if (!isRecord(input) || input.reviewConfirmed !== true
    || !['none', 'documented'].includes(input.network)) {
    throw new TypeError('请先确认剪映 MCP 的来源、网络行为和副作用审核项')
  }
  const stored = readSettings()
  const profile = activeProfile ?? stored.profile
  if (typeof stored.token !== 'string' || stored.token.length < 32
    || (!profile.endpoint && !profile.ssh.agent.enabled) || !profile.deviceId) {
    throw new Error('请先在“连接配置”保存有效的 Hub endpoint、device ID 和设备 token，再配置 MCP Provider')
  }
  const assetRoot = validatedDirectory(input.assetRoot, '素材目录')
  const workspace = validatedDirectory(input.workspace, '工作目录')
  const draftRoot = validatedDirectory(input.draftRoot, '剪映草稿目录')
  if (pathsOverlap(assetRoot, workspace) || pathsOverlap(assetRoot, draftRoot)) {
    throw new TypeError('素材目录不能与 MCP 工作目录或剪映草稿目录重叠')
  }

  const approval = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: '安装剪映 MCP Server',
    message: '将在本机安装并运行社区项目 jianying-draft-mcp v0.1.1。',
    detail: [
      `来源：${JIANYING_MCP_REPOSITORY}`,
      `固定 commit：${JIANYING_MCP_COMMIT}`,
      '许可证：Apache-2.0',
      '安装位置：本应用专用的隔离 Python 3.12 虚拟环境',
      '安装会从 GitHub 和 Python 包源下载依赖，并以当前 Windows 用户权限运行 MCP 程序。',
      '剪映和素材不会在安装时启动或上传。Agent 启动后只公布固定的草稿预览 operation。',
    ].join('\n'),
    buttons: ['安装并检查', '取消'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  })
  if (approval.response !== 0) throw new Error('已取消剪映 MCP 安装')

  try {
    mkdirSync(jianyingMcpDirectory, { recursive: true })
    if (!existsSync(jianyingMcpPython)) {
      await execFileAsync('py.exe', ['-3.12', '-m', 'venv', path.dirname(path.dirname(jianyingMcpPython))], {
        windowsHide: true, timeout: 120_000, maxBuffer: 32_768,
      })
    }
    let installedVersion = ''
    if (existsSync(jianyingMcpExecutable)) {
      try {
        const current = await execFileAsync(jianyingMcpExecutable, ['--version'], {
          windowsHide: true, timeout: 15_000, maxBuffer: 4_096,
        })
        installedVersion = `${current.stdout}\n${current.stderr}`
      } catch { /* repair a broken app-managed environment below */ }
    }
    if (!installedVersion.includes('0.1.1')) {
      await execFileAsync(jianyingMcpPython, [
        '-m', 'pip', 'install', '--no-input', '--disable-pip-version-check', '--upgrade', '--force-reinstall',
        `git+${JIANYING_MCP_REPOSITORY}.git@${JIANYING_MCP_COMMIT}`,
      ], { windowsHide: true, timeout: 600_000, maxBuffer: 128_000 })
    }
    const version = await execFileAsync(jianyingMcpExecutable, ['--version'], {
      windowsHide: true, timeout: 15_000, maxBuffer: 4_096,
    })
    if (!`${version.stdout}\n${version.stderr}`.includes('0.1.1')) {
      throw new Error('剪映 MCP 版本检查未通过；需要 v0.1.1')
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('剪映 MCP 版本检查')) throw error
    if (isRecord(error) && error.code === 'ENOENT') throw new Error('安装剪映 MCP 需要 Python Launcher 和 Python 3.12')
    throw new Error('剪映 MCP 安装失败；请检查 Python 3.12、GitHub 和 Python 包源网络后重试')
  }

  const zeroHash = `sha256-${'0'.repeat(64)}`
  const mcp = {
    command: jianyingMcpExecutable,
    args: [],
    cwd: path.dirname(jianyingMcpExecutable),
    env: {
      JIANYING_ASSET_ROOT: assetRoot,
      JIANYING_WORKSPACE: workspace,
      JIANYING_DRAFT_ROOT: draftRoot,
    },
  }
  const candidate = {
    id: 'dsh.jianying.local',
    adapter: 'jianying-draft-mcp',
    mcp,
    requiresInteractiveDesktop: true,
    capabilities: [],
    jianyingDraft: {
      assetRoot,
      toolSchemaHashes: {
        getCapabilities: zeroHash,
        validatePlan: zeroHash,
        createDraft: zeroHash,
        installDraft: zeroHash,
      },
    },
  }
  const { inspectWindowsProvider } = await getAgentModule()
  const tools = await inspectWindowsProvider(candidate)
  const requiredTools = {
    getCapabilities: 'get_capabilities',
    validatePlan: 'validate_draft_plan',
    createDraft: 'create_draft',
    installDraft: 'install_draft',
  }
  const toolSchemaHashes = {}
  for (const [key, name] of Object.entries(requiredTools)) {
    const tool = tools.find(item => item.name === name)
    if (!tool?.inputSchemaHash) throw new Error(`剪映 MCP 缺少固定工具或 JSON schema：${name}`)
    toolSchemaHashes[key] = tool.inputSchemaHash
  }

  const providers = profile.providers.filter(provider => provider.id !== candidate.id)
  providers.push({
    ...candidate,
    enabled: true,
    jianyingDraft: { assetRoot, toolSchemaHashes },
    review: {
      approved: true,
      source: `${JIANYING_MCP_REPOSITORY}@${JIANYING_MCP_COMMIT}`,
      license: 'Apache-2.0',
      network: input.network,
      sideEffects: '仅读取素材目录并在剪映草稿目录创建新草稿；不导出、覆盖或删除现有工程。',
    },
  })
  return saveProfile({ profile: { ...profile, providers } })
}

function closeWindowForTray() {
  if (!activeProfile?.minimizeToTray || quitting || tray === undefined) return false
  mainWindow?.hide()
  return true
}

function createTray() {
  const trayIconPath = path.join(app.getAppPath(), 'assets', 'dsh-tray.ico')
  const trayIcon = nativeImage.createFromPath(trayIconPath)
  if (trayIcon.isEmpty()) throw new Error('Tray icon could not be loaded')
  tray = new Tray(trayIcon)
  tray.setToolTip('DSH Local Agent')
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开 DSH Local Agent', click: () => mainWindow?.show() },
    { type: 'separator' },
    { label: '退出并停止 Agent', click: () => app.quit() },
  ]))
  tray.on('double-click', () => mainWindow?.show())
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1_180,
    height: 820,
    minWidth: 760,
    minHeight: 620,
    show: !process.argv.includes('--hidden'),
    backgroundColor: '#f1f4f7',
    title: 'DSH Local Agent',
    webPreferences: {
      preload: path.join(app.getAppPath(), 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  mainWindow.webContents.on('will-navigate', event => event.preventDefault())
  mainWindow.loadFile(path.join(app.getAppPath(), 'renderer', 'index.html'))
  mainWindow.on('close', event => {
    if (closeWindowForTray()) event.preventDefault()
  })
  mainWindow.on('closed', () => { mainWindow = undefined })
}

function registerApi() {
  handle('agent:load', async () => {
    activeProfile = readProfile()
    await refreshTunnelStates()
    return getPublicState()
  })
  handle('agent:save', saveProfile)
  handle('agent:start', startAgent)
  handle('agent:stop', stopAgent)
  handle('agent:restart', restartAgent)
  handle('provider:inspect', inspectProvider)
  handle('jianying:choose-directory', chooseJianyingDirectory)
  handle('jianying:setup', setupJianyingMcp)
  handle('diagnostics:open-logs', async () => await shell.openPath(dataDirectory))
  handle('diagnostics:read-logs', readLogs)
  handle('diagnostics:preview', createDiagnosticPreview)
  handle('diagnostics:copy', copyDiagnosticPreview)
  handle('startup:set', async enabled => {
    if (typeof enabled !== 'boolean') throw new TypeError('登录启动开关无效')
    const stored = readSettings()
    const profile = activeProfile ?? stored.profile
    if (enabled) {
      if (!stored.token || stored.token.length < 32 || (!profile.endpoint && !profile.ssh.agent.enabled) || !profile.deviceId) {
        throw new Error('先保存有效的 Hub endpoint、device ID 和加密 token，才能启用登录启动')
      }
    }
    const previous = app.getLoginItemSettings().openAtLogin
    const applied = syncLoginStartup(enabled)
    if (!applied) throw new Error('Windows 未能应用登录启动设置')
    profile.startAtLogin = enabled
    try { persistSettings(profile, stored.token, stored.providerEnv) }
    catch (error) { syncLoginStartup(previous); throw error }
    activeProfile = profile
    publishStatus()
    return { enabled: applied }
  })
  handle('tunnel:start', startTunnel)
  handle('tunnel:stop', stopTunnel)
  handle('tunnel:check-panel', checkPanel)
  handle('tunnel:open-panel', async () => {
    const result = await checkPanel()
    if (!result.reachable) throw new Error(result.reason)
    const port = (activeProfile ?? readProfile()).ssh.web.localPort
    await shell.openExternal(`http://127.0.0.1:${port}/`)
    return result
  })
  handle('agent:import-legacy', importLegacyConfig)
}

async function cleanup() {
  quitting = true
  await stopAgent().catch(() => {})
  await Promise.all(['agent', 'web'].map(name => stopTunnel(name)))
  tray?.destroy()
  tray = undefined
}

if (login) {
  app.on('second-instance', () => mainWindow?.show())
  app.whenReady().then(() => {
    mkdirSync(dataDirectory, { recursive: true })
    app.setAppUserModelId(APP_ID)
    registerApi()
    createTray()
    createWindow()
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow() })
    try {
      activeProfile = readProfile()
      if (activeProfile.startAtLogin) {
        void startAgent().catch(error => {
          runtimeStatus = { state: 'error', updatedAt: new Date().toISOString(), reason: 'startup-failed' }
          writeFileSync(logPath, `${new Date().toISOString()} desktop startup failed [details hidden]\n`, { encoding: 'utf8', flag: 'a', mode: 0o600 })
          publishStatus()
        })
        if (activeProfile.ssh.web.enabled) void startTunnel('web').catch(() => {})
      }
    } catch {
      runtimeStatus = { state: 'error', updatedAt: new Date().toISOString(), reason: 'settings-unavailable' }
    }
    publishStatus()
  })
  app.on('before-quit', event => {
    if (allowQuit) return
    event.preventDefault()
    void cleanup().finally(() => { allowQuit = true; app.quit() })
  })
}
