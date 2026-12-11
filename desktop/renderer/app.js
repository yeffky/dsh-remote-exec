/** @type {import('./local-agent-control.d.ts').LocalAgentControl} */
const api = window.localAgent
const pageInfo = {
  overview: ['本机执行环境', '查看 Agent 实际连接状态和当前登记的能力。'],
  connection: ['连接配置', '设置 Hub endpoint 和设备身份，token 只写入安全存储。'],
  capabilities: ['本地能力', '查看 Agent 上报状态；添加和审核本机工具请使用 MCP Providers。'],
  providers: ['MCP Providers', '在本机探测、审核并固定映射可用工具。'],
  startup: ['启动与连接', '管理当前用户登录启动和仅本机可访问的 SSH 转发。'],
  logs: ['运行记录', '查看经过脱敏的本机 Agent 诊断信息。'],
}
let state
let currentPage = 'overview'
let configurationDirty = false
let toastTimer
let startupOperationError = ''

const byId = id => document.getElementById(id)
const form = byId('connection-form')
const providerForm = byId('provider-form')
const jianyingForm = byId('jianying-form')
const startupDialog = byId('startup-dialog')

function showToast(message, error = false) {
  const toast = byId('toast')
  toast.textContent = message
  toast.classList.toggle('error', error)
  toast.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { toast.hidden = true }, 3_500)
}

function showNotice(message, error = false) {
  const notice = byId('notice')
  notice.textContent = message
  notice.classList.toggle('error', error)
  notice.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { notice.hidden = true }, 5_000)
}

function setBusy(button, busy, busyText = '处理中…') {
  if (!button.dataset.label) button.dataset.label = button.textContent
  button.disabled = busy
  button.textContent = busy ? busyText : button.dataset.label
}

async function withTimeout(promise, timeoutMs, message) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), timeoutMs) }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function statusLabel(value) {
  return ({
    stopped: ['已停止', 'unknown'],
    connecting: ['连接中', 'warn'],
    handshaking: ['等待 Hub 确认', 'warn'],
    online: ['已连接', 'online'],
    reconnecting: ['重连中', 'warn'],
    error: ['错误', 'error'],
  })[value] ?? ['未检查', 'unknown']
}

function showStartupDialog() {
  startupOperationError = ''
  if (!startupDialog.open) startupDialog.showModal()
  updateStartupDialog()
}

function updateStartupDialog(nextState = state) {
  if (!startupDialog.open) return
  const runtime = nextState?.runtime?.state ?? 'stopped'
  const reason = nextState?.runtime?.reason
  const tunnelEnabled = nextState?.profile?.ssh?.agent?.enabled === true
  const tunnel = nextState?.tunnels?.agent?.state ?? 'stopped'
  const steps = ['config', 'tunnel', 'hub', 'ready']
  const step = (name, status, detail) => {
    const item = byId(`startup-step-${name}`)
    item.classList.remove('is-current', 'is-done', 'is-error')
    if (status) item.classList.add(`is-${status}`)
    if (detail) item.querySelector('small').textContent = detail
  }
  steps.forEach(name => step(name, ''))
  step('config', nextState?.profile ? 'done' : 'current')
  step('tunnel', tunnelEnabled ? '' : 'done', tunnelEnabled ? undefined : '未启用转发，Agent 将使用直连 endpoint')

  let title = '正在准备连接'
  let summary = '正在读取本机配置并启动 Agent。'
  let dialogState = 'running'
  if (startupOperationError) {
    title = '暂时无法启动 Agent'
    summary = friendlyStartupError(startupOperationError)
    dialogState = 'error'
    const tunnelFailure = tunnelEnabled && /SSH|端口|alias|known_hosts/i.test(startupOperationError)
    step(tunnelFailure ? 'tunnel' : 'hub', 'error')
  } else if (tunnel === 'error') {
    title = 'SSH 通道没有建立'
    summary = '请检查 SSH 主机别名、密钥和 known_hosts 后，再重新启动 Agent。'
    dialogState = 'error'
    step('tunnel', 'error')
  } else if (runtime === 'online') {
    title = '云端连接成功'
    summary = 'Hub 已确认这台设备，Agent 现在可以接收已授权的任务。'
    dialogState = 'success'
    steps.forEach(name => step(name, 'done'))
    step('tunnel', 'done', tunnelEnabled ? 'SSH 回环通道已建立' : '使用直连 endpoint')
  } else if (runtime === 'error') {
    title = '云端暂未确认设备'
    summary = reason === 'device-already-connected'
      ? '这个设备 ID 已被另一个 Agent 使用。请先停止旧实例，或配置不同的设备 ID。'
      : reason === 'readiness-timeout'
        ? '已连接到 Hub，但等待确认超时。请检查设备凭据和云端 Hub 状态。'
        : 'Agent 启动遇到问题。请查看“运行记录”获取本机诊断信息。'
    dialogState = 'error'
    step(reason === 'device-already-connected' || reason === 'readiness-timeout' ? 'ready' : 'hub', 'error')
  } else if (runtime === 'handshaking') {
    title = '正在等待云端确认'
    summary = '设备已连接到 Hub，正在完成 readiness 握手。'
    step('tunnel', 'done', tunnelEnabled ? 'SSH 回环通道已建立' : '使用直连 endpoint')
    step('hub', 'done', '已建立 WebSocket 连接')
    step('ready', 'current')
  } else if (runtime === 'connecting') {
    title = tunnelEnabled && tunnel !== 'online' ? '正在建立 SSH 通道' : '正在连接云端 Hub'
    summary = tunnelEnabled && tunnel !== 'online'
      ? '正在通过本机 SSH 配置建立回环转发；连接只在本机开放。'
      : 'SSH 通道已建立，正在验证设备身份并连接 Hub。'
    if (!tunnelEnabled) {
      step('tunnel', 'done', '使用直连 endpoint')
      step('hub', 'current')
    } else if (tunnel === 'online') {
      step('tunnel', 'done', 'SSH 回环通道已建立')
      step('hub', 'current')
    } else {
      step('tunnel', 'current')
    }
  } else if (runtime === 'reconnecting') {
    title = '连接中断，Agent 正在重试'
    summary = '本机 Agent 仍在运行并会自动重连；你可以关闭此窗口，稍后查看总览状态。'
    step('tunnel', !tunnelEnabled ? 'done' : tunnel === 'online' ? 'done' : 'current', !tunnelEnabled ? '使用直连 endpoint' : undefined)
    step('hub', 'current', '正在重新连接云端 Hub')
    activeStep = 'hub'
  } else if (!tunnelEnabled) {
    step('hub', 'current')
  }

  byId('startup-dialog-title').textContent = title
  byId('startup-dialog-summary').textContent = summary
  startupDialog.dataset.state = dialogState
  byId('startup-dialog-close').textContent = dialogState === 'running' ? '后台继续运行' : '完成'
}

