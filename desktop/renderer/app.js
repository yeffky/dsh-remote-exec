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
const jianyingEditForm = byId('jianying-edit-form')
const mappingDialog = byId('mapping-editor')
const mappingForm = byId('mapping-form')
const startupDialog = byId('startup-dialog')
let mappingDraft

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
  const hasJianyingProvider = (profile.providers ?? []).some(provider => provider.adapter === 'jianying-edit-mcp')
  byId('show-jianying-form').textContent = hasJianyingProvider ? '编辑剪映 Provider' : '配置默认剪映 Provider'
  renderConnection(profile)
  renderStartup(profile)
  byId('legacy-import').hidden = !state.legacyConfigAvailable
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
    empty.textContent = '尚未登记 Provider。剪映 Provider 可直接配置，其他 MCP 可添加为通用 Provider。'
    list.append(empty)
    return
  }
  for (const provider of providers) {
    const card = document.createElement('article')
    card.className = 'provider-item'
    const isJianying = provider.adapter === 'jianying-edit-mcp'
    const top = document.createElement('div')
    top.className = 'provider-top'
    const name = document.createElement('div')
    name.className = 'provider-name'
    name.textContent = isJianying ? '剪映编辑 MCP' : provider.id
    const reviewed = provider.review?.approved === true
    const status = tag(!reviewed ? '待审核' : provider.enabled === false ? '已停用' : 'Agent 启动时运行', !reviewed ? 'warn' : provider.enabled === false ? 'neutral' : 'online')
    top.append(name, status)
    const meta = document.createElement('p')
    meta.className = 'provider-meta'
    const toolCount = (provider.capabilities ?? []).reduce((count, capability) => count + capability.operations.length, 0)
    const envCount = provider.mcp?.envKeys?.length ?? 0
      const exposedToolCount = provider.exposedTools?.length ?? 0
    meta.textContent = isJianying
        ? `jianying-edit-mcp v0.3.0 · 保留固定 operation · 通用目录允许 ${exposedToolCount} 个工具 · 进程随 Agent 启停`
        : `${provider.mcp?.command ?? '未配置可执行文件'} · ${toolCount} 个固定 operation · 通用目录允许 ${exposedToolCount} 个工具 · ${envCount} 个本机环境变量（值已隐藏）`
    const operations = document.createElement('div')
    operations.className = 'quiet-list'
    if (isJianying) {
      for (const [label, value] of [
        ['素材目录', provider.jianyingEdit?.assetRoot],
        ['MCP 工作目录', provider.jianyingEdit?.workspaceRoot],
        ['草稿目录', provider.jianyingEdit?.draftRoot],
      ]) {
        const row = document.createElement('div')
        row.className = 'quiet-row'
        row.textContent = `${label}：${value ?? '未配置'}`
        operations.append(row)
      }
      const note = document.createElement('div')
      note.className = 'quiet-row'
      note.textContent = '只生成新的剪映预览草稿，不导出或覆盖已有项目。'
      operations.append(note)
    }
    for (const capability of provider.capabilities ?? []) {
      for (const operation of capability.operations ?? []) {
        const row = document.createElement('div')
        row.className = 'quiet-row'
        const label = document.createElement('strong')
        label.textContent = `${capability.id}/${operation.id} ← ${operation.mcpTool}`
        const control = document.createElement('input')
        control.type = 'checkbox'
        control.checked = operation.enabled !== false && capability.enabled !== false
        control.setAttribute('aria-label', `启用 operation ${operation.id}`)
        control.addEventListener('change', () => updateOperation(provider.id, capability.id, operation.id, control.checked))
        const editMapping = document.createElement('button')
        editMapping.type = 'button'
        editMapping.className = 'text-button'
        editMapping.textContent = '编辑映射'
        editMapping.addEventListener('click', () => openMappingEditor(undefined, { provider, capability, operation }))
        row.append(label, editMapping, control)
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
    if (isJianying) {
      const edit = document.createElement('button')
      edit.type = 'button'
      edit.className = 'button button-secondary'
      edit.textContent = '配置'
      edit.addEventListener('click', () => showJianyingEditor())
      actions.append(edit, toggle)
    } else {
      const edit = document.createElement('button')
      edit.type = 'button'
      edit.className = 'button button-secondary'
      edit.textContent = '编辑配置'
      edit.addEventListener('click', () => showProviderEditor(provider))
      const remove = document.createElement('button')
      remove.type = 'button'
      remove.className = 'text-button'
      remove.textContent = '移除'
      remove.addEventListener('click', () => removeProvider(provider.id))
      actions.append(edit, toggle, remove)
    }
    card.append(top, meta, operations, actions)
    list.append(card)
  }
}

function showJianyingEditor() {
  const settings = state?.jianyingSettings ?? {}
  for (const field of ['command', 'cwd', 'assetRoot', 'workspaceRoot', 'draftRoot', 'jyDraftc', 'jianyingDir']) {
    jianyingEditForm.elements[field].value = settings[field] ?? ''
  }
  jianyingEditForm.elements.exposedTools.value = (settings.exposedTools ?? []).join('\n')
  byId('jianying-discovered-tools').replaceChildren()
  const configured = settings.configured === true
  byId('jianying-edit-title').textContent = configured ? '编辑剪映 Provider' : '配置默认剪映 Provider'
  byId('jianying-edit-status').textContent = ''
  byId('jianying-edit-status').classList.remove('error')
  jianyingEditForm.hidden = false
  jianyingEditForm.scrollIntoView({ behavior: 'smooth', block: 'start' })
}

byId('inspect-jianying-provider').addEventListener('click', async event => {
  const button = event.currentTarget
  const fields = jianyingEditForm.elements
  const status = byId('jianying-edit-status')
  setBusy(button, true, '本机探测中…')
  status.textContent = '仅在本机启动候选程序探测工具。'
  status.classList.remove('error')
  try {
    const tools = await api.inspectProvider({
      id: 'dsh.jianying.local',
      requiresInteractiveDesktop: true,
      capabilities: [],
      mcp: {
        command: fields.command.value.trim(),
        args: ['-m', 'jianying_edit_mcp.mcp_server'],
        cwd: fields.cwd.value.trim(),
        env: { JYC_JY_DRAFTC: fields.jyDraftc.value.trim(), JYC_JIANYING_DIR: fields.jianyingDir.value.trim() },
      },
    })
    const selected = new Set(fields.exposedTools.value.split(/\r?\n/).map(value => value.trim()).filter(Boolean))
    const container = byId('jianying-discovered-tools')
    container.replaceChildren()
    for (const tool of tools) {
      const row = document.createElement('label')
      row.className = 'tool-row'
      const checkbox = document.createElement('input')
      checkbox.type = 'checkbox'
      checkbox.checked = selected.has(tool.name)
      checkbox.setAttribute('aria-label', `允许暴露剪映工具 ${tool.name}`)
      const name = document.createElement('strong')
      name.textContent = tool.name
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) selected.add(tool.name)
        else selected.delete(tool.name)
        fields.exposedTools.value = [...selected].join('\n')
      })
      row.append(checkbox, name)
      container.append(row)
    }
    status.textContent = `发现 ${tools.length} 个工具，请逐项勾选允许进入通用 MCP 目录的工具。`
  } catch (error) {
    status.textContent = messageOf(error)
    status.classList.add('error')
  } finally { setBusy(button, false) }
})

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
  showProviderEditor()
})
byId('cancel-provider').addEventListener('click', () => { providerForm.hidden = true })

