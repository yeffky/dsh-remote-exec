export type AgentState = {
  configured: boolean
  hasToken: boolean
  settingsFileAvailable: boolean
  profile: {
    endpoint: string
    deviceId: string
    refreshIntervalMs: number
    providers: readonly Record<string, unknown>[]
    ssh: Record<string, unknown>
    startAtLogin: boolean
    minimizeToTray: boolean
  }
  runtime: { state: string; updatedAt: string; reason?: string }
  capabilities: readonly Record<string, unknown>[]
  capabilityHealth: string
  tunnels: Record<string, { state: string; updatedAt?: string; reason?: string }>
  startup: { enabled: boolean; supported: boolean }
  legacyConfigAvailable: boolean
  secureStorageAvailable: boolean
  jianyingSettings: {
    configured: boolean
    command: string
    cwd: string
    assetRoot: string
    workspaceRoot: string
    draftRoot: string
    jyDraftc: string
    jianyingDir: string
  }
}

/** The intentionally narrow Renderer-to-main-process control surface. */
export interface LocalAgentControl {
  load(): Promise<AgentState>
  save(input: { profile: Record<string, unknown>; token?: string }): Promise<{ saved: true; state: AgentState }>
  start(): Promise<AgentState>
  stop(): Promise<AgentState>
  restart(): Promise<AgentState>
  inspectProvider(provider: Record<string, unknown>): Promise<readonly {
    name: string
    description?: string
    inputSchemaHash?: string
    inputSchema?: Readonly<Record<string, unknown>>
    outputSchema?: Readonly<Record<string, unknown>>
  }[]>
  chooseProviderDirectory(field: 'assetRoot' | 'workspaceRoot'): Promise<string | undefined>
  saveJianyingProvider(input: {
    command: string
    cwd: string
    assetRoot: string
    workspaceRoot: string
    draftRoot: string
    jyDraftc: string
    jianyingDir: string
  }): Promise<{ saved: true; state: AgentState }>
  chooseJianyingPath(field: 'command' | 'cwd' | 'assetRoot' | 'workspaceRoot' | 'draftRoot' | 'jyDraftc' | 'jianyingDir'): Promise<string | undefined>
  openLogs(): Promise<string>
  readLogs(): Promise<{ entries: string[] }>
  previewDiagnostics(): Promise<{ preview: string }>
  copyDiagnostics(): Promise<{ copied: true }>
  setStartup(enabled: boolean): Promise<{ enabled: boolean }>
  startTunnel(name: 'agent' | 'web'): Promise<{ state: string; updatedAt?: string; reason?: string }>
  stopTunnel(name: 'agent' | 'web'): Promise<{ state: string; updatedAt?: string; reason?: string }>
  checkPanel(): Promise<{ reachable: boolean; statusCode?: number; reason?: string }>
  openPanel(): Promise<{ reachable: true; statusCode: number }>
  importLegacy(): Promise<{ imported: true; legacyFilePreserved: true; state: AgentState }>
  onStatus(listener: (status: AgentState) => void): () => void
}

declare global {
  interface Window {
    readonly localAgent: LocalAgentControl
  }
}