function friendlyStartupError(message) {
  if (/端口 .*已被占用/.test(message)) return '本机转发端口已被占用。请在“启动与连接”中更换端口，或关闭占用该端口的程序。'
  if (/SSH 隧道|SSH alias|Host alias|known_hosts|ssh\.exe/i.test(message)) return '无法建立 SSH 通道。请确认 SSH 主机别名、密钥和 known_hosts 配置可用。'
  if (/token|设备身份|endpoint/i.test(message)) return '连接配置尚未完整。请检查 Hub 地址、设备 ID 和已保存的设备凭据。'
  return '请检查本机连接配置和“运行记录”，修复后再试。'
}

function setStatusPill(value) {
  const [label, tone] = statusLabel(value)
  const pill = byId('header-status')
  pill.className = `status-pill status-${tone}`
  pill.replaceChildren()
  const dot = document.createElement('span')
  dot.className = 'status-dot'
  dot.setAttribute('aria-hidden', 'true')
  const text = document.createElement('span')
  text.textContent = label
  pill.append(dot, text)
}

function render() {
  if (!state) return
  const profile = state.profile
  setStatusPill(state.runtime?.state)
  byId('device-subtitle').textContent = profile.deviceId || '尚未配置'
  byId('overview-agent').textContent = state.runtime?.state
    ? statusLabel(state.runtime.state)[0]
    : state.configured ? '已配置 · 未启动' : '未配置'
  byId('overview-updated').textContent = state.runtime?.updatedAt
    ? `最近状态 ${new Date(state.runtime.updatedAt).toLocaleString()}`
    : '等待本机状态'
  byId('overview-device').textContent = profile.deviceId || '—'
  const capabilities = state.capabilities ?? []
  byId('overview-capabilities').textContent = capabilities.length ? `${capabilities.length} 项` : '尚无快照'
  byId('overview-health').textContent = state.capabilityHealth === 'expired'
    ? 'Agent 已断连；上次能力快照已过期'
    : state.capabilityHealth === 'ready' ? 'Hub readiness 已确认' : `能力健康：${state.capabilityHealth ?? 'unknown'}`
  byId('flow-agent').textContent = state.runtime?.state ? statusLabel(state.runtime.state)[0] : '未启动'
  byId('flow-agent-detail').textContent = state.runtime?.reason === 'device-already-connected'
    ? '该设备 ID 已被另一个 Agent 占用'
    : profile.deviceId || '当前用户会话'
  byId('flow-tunnel').textContent = tunnelLabel(state.tunnels?.agent?.state, profile.ssh.agent.enabled)
  byId('flow-tunnel-detail').textContent = `127.0.0.1:${profile.ssh.agent.localPort} → ${profile.ssh.agent.targetPort}`
  byId('flow-hub').textContent = profile.ssh.agent.enabled ? profile.ssh.hostAlias || 'SSH alias 未配置' : hostLabel(profile.endpoint)
  byId('flow-hub-detail').textContent = state.runtime?.state === 'online' ? 'Hub readiness 已确认' : '等待 Hub readiness'
  byId('start-button').textContent = ['connecting', 'handshaking', 'reconnecting'].includes(state.runtime?.state)
    ? '查看连接进度'
    : configurationDirty ? '应用更改并重启' : state.runtime?.state === 'online' ? '重启 Agent' : '启动 Agent'
  byId('start-button').disabled = !state.configured || !state.hasToken
  renderCapabilities(capabilities)
  renderProviders(profile.providers ?? [])
  renderConnection(profile)
  renderStartup(profile)
  byId('legacy-import').hidden = !state.legacyConfigAvailable
  byId('jianying-install-state').textContent = state.jianyingMcpInstalled
    ? '剪映 MCP v0.1.1 已在应用专用环境中安装；Agent 启动时会检查并托管它。'
    : '需要 Python 3.12。安装会使用应用专用虚拟环境和固定 commit；只有点击安装按钮后才会下载和运行。'
  const jianyingEditing = jianyingForm.dataset.editing === 'true'
  const hasJianyingProvider = Boolean(state.jianyingSettings)
  byId('show-jianying-form').textContent = hasJianyingProvider ? '编辑剪映 MCP' : '配置剪映 MCP'
  byId('jianying-form-title').textContent = jianyingEditing ? '编辑剪映草稿 MCP' : '剪映草稿 MCP'
  byId('setup-jianying').textContent = jianyingEditing
    ? '保存并重新审核'
    : state.jianyingMcpInstalled ? '检查并配置剪映 MCP' : '安装、检查并配置'
  if (jianyingEditing) byId('jianying-install-state').textContent = '修改后会重新检查固定工具和 schema；本机目录审核通过后保存新配置。'
  byId('token-hint').textContent = state.hasToken ? '已安全保存；留空以保留当前 token' : '首次配置必填，至少 32 个字符'
  updateStartupDialog()
}