function showProviderEditor(provider) {
  providerForm.reset()
  const fields = providerForm.elements
  if (provider) {
    fields.id.value = provider.id
    fields.id.readOnly = true
    fields.capabilityId.value = ''
    fields.command.value = provider.mcp?.command ?? ''
    fields.args.value = JSON.stringify(provider.mcp?.args ?? [])
    fields.cwd.value = provider.mcp?.cwd ?? ''
    fields.env.value = ''
    fields.assetRoot.value = provider.sandbox?.assetRoot ?? ''
    fields.workspaceRoot.value = provider.sandbox?.workspaceRoot ?? ''
    fields.exposedTools.value = (provider.exposedTools ?? []).join('\n')
    fields.reviewSource.value = provider.review?.source ?? ''
    fields.reviewLicense.value = provider.review?.license ?? ''
    fields.reviewNetwork.value = provider.review?.network ?? 'unknown'
    fields.reviewEffects.value = provider.review?.sideEffects ?? ''
    fields.requiresInteractiveDesktop.checked = provider.requiresInteractiveDesktop !== false
    fields.reviewConfirmed.checked = false
    byId('provider-form-title').textContent = `编辑 MCP Provider · ${provider.id}`
    byId('provider-form-description').textContent = '环境变量值不会回显。保存时保留已加密的现有凭据。'
  } else {
    fields.id.readOnly = false
    fields.capabilityId.value = ''
    byId('provider-form-title').textContent = '添加 MCP Provider'
    byId('provider-form-description').textContent = '配置只保存在本机；环境变量值加密保存且不会回显。'
  }
  providerForm.hidden = false
  providerForm.scrollIntoView({ behavior: 'smooth', block: 'start' })
}

