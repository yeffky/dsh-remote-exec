const { contextBridge, ipcRenderer } = require('electron')

const invoke = (channel, validate = () => true) => (...args) => {
  if (!validate(args)) return Promise.reject(new TypeError('本机控制请求参数无效'))
  return ipcRenderer.invoke(channel, ...args)
}
const noArguments = args => args.length === 0
const oneTunnelName = args => args.length === 1 && ['agent', 'web'].includes(args[0])
const oneBoolean = args => args.length === 1 && typeof args[0] === 'boolean'
const oneProviderDirectory = args => args.length === 1 && ['assetRoot', 'workspaceRoot'].includes(args[0])
const oneJianyingPath = args => args.length === 1
  && ['command', 'cwd', 'assetRoot', 'workspaceRoot', 'draftRoot', 'jyDraftc', 'jianyingDir'].includes(args[0])
const oneRecord = args => args.length === 1 && args[0] !== null && typeof args[0] === 'object' && !Array.isArray(args[0])
const saveRequest = args => oneRecord(args) && args[0].profile !== null
  && typeof args[0].profile === 'object' && !Array.isArray(args[0].profile)
  && (args[0].token === undefined || typeof args[0].token === 'string')

contextBridge.exposeInMainWorld('localAgent', Object.freeze({
  load: invoke('agent:load', noArguments),
  save: invoke('agent:save', saveRequest),
  start: invoke('agent:start', noArguments),
  stop: invoke('agent:stop', noArguments),
  restart: invoke('agent:restart', noArguments),
  inspectProvider: invoke('provider:inspect', oneRecord),
  chooseProviderDirectory: invoke('provider:choose-directory', oneProviderDirectory),
  saveJianyingProvider: invoke('jianying:save-provider', oneRecord),
  chooseJianyingPath: invoke('jianying:choose-path', oneJianyingPath),
  openLogs: invoke('diagnostics:open-logs', noArguments),
  readLogs: invoke('diagnostics:read-logs', noArguments),
  previewDiagnostics: invoke('diagnostics:preview', noArguments),
  copyDiagnostics: invoke('diagnostics:copy', noArguments),
  setStartup: invoke('startup:set', oneBoolean),
  startTunnel: invoke('tunnel:start', oneTunnelName),
  stopTunnel: invoke('tunnel:stop', oneTunnelName),
  checkPanel: invoke('tunnel:check-panel', noArguments),
  openPanel: invoke('tunnel:open-panel', noArguments),
  importLegacy: invoke('agent:import-legacy', noArguments),
  onStatus(listener) {
    if (typeof listener !== 'function') return () => {}
    const wrapped = (_event, status) => listener(status)
    ipcRenderer.on('agent:status', wrapped)
    return () => ipcRenderer.removeListener('agent:status', wrapped)
  },
}))