function hostLabel(endpoint) {
  if (!endpoint) return '未配置'
  try { return new URL(endpoint).host } catch { return 'endpoint 格式待检查' }
}

function tunnelLabel(value, enabled) {
  if (value === 'online') return '已连接'
  if (value === 'connecting') return '连接中'
  if (value === 'external') return '本机端口已有监听（来源未确认）'
  if (value === 'error') return '连接失败'
  return enabled ? '尚未连接' : '未启用'
}

function tag(text, tone = 'neutral') {
  const element = document.createElement('span')
  element.className = `tag tag-${tone}`
  element.textContent = text
  return element
}

function renderCapabilities(items) {
  const overview = byId('overview-capability-list')
  const detail = byId('capability-list')
  overview.replaceChildren()
  detail.replaceChildren()
  if (!items.length) {
    const empty = document.createElement('p')
    empty.className = 'empty-state'
    empty.textContent = '添加并启用本机 Provider，且 Agent 完成 Hub readiness 后，能力快照会显示在这里。'
    overview.append(empty.cloneNode(true))
    detail.append(empty)
    return
  }
  for (const item of items) {
    const row = document.createElement('div')
    row.className = 'quiet-row'
    const name = document.createElement('strong')
    name.textContent = `${item.provider}/${item.id}`
    row.append(name, tag(healthLabel(item.status), healthTone(item.status)))
    overview.append(row.cloneNode(true))

    const card = document.createElement('article')
    card.className = 'capability-item'
    const top = document.createElement('div')
    top.className = 'capability-top'
    const title = document.createElement('div')
    title.className = 'capability-name'
    title.textContent = item.id
    top.append(title, tag(healthLabel(item.status), healthTone(item.status)))
    const meta = document.createElement('p')
    meta.className = 'capability-meta'
    meta.textContent = `${item.provider} · v${item.version}${item.reason ? ` · ${item.reason}` : ''}`
    const ops = document.createElement('div')
    ops.className = 'operation-list'
    for (const operation of item.operations ?? []) {
      const chip = document.createElement('span')
      chip.className = 'operation-chip'
      chip.textContent = operation
      ops.append(chip)
    }
    card.append(top, meta, ops)
    detail.append(card)
  }
}

function healthLabel(value) {
  return ({ ready: '可用', degraded: '降级', blocked: '阻塞', unavailable: '不可用', expired: '已过期', unknown: '未知' })[value] ?? '未知'
}

function healthTone(value) {
  return value === 'ready' ? 'online' : ['blocked', 'unavailable', 'expired'].includes(value) ? 'error' : value === 'degraded' ? 'warn' : 'neutral'
}