byId('show-jianying-form').addEventListener('click', showJianyingEditor)
byId('cancel-jianying-edit').addEventListener('click', () => { jianyingEditForm.hidden = true })

document.querySelectorAll('[data-jianying-path]').forEach(button => button.addEventListener('click', async event => {
  const target = event.currentTarget
  setBusy(target, true, '选择中…')
  try {
    const selected = await api.chooseJianyingPath(target.dataset.jianyingPath)
    if (selected) jianyingEditForm.elements[target.dataset.jianyingPath].value = selected
  } catch (error) { showToast(messageOf(error), true) }
  finally { setBusy(target, false) }
}))

jianyingEditForm.addEventListener('submit', async event => {
  event.preventDefault()
  const button = byId('save-jianying-edit')
  const status = byId('jianying-edit-status')
  status.textContent = '正在校验路径并保存…'
  status.classList.remove('error')
  setBusy(button, true, '保存中…')
  try {
    const fields = jianyingEditForm.elements
    const result = await api.saveJianyingProvider({
      command: fields.command.value.trim(),
      cwd: fields.cwd.value.trim(),
      assetRoot: fields.assetRoot.value.trim(),
      workspaceRoot: fields.workspaceRoot.value.trim(),
      draftRoot: fields.draftRoot.value.trim(),
      jyDraftc: fields.jyDraftc.value.trim(),
      jianyingDir: fields.jianyingDir.value.trim(),
      exposedTools: [...new Set(fields.exposedTools.value.split(/\r?\n/).map(value => value.trim()).filter(Boolean))],
    })
    state = result.state
    configurationDirty = true
    jianyingEditForm.hidden = true
    render()
    showToast('剪映 Provider 配置已保存；重启 Agent 后应用更改。')
  } catch (error) {
    status.textContent = messageOf(error)
    status.classList.add('error')
  } finally { setBusy(button, false) }
})

document.querySelectorAll('[data-provider-directory]').forEach(button => button.addEventListener('click', async event => {
  const target = event.currentTarget
  setBusy(target, true, '选择中…')
  try {
    const selected = await api.chooseProviderDirectory(target.dataset.providerDirectory)
    if (selected) providerForm.elements[target.dataset.providerDirectory].value = selected
  } catch (error) { showToast(messageOf(error), true) }
  finally { setBusy(target, false) }
}))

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
  const sandbox = {
    ...(fields.assetRoot.value.trim() ? { assetRoot: fields.assetRoot.value.trim() } : {}),
    ...(fields.workspaceRoot.value.trim() ? { workspaceRoot: fields.workspaceRoot.value.trim() } : {}),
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
    exposedTools: [...new Set(fields.exposedTools.value.split(/\r?\n/).map(value => value.trim()).filter(Boolean))],
    ...(Object.keys(sandbox).length ? { sandbox } : {}),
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
    if (tool.inputSchema) {
      const schemaDetails = document.createElement('details')
      const schemaSummary = document.createElement('summary')
      schemaSummary.textContent = '查看已清理的输入 schema'
      const schemaText = document.createElement('pre')
      schemaText.textContent = JSON.stringify(tool.inputSchema, null, 2)
      schemaDetails.append(schemaSummary, schemaText)
      copy.append(schemaDetails)
    }
    const map = document.createElement('button')
    map.type = 'button'
    map.className = 'button button-secondary'
    map.textContent = '配置 operation 映射'
    map.disabled = !tool.inputSchemaHash || !tool.inputSchema
    map.addEventListener('click', () => openMappingEditor(tool))
    row.append(copy, map)
    container.append(row)
  }
}