function renderConnection(profile) {
  form.elements.endpoint.value = profile.ssh?.agent?.enabled
    ? `ws://127.0.0.1:${profile.ssh.agent.localPort}`
    : profile.endpoint ?? ''
  form.elements.deviceId.value = profile.deviceId ?? ''
  form.elements.token.value = ''
  form.elements.refreshIntervalMs.value = String(profile.refreshIntervalMs ?? 30_000)
}

function renderStartup(profile) {
  byId('startup-toggle').checked = state.startup?.enabled ?? profile.startAtLogin ?? false
  byId('tray-toggle').checked = profile.minimizeToTray !== false
  byId('ssh-alias').value = profile.ssh.hostAlias ?? ''
  const agent = profile.ssh.agent
  const web = profile.ssh.web
  byId('agent-tunnel-enabled').checked = agent.enabled
  byId('agent-local-port').value = agent.localPort
  byId('agent-target-host').value = agent.targetHost
  byId('agent-target-port').value = agent.targetPort
  byId('web-tunnel-enabled').checked = web.enabled
  byId('web-local-port').value = web.localPort
  byId('web-target-host').value = web.targetHost
  byId('web-target-port').value = web.targetPort
  byId('agent-tunnel-state').textContent = tunnelLabel(state.tunnels?.agent?.state, agent.enabled)
  byId('web-tunnel-state').textContent = tunnelLabel(state.tunnels?.web?.state, web.enabled)
  renderTunnelAction('agent', state.tunnels?.agent?.state)
  renderTunnelAction('web', state.tunnels?.web?.state)
  byId('open-panel-button').disabled = state.tunnels?.web?.state !== 'online'
}

function renderTunnelAction(name, tunnelState) {
  const label = name === 'agent' ? 'Agent 隧道' : '面板隧道'
  const button = byId(`${name}-tunnel-button`)
  if (tunnelState === 'online') {
    button.textContent = `断开${label}`
    button.disabled = false
    button.title = ''
  } else if (tunnelState === 'connecting') {
    button.textContent = `正在连接${label}…`
    button.disabled = true
    button.title = ''
  } else if (tunnelState === 'external') {
    button.textContent = '已有本机监听'
    button.disabled = true
    button.title = '端口已被其他进程监听；不会重复启动 SSH。可直接启动 Agent 复用，或先关闭占用端口的进程。'
  } else {
    button.textContent = `连接${label}`
    button.disabled = false
    button.title = ''
  }
}

function renderProviders(providers) {
  const list = byId('provider-list')
  list.replaceChildren()
  if (!providers.length) {
    const empty = document.createElement('p')
    empty.className = 'empty-state'
    empty.textContent = '尚未配置 MCP Provider。'
    list.append(empty)
    return
  }
  for (const provider of providers) {
    const card = document.createElement('article')
    card.className = 'provider-item'
    const isJianying = provider.adapter === 'jianying-draft-mcp'
    const top = document.createElement('div')
    top.className = 'provider-top'
    const name = document.createElement('div')
    name.className = 'provider-name'
    name.textContent = isJianying ? '剪映草稿 MCP' : provider.id
    const reviewed = provider.review?.approved === true
    const status = tag(!reviewed ? '待审核' : provider.enabled === false ? '已停用' : 'Agent 启动时运行', !reviewed ? 'warn' : provider.enabled === false ? 'neutral' : 'online')
    top.append(name, status)
    const meta = document.createElement('p')
    meta.className = 'provider-meta'
    const toolCount = (provider.capabilities ?? []).reduce((count, capability) => count + capability.operations.length, 0)
    const envCount = provider.mcp?.envKeys?.length ?? 0
    meta.textContent = isJianying
      ? 'jianying-draft-mcp v0.1.1 · 固定 operation：media.edit.jianying/draft.create-preview · 进程随 Agent 启停'
      : `${provider.mcp?.command ?? '未配置可执行文件'} · ${toolCount} 个固定 operation · ${envCount} 个本机环境变量（值已隐藏）`
    const operations = document.createElement('div')
    operations.className = 'quiet-list'
    if (isJianying) {
      const row = document.createElement('div')
      row.className = 'quiet-row'
      row.textContent = '只创建新草稿并等待用户在剪映中预览；不导出或覆盖已有项目。'
      operations.append(row)
    }
    for (const capability of provider.capabilities ?? []) {
      for (const operation of capability.operations ?? []) {
        const row = document.createElement('label')
        row.className = 'quiet-row'
        const label = document.createElement('strong')
        label.textContent = `${capability.id}/${operation.id} ← ${operation.mcpTool}`
        const control = document.createElement('input')
        control.type = 'checkbox'
        control.checked = operation.enabled !== false && capability.enabled !== false
        control.setAttribute('aria-label', `启用 operation ${operation.id}`)
        control.addEventListener('change', () => updateOperation(provider.id, capability.id, operation.id, control.checked))
        row.append(label, control)
        operations.append(row)
      }
    }
    const actions = document.createElement('div')
    actions.className = 'form-actions'
    const toggle = document.createElement('button')
    toggle.type = 'button'
    toggle.className = 'button button-secondary'
    toggle.textContent = !reviewed ? '完成审核后启用' : provider.enabled === false ? '启用配置' : '停用 Provider'
    toggle.disabled = !reviewed
    toggle.addEventListener('click', () => updateProviderEnabled(provider.id, provider.enabled === false))
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.className = 'text-button'
    remove.textContent = '移除'
    remove.addEventListener('click', () => removeProvider(provider.id))
    if (isJianying) {
      const edit = document.createElement('button')
      edit.type = 'button'
      edit.className = 'button button-secondary'
      edit.textContent = '编辑'
      edit.addEventListener('click', () => showJianyingSetup(true))
      actions.append(toggle, edit, remove)
    } else {
      actions.append(toggle, remove)
    }
    card.append(top, meta, operations, actions)
    list.append(card)
  }
}