function safeOperationId(toolName) {
  const normalized = toolName.toLowerCase().replace(/[^a-z0-9._:-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 110)
  return normalized || `operation-${Date.now()}`
}

function openMappingEditor(tool, existing) {
  try {
    const currentProvider = existing?.provider
    const providerDraft = currentProvider ? undefined : readProviderDraft()
    mappingDraft = {
      providerId: currentProvider?.id ?? providerDraft.id,
      providerDraft,
      tool: tool ?? { name: existing.operation.mcpTool, inputSchemaHash: existing.operation.schemaHash },
      existing,
    }
    const fields = mappingForm.elements
    const operation = existing?.operation
    const defaultTextOutput = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false }
    fields.capabilityId.value = existing?.capability.id ?? providerDraft.capabilityId
    fields.capabilityVersion.value = existing?.capability.version ?? '1'
    fields.operationId.value = operation?.id ?? safeOperationId(tool.name)
    fields.operationVersion.value = operation?.version ?? '1'
    fields.approval.value = operation?.approval ?? 'local'
    fields.sideEffects.value = JSON.stringify(operation?.sideEffects ?? ['provider-defined'])
    fields.inputSchema.value = JSON.stringify(operation?.inputSchema ?? tool.inputSchema, null, 2)
    fields.outputSchema.value = JSON.stringify(operation?.outputSchema ?? (tool.outputSchema?.type === 'object' ? tool.outputSchema : defaultTextOutput), null, 2)
    fields.argumentMap.value = operation?.argumentMap === undefined ? '' : JSON.stringify(operation.argumentMap, null, 2)
    fields.outputMap.value = operation?.outputMap === undefined ? '' : JSON.stringify(operation.outputMap, null, 2)
    fields.timeoutMs.value = String(operation?.limits.timeoutMs ?? 15_000)
    fields.maxInputBytes.value = String(operation?.limits.maxInputBytes ?? 65_536)
    fields.maxOutputBytes.value = String(operation?.limits.maxOutputBytes ?? 65_536)
    fields.idempotent.checked = operation?.idempotent ?? false
    fields.cancellable.checked = operation?.cancellable ?? false
    byId('mapping-title').textContent = operation ? '编辑 MCP operation 映射' : '配置 MCP operation 映射'
    byId('mapping-tool-name').textContent = `${mappingDraft.providerId} · ${mappingDraft.tool.name} · ${mappingDraft.tool.inputSchemaHash ?? '缺少 schema 指纹'}`
    byId('mapping-status').textContent = ''
    byId('mapping-status').classList.remove('error')
    mappingDialog.showModal()
  } catch (error) { showToast(messageOf(error), true) }
}