function showJianyingSetup(edit = false) {
  const settings = edit ? state?.jianyingSettings : undefined
  byId('jianying-asset-root').value = settings?.assetRoot ?? ''
  byId('jianying-workspace').value = settings?.workspace ?? ''
  byId('jianying-draft-root').value = settings?.draftRoot ?? ''
  byId('jianying-network').value = settings?.network ?? 'unknown'
  byId('jianying-review-confirmed').checked = false
  jianyingForm.dataset.editing = edit ? 'true' : 'false'
  render()
  jianyingForm.hidden = false
  jianyingForm.scrollIntoView({ behavior: 'smooth', block: 'start' })
}

function setPage(page) {
  if (!pageInfo[page]) return
  currentPage = page
  document.querySelectorAll('[data-view]').forEach(section => {
    const active = section.dataset.view === page
    section.classList.toggle('active', active)
    section.hidden = !active
  })
  document.querySelectorAll('.nav-item').forEach(button => {
    const active = button.dataset.page === page
    button.classList.toggle('active', active)
    if (active) button.setAttribute('aria-current', 'page')
    else button.removeAttribute('aria-current')
  })
  byId('page-title').textContent = pageInfo[page][0]
  byId('page-description').textContent = pageInfo[page][1]
  if (page === 'logs') void loadLogs()
}

async function refresh() {
  try {
    if (typeof api?.load !== 'function') throw new Error('本机控制模块未加载，请关闭应用后重新打开。')
    state = await withTimeout(api.load(), 8_000, '读取本机配置超过 8 秒；请退出应用后重开，若仍发生请把此提示发给我。')
    if (!state || typeof state !== 'object') throw new Error('本机状态没有返回有效配置，请重新检查。')
    render()
    if (state.settingsFileAvailable === false) {
      showNotice('没有找到桌面端设置文件；当前表单是默认值。请重新打开应用，若仍出现请把此提示发给我。', true)
    }
    if (currentPage === 'logs') await loadLogs()
  } catch (error) {
    showNotice(messageOf(error), true)
  }
}

function messageOf(error) {
  return typeof error?.message === 'string' ? error.message : '本机操作失败'
}

async function saveProfile(nextProfile, token = '') {
  byId('save-status').textContent = '正在校验并保存…'
  byId('save-status').classList.remove('error')
  try {
    const result = await api.save({ profile: nextProfile, token })
    state = result.state
    configurationDirty = true
    render()
    byId('save-status').textContent = '已保存；Agent 运行配置尚未变更。'
    showToast('配置已保存。点击右上角按钮以应用并重启 Agent。')
    return true
  } catch (error) {
    byId('save-status').textContent = messageOf(error)
    byId('save-status').classList.add('error')
    showNotice(messageOf(error), true)
    return false
  }
}

form.addEventListener('submit', async event => {
  event.preventDefault()
  const profile = {
    ...state.profile,
    endpoint: form.elements.endpoint.value.trim(),
    deviceId: form.elements.deviceId.value.trim(),
    refreshIntervalMs: Number(form.elements.refreshIntervalMs.value),
  }
  const saved = await saveProfile(profile, form.elements.token.value)
  if (saved) form.elements.token.value = ''
})

async function updateProviderEnabled(providerId, enabled) {
  const providers = state.profile.providers.map(provider => provider.id === providerId ? { ...provider, enabled } : provider)
  await saveProfile({ ...state.profile, providers })
}

async function updateOperation(providerId, capabilityId, operationId, enabled) {
  const providers = state.profile.providers.map(provider => provider.id !== providerId ? provider : {
    ...provider,
    capabilities: provider.capabilities.map(capability => capability.id !== capabilityId ? capability : {
      ...capability,
      operations: capability.operations.map(operation => operation.id === operationId ? { ...operation, enabled } : operation),
    }),
  })
  await saveProfile({ ...state.profile, providers })
}