function parseOptionalObject(text, label) {
  if (!text.trim()) return undefined
  let value
  try { value = JSON.parse(text) } catch { throw new Error(`${label} 不是有效 JSON`) }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} 必须是 JSON object`)
  return value
}

mappingForm.addEventListener('submit', async event => {
  event.preventDefault()
  const status = byId('mapping-status')
  try {
    if (!mappingDraft?.tool?.inputSchemaHash) throw new Error('MCP 工具缺少 schema 指纹，不能保存映射')
    const fields = mappingForm.elements
    let inputSchema
    let outputSchema
    let sideEffects
    try { inputSchema = JSON.parse(fields.inputSchema.value); outputSchema = JSON.parse(fields.outputSchema.value); sideEffects = JSON.parse(fields.sideEffects.value) }
    catch { throw new Error('输入/输出 schema 与副作用标签必须是有效 JSON') }
    if (!Array.isArray(sideEffects) || !sideEffects.every(item => typeof item === 'string' && item.length > 0)) throw new Error('副作用标签必须是字符串数组')
    const argumentMap = parseOptionalObject(fields.argumentMap.value, '参数映射')
    const outputMap = parseOptionalObject(fields.outputMap.value, '输出投影')
    const limits = {
      timeoutMs: Number(fields.timeoutMs.value),
      maxInputBytes: Number(fields.maxInputBytes.value),
      maxOutputBytes: Number(fields.maxOutputBytes.value),
    }
    if (!Number.isSafeInteger(limits.timeoutMs) || limits.timeoutMs < 1_000 || limits.timeoutMs > 300_000
      || !Number.isSafeInteger(limits.maxInputBytes) || limits.maxInputBytes < 1 || limits.maxInputBytes > 1_048_576
      || !Number.isSafeInteger(limits.maxOutputBytes) || limits.maxOutputBytes < 1 || limits.maxOutputBytes > 1_048_576) {
      throw new Error('Operation 限制超出允许范围')
    }
    const capabilityId = fields.capabilityId.value.trim()
    const operationId = fields.operationId.value.trim()
    if (!capabilityId || !operationId || !fields.capabilityVersion.value.trim() || !fields.operationVersion.value.trim()) {
      throw new Error('Capability 和 operation ID / 版本不能为空')
    }
    const operation = {
      id: operationId,
      version: fields.operationVersion.value.trim(),
      input: 'json', output: 'json',
      idempotent: fields.idempotent.checked,
      cancellable: fields.cancellable.checked,
      sideEffects,
      approval: fields.approval.value,
      limits,
      inputSchema,
      outputSchema,
      ...(argumentMap === undefined ? {} : { argumentMap }),
      ...(outputMap === undefined ? {} : { outputMap }),
      mcpTool: mappingDraft.tool.name,
      schemaHash: mappingDraft.tool.inputSchemaHash,
      enabled: mappingDraft.existing?.operation.enabled ?? true,
    }
    const originalProviders = structuredClone(state.profile.providers)
    const providers = structuredClone(state.profile.providers)
    let provider = providers.find(item => item.id === mappingDraft.providerId)
    if (!provider) {
      const draft = mappingDraft.providerDraft
      if (!draft) throw new Error('找不到 MCP Provider 配置')
      provider = { id: draft.id, enabled: false, review: draft.review, mcp: draft.mcp, sandbox: draft.sandbox,
        requiresInteractiveDesktop: draft.requiresInteractiveDesktop, capabilities: [] }
      providers.push(provider)
    }
    if (mappingDraft.providerDraft) {
      provider.review = mappingDraft.providerDraft.review
      provider.mcp = mappingDraft.providerDraft.mcp
      provider.sandbox = mappingDraft.providerDraft.sandbox
      provider.requiresInteractiveDesktop = mappingDraft.providerDraft.requiresInteractiveDesktop
    }
    let capability = provider.capabilities.find(item => item.id === capabilityId)
    if (!capability) {
      capability = { id: capabilityId, version: fields.capabilityVersion.value.trim(), enabled: true, operations: [] }
      provider.capabilities.push(capability)
    }
    const editingSameCapability = mappingDraft.existing?.capability.id === capabilityId
    if (capability.operations.some(item => item.id === operation.id
      && !(editingSameCapability && item.id === mappingDraft.existing?.operation.id))) {
      throw new Error('该 capability 已存在相同 operation ID')
    }
    if (capability.operations.some(item => item.mcpTool === operation.mcpTool
      && !(editingSameCapability && item.id === mappingDraft.existing?.operation.id))) {
      throw new Error('该 MCP tool 已映射到此 capability')
    }
    capability.version = fields.capabilityVersion.value.trim()
    if (mappingDraft.existing) {
      const { provider: _provider, capability: _capability, operation: current } = mappingDraft.existing
      const storedProvider = providers.find(item => item.id === _provider.id)
      const previousCapability = storedProvider?.capabilities.find(item => item.id === _capability.id)
      const index = previousCapability?.operations.findIndex(item => item.id === current.id && item.mcpTool === current.mcpTool)
      if (!previousCapability || index === undefined || index < 0) throw new Error('原 operation 映射已变化，请刷新后重试')
      if (previousCapability === capability) previousCapability.operations[index] = operation
      else {
        previousCapability.operations.splice(index, 1)
        capability.operations.push(operation)
        if (previousCapability.operations.length === 0) storedProvider.capabilities = storedProvider.capabilities.filter(item => item !== previousCapability)
      }
    } else capability.operations.push(operation)
    state.profile.providers = providers
    if (mappingDraft.existing) {
      const saved = await saveProfile({ ...state.profile, providers })
      if (!saved) {
        state.profile.providers = originalProviders
        renderProviders(originalProviders)
        return
      }
      mappingDialog.close()
      showToast(`已保存并重新审核 ${capabilityId}/${operationId} 映射。`)
    } else {
      renderProviders(providers)
      mappingDialog.close()
      showToast(`已配置 ${capabilityId}/${operationId} 映射；请提交 Provider 表单以保存并审核。`)
    }
  } catch (error) {
    status.textContent = messageOf(error)
    status.classList.add('error')
  }
})

byId('cancel-mapping').addEventListener('click', () => mappingDialog.close())

providerForm.addEventListener('submit', async event => {
  event.preventDefault()
  try {
    const draft = readProviderDraft()
    if (!draft.id || !draft.mcp.command) throw new Error('请填写 Provider ID 和可执行文件路径')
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
      exposedTools: draft.exposedTools,
      sandbox: draft.sandbox,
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