async function removeProvider(providerId) {
  if (!confirm(`移除本机 Provider ${providerId}？已保存配置会在确认后变更。`)) return
  const providers = state.profile.providers.filter(provider => provider.id !== providerId)
  await saveProfile({ ...state.profile, providers })
}

byId('show-provider-form').addEventListener('click', () => {
  providerForm.hidden = false
  providerForm.scrollIntoView({ behavior: 'smooth', block: 'start' })
})
byId('cancel-provider').addEventListener('click', () => { providerForm.hidden = true })

byId('show-jianying-form').addEventListener('click', () => showJianyingSetup(Boolean(state?.jianyingSettings)))
byId('cancel-jianying').addEventListener('click', () => {
  jianyingForm.hidden = true
  jianyingForm.dataset.editing = 'false'
  render()
})

document.querySelectorAll('[data-jianying-directory]').forEach(button => button.addEventListener('click', async event => {
  const target = event.currentTarget
  setBusy(target, true, '选择中…')
  try {
    const selected = await api.chooseJianyingDirectory(target.dataset.jianyingDirectory)
    if (selected) byId(`jianying-${target.dataset.jianyingDirectory.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}`).value = selected
  } catch (error) {
    byId('jianying-setup-status').textContent = messageOf(error)
    byId('jianying-setup-status').classList.add('error')
  } finally { setBusy(target, false) }
}))

byId('jianying-form').addEventListener('submit', async event => {
  event.preventDefault()
  const status = byId('jianying-setup-status')
  const button = byId('setup-jianying')
  const network = byId('jianying-network').value
  if (network === 'unknown') {
    status.textContent = '请先核实并选择该项目的网络行为。'
    status.classList.add('error')
    return
  }
  if (!byId('jianying-review-confirmed').checked) {
    status.textContent = '请确认已阅读项目来源、许可证、网络行为和副作用说明。'
    status.classList.add('error')
    return
  }
  status.textContent = '正在准备 Python 环境、检查固定工具并配置 Provider；安装期间不会启动 Agent。'
  status.classList.remove('error')
  setBusy(button, true, '安装与检查中…')
  try {
    const result = await api.setupJianying({
      assetRoot: byId('jianying-asset-root').value.trim(),
      workspace: byId('jianying-workspace').value.trim(),
      draftRoot: byId('jianying-draft-root').value.trim(),
      network,
      reviewConfirmed: true,
    })
    state = result.state
    configurationDirty = true
    jianyingForm.hidden = true
    jianyingForm.dataset.editing = 'false'
    render()
    showToast('剪映 MCP 配置已保存；点击右上角按钮以应用并重启 Agent。')
  } catch (error) {
    status.textContent = messageOf(error)
    status.classList.add('error')
  } finally { setBusy(button, false); render() }
})

function readProviderDraft() {
  const fields = providerForm.elements
  let args
  try { args = JSON.parse(fields.args.value || '[]') } catch { throw new Error('参数必须是 JSON 字符串数组') }
  if (!Array.isArray(args) || !args.every(value => typeof value === 'string')) throw new Error('参数必须是 JSON 字符串数组')
  const env = {}
  for (const line of fields.env.value.split(/\r?\n/).filter(Boolean)) {
    const separator = line.indexOf('=')
    if (separator < 1) throw new Error('环境变量请按 NAME=value 每行填写')
    env[line.slice(0, separator).trim()] = line.slice(separator + 1)
  }
  return {
    id: fields.id.value.trim(),
    capabilityId: fields.capabilityId.value.trim(),
    requiresInteractiveDesktop: fields.requiresInteractiveDesktop.checked,
    review: {
      approved: false,
      source: fields.reviewSource.value.trim(),
      license: fields.reviewLicense.value.trim(),
      network: fields.reviewNetwork.value,
      sideEffects: fields.reviewEffects.value.trim(),
    },
    mcp: { command: fields.command.value.trim(), args, ...(fields.cwd.value.trim() ? { cwd: fields.cwd.value.trim() } : {}), ...(Object.keys(env).length ? { env } : {}) },
    enabled: false,
    capabilities: [],
  }
}

byId('inspect-provider').addEventListener('click', async event => {
  const button = event.currentTarget
  setBusy(button, true, '本机探测中…')
  byId('provider-inspect-status').textContent = '仅在本机启动候选程序；探测不代表审核通过。'
  byId('provider-inspect-status').classList.remove('error')
  try {
    const tools = await api.inspectProvider(readProviderDraft())
    renderDiscoveredTools(tools)
    byId('provider-inspect-status').textContent = `发现 ${tools.length} 个工具；尚未添加到 Agent capability manifest。`
  } catch (error) {
    byId('provider-inspect-status').textContent = messageOf(error)
    byId('provider-inspect-status').classList.add('error')
  } finally {
    setBusy(button, false)
  }
})

function renderDiscoveredTools(tools) {
  const container = byId('discovered-tools')
  container.replaceChildren()
  for (const tool of tools) {
    const row = document.createElement('div')
    row.className = 'tool-row'
    const copy = document.createElement('div')
    const name = document.createElement('strong')
    name.textContent = tool.name
    const description = document.createElement('small')
    description.textContent = `${tool.description ?? '未提供描述'} · ${tool.inputSchemaHash ?? '没有可固定的 JSON schema 指纹'}`
    copy.append(name, description)
    const map = document.createElement('button')
    map.type = 'button'
    map.className = 'button button-secondary'
    map.textContent = '加入待审核映射'
    map.disabled = !tool.inputSchemaHash
    map.addEventListener('click', () => addToolMapping(tool))
    row.append(copy, map)
    container.append(row)
  }
}

function safeOperationId(toolName) {
  const normalized = toolName.toLowerCase().replace(/[^a-z0-9._:-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 110)
  return normalized || `operation-${Date.now()}`
}

function addToolMapping(tool) {
  try {
    const draft = readProviderDraft()
    const providers = [...state.profile.providers]
    let provider = providers.find(item => item.id === draft.id)
    if (!provider) {
      provider = { id: draft.id, enabled: false, review: draft.review, mcp: draft.mcp, requiresInteractiveDesktop: draft.requiresInteractiveDesktop, capabilities: [] }
      providers.push(provider)
    }
    provider.review = draft.review
    provider.mcp = draft.mcp
    provider.requiresInteractiveDesktop = draft.requiresInteractiveDesktop
    let capability = provider.capabilities.find(item => item.id === draft.capabilityId)
    if (!capability) {
      capability = { id: draft.capabilityId, version: '1', enabled: true, operations: [] }
      provider.capabilities.push(capability)
    }
    const operationId = safeOperationId(tool.name)
    if (capability.operations.some(item => item.mcpTool === tool.name)) throw new Error('这个工具已经映射到该 capability')
    capability.operations.push({
      id: operationId, version: '1', input: 'json', output: 'json', idempotent: false, cancellable: false,
      sideEffects: ['provider-defined'], approval: 'local', limits: { timeoutMs: 15_000, maxInputBytes: 65_536, maxOutputBytes: 65_536 },
      mcpTool: tool.name, schemaHash: tool.inputSchemaHash, enabled: true,
    })
    state.profile.providers = providers
    renderProviders(providers)
    showToast(`已加入待审核映射 ${capability.id}/${operationId}；保存前不会发布。`)
  } catch (error) {
    showToast(messageOf(error), true)
  }
}

providerForm.addEventListener('submit', async event => {
  event.preventDefault()
  try {
    const draft = readProviderDraft()
    if (!draft.id || !draft.capabilityId || !draft.mcp.command) throw new Error('请填写 Provider ID、Capability ID 和可执行文件路径')
    const providers = [...state.profile.providers]
    const existing = providers.findIndex(provider => provider.id === draft.id)
    const previous = existing >= 0 ? providers[existing] : undefined
    const review = draft.review
    if (providerForm.elements.reviewConfirmed.checked) {
      if (!review.source || !review.license || review.network === 'unknown' || !review.sideEffects) {
        throw new Error('完成审核需要填写来源、许可证、网络访问和副作用摘要')
      }
      review.approved = true
      review.approvedAt = new Date().toISOString()
    }
    const next = {
      id: draft.id,
      enabled: previous?.enabled ?? false,
      review,
      mcp: draft.mcp,
      requiresInteractiveDesktop: draft.requiresInteractiveDesktop,
      capabilities: previous?.capabilities ?? [],
    }
    if (existing >= 0) providers[existing] = next
    else providers.push(next)
    const saved = await saveProfile({ ...state.profile, providers })
    if (saved) {
      providerForm.hidden = true
      providerForm.reset()
      byId('discovered-tools').replaceChildren()
    }
  } catch (error) {
    showToast(messageOf(error), true)
  }
})

byId('start-button').addEventListener('click', async event => {
  if (!state) {
    showNotice('本机状态尚未加载完成，请点击“重新检查”后再启动 Agent。', true)
    return
  }
  if (['connecting', 'handshaking', 'reconnecting'].includes(state.runtime?.state)) {
    showStartupDialog()
    return
  }
  const button = event.currentTarget
  showStartupDialog()
  setBusy(button, true)
  try {
    const next = configurationDirty || state.runtime?.state === 'online'
      ? await api.restart()
      : await api.start()
    if (next) state = next
    render()
    await refresh()
  } catch (error) {
    startupOperationError = messageOf(error)
    updateStartupDialog()
  } finally {
    setBusy(button, false)
    render()
  }
})

byId('startup-dialog-close').addEventListener('click', () => startupDialog.close())

byId('refresh-button').addEventListener('click', async event => {
  const button = event.currentTarget
  setBusy(button, true)
  try { await refresh() }
  finally { setBusy(button, false) }
})

document.querySelectorAll('.nav-item').forEach(button => button.addEventListener('click', () => setPage(button.dataset.page)))
document.querySelectorAll('[data-go]').forEach(button => button.addEventListener('click', () => setPage(button.dataset.go)))

byId('startup-toggle').addEventListener('change', async event => {
  try {
    const result = await api.setStartup(event.target.checked)
    state.startup.enabled = result.enabled
    state.profile.startAtLogin = result.enabled
    render()
    showToast(result.enabled ? '已启用当前用户登录启动。' : '已关闭当前用户登录启动。')
  } catch (error) { showToast(messageOf(error), true); event.target.checked = !event.target.checked }
})

byId('tray-toggle').addEventListener('change', async event => {
  const saved = await saveProfile({ ...state.profile, minimizeToTray: event.target.checked })
  if (!saved) event.target.checked = !event.target.checked
})

function readTunnelProfile() {
  return {
    ...state.profile,
    ssh: {
      hostAlias: byId('ssh-alias').value.trim() || state.profile.ssh.hostAlias || '',
      agent: { enabled: byId('agent-tunnel-enabled').checked, localPort: Number(byId('agent-local-port').value), targetHost: byId('agent-target-host').value.trim(), targetPort: Number(byId('agent-target-port').value) },
      web: { enabled: byId('web-tunnel-enabled').checked, localPort: Number(byId('web-local-port').value), targetHost: byId('web-target-host').value.trim(), targetPort: Number(byId('web-target-port').value) },
    },
  }
}

async function saveTunnels() {
  const saved = await saveProfile(readTunnelProfile())
  if (saved) await refresh()
  return saved
}

byId('agent-tunnel-button').addEventListener('click', async event => {
  const button = event.currentTarget
  setBusy(button, true)
  try {
    const saved = await saveTunnels()
    if (!saved) return
    if (state.tunnels.agent.state === 'online') await api.stopTunnel('agent')
    else await api.startTunnel('agent')
    await refresh()
  } catch (error) { showNotice(messageOf(error), true) }
  finally { setBusy(button, false); render() }
})

byId('web-tunnel-button').addEventListener('click', async event => {
  const button = event.currentTarget
  setBusy(button, true)
  try {
    const saved = await saveTunnels()
    if (!saved) return
    if (state.tunnels.web.state === 'online') await api.stopTunnel('web')
    else await api.startTunnel('web')
    await refresh()
  } catch (error) { showNotice(messageOf(error), true) }
  finally { setBusy(button, false); render() }
})

byId('open-panel-button').addEventListener('click', async () => {
  try { await api.openPanel(); showToast('Web 面板已在本机浏览器打开。') }
  catch (error) { showNotice(messageOf(error), true) }
})

byId('open-log-folder').addEventListener('click', async () => {
  const error = await api.openLogs()
  if (error) showToast(error, true)
})

async function loadLogs() {
  try {
    const result = await api.readLogs()
    byId('log-output').textContent = result.entries.length ? result.entries.join('\n') : '还没有本机 Agent 日志。'
  } catch (error) { byId('log-output').textContent = messageOf(error) }
}

byId('preview-diagnostics').addEventListener('click', async event => {
  const button = event.currentTarget
  setBusy(button, true, '正在生成…')
  try {
    const result = await api.previewDiagnostics()
    byId('diagnostics-preview').textContent = result.preview
    byId('diagnostics-preview').hidden = false
    byId('copy-diagnostics').disabled = false
    byId('diagnostics-status').textContent = '预览已生成；复制前请检查内容。'
  } catch (error) {
    byId('diagnostics-status').textContent = messageOf(error)
  } finally { setBusy(button, false) }
})

byId('copy-diagnostics').addEventListener('click', async () => {
  try {
    await api.copyDiagnostics()
    byId('diagnostics-status').textContent = '已复制到剪贴板。'
  } catch (error) { byId('diagnostics-status').textContent = messageOf(error) }
})

byId('import-legacy-button').addEventListener('click', async event => {
  const button = event.currentTarget
  setBusy(button, true, '安全导入中…')
  try {
    const result = await api.importLegacy()
    state = result.state
    configurationDirty = true
    render()
    showNotice('旧配置已加密复制到桌面端；原 CLI 配置文件保持不变。')
  } catch (error) { showNotice(messageOf(error), true) }
  finally { setBusy(button, false); render() }
})

if (typeof api?.onStatus === 'function') {
  api.onStatus(next => {
    if (!state || !next?.runtime) return
    if (configurationDirty && next.runtime.state === 'online') configurationDirty = false
    state = next
    render()
  })
}

void refresh()
