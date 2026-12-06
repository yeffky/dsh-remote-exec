/** Small stdio MCP adapter used by the standalone Windows execution Agent. */
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createInterface, type Interface } from 'node:readline'
import { promisify } from 'node:util'
import type { JsonValue } from '../shared/protocol.ts'

const execFileAsync = promisify(execFile)

interface PendingRequest {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly timer: NodeJS.Timeout
  readonly cleanup: () => void
}

/** Local MCP server process settings. Values come from the protected host config, never a cloud invocation. */
export interface McpStdioConfig {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
}

/** A tool allowlist entry mapping a stable operation ID to one local MCP tool name. */
export interface McpToolBinding {
  readonly operationId: string
  readonly toolName: string
}

export interface InspectedMcpTool {
  readonly name: string
  readonly description?: string
  readonly inputSchemaHash?: string
}

/** Own one stdio MCP process and expose only configured tool names. */
export class McpStdioClient {
  private child: ChildProcessWithoutNullStreams | undefined
  private lines: Interface | undefined
  private nextId = 1
  private readonly pending = new Map<number, PendingRequest>()
  private availableTools = new Set<string>()
  private availableToolSchemas = new Map<string, JsonValue>()
  private availableToolDescriptions = new Map<string, string>()
  private starting: Promise<void> | undefined

  /** Create a client that starts its configured MCP server on first health probe or call. */
  constructor(private readonly config: McpStdioConfig, private readonly requestTimeoutMs = 15_000) {}

  /** Start and initialize the local MCP server; return its current declared tool names. */
  async tools(): Promise<ReadonlySet<string>> {
    await this.ensureStarted()
    const result = await this.request('tools/list', {})
    if (!isRecord(result) || !Array.isArray(result.tools)) throw new Error('MCP server returned an invalid tools/list result')
    const names = result.tools.flatMap(item => isRecord(item) && typeof item.name === 'string' ? [item.name] : [])
    this.availableTools = new Set(names)
    this.availableToolDescriptions = new Map(result.tools.flatMap(item => {
      if (!isRecord(item) || typeof item.name !== 'string' || typeof item.description !== 'string') return []
      return [[item.name, item.description.slice(0, 2_000)] as const]
    }))
    this.availableToolSchemas = new Map(result.tools.flatMap(item => {
      if (!isRecord(item) || typeof item.name !== 'string' || !isJsonValue(item.inputSchema)) return []
      return [[item.name, item.inputSchema] as const]
    }))
    return new Set(this.availableTools)
  }

  /**
   * Return the reviewed fingerprint of one advertised tool's JSON input schema.
   * @param toolName Name of a tool returned by the current server.
   * @returns A canonical SHA-256 fingerprint, or undefined when no JSON schema is advertised.
   */
  async toolInputSchemaHash(toolName: string): Promise<string | undefined> {
    await this.ensureStarted()
    if (!this.availableTools.has(toolName)) await this.tools()
    const schema = this.availableToolSchemas.get(toolName)
    if (schema === undefined) return undefined
    return `sha256-${createHash('sha256').update(canonicalJson(schema)).digest('hex')}`
  }

  /** Return a bounded, secret-free summary for a local operator review screen. */
  async inspectTools(): Promise<readonly InspectedMcpTool[]> {
    await this.tools()
    return [...this.availableTools].sort().map(name => {
      const schema = this.availableToolSchemas.get(name)
      const description = this.availableToolDescriptions.get(name)
      return {
        name,
        ...(description === undefined ? {} : { description }),
        ...(schema === undefined ? {} : { inputSchemaHash: `sha256-${createHash('sha256').update(canonicalJson(schema)).digest('hex')}` }),
      }
    })
  }

  /** Call one configured MCP tool and return only structured JSON data. */
  async callTool(toolName: string, input: Readonly<Record<string, JsonValue>>, signal: AbortSignal,
    timeoutMs = this.requestTimeoutMs): Promise<Readonly<Record<string, JsonValue>>> {
    await this.ensureStarted()
    if (!this.availableTools.has(toolName)) await this.tools()
    if (!this.availableTools.has(toolName)) throw new Error('configured MCP tool is not currently advertised')
    const result = await this.request('tools/call', { name: toolName, arguments: input }, signal, timeoutMs)
    if (!isRecord(result) || result.isError === true) throw new Error('MCP tool reported a failure')
    if (isRecord(result.structuredContent)) return toJsonObject(result.structuredContent)
    if (!Array.isArray(result.content)) throw new Error('MCP tool returned no structured content')
    const text = result.content.flatMap(item => isRecord(item) && item.type === 'text' && typeof item.text === 'string'
      ? [item.text] : [])
    return { text: text.join('\n') }
  }

  /** Stop the configured child process and reject requests that were waiting on it. */
  async close(): Promise<void> {
    const child = this.child
    this.child = undefined
    this.lines?.close()
    this.lines = undefined
    this.availableTools.clear()
    this.availableToolSchemas.clear()
    this.availableToolDescriptions.clear()
    if (child === undefined) return
    for (const [id, request] of this.pending) {
      clearTimeout(request.timer)
      request.cleanup()
      request.reject(new Error('MCP server was stopped'))
      this.pending.delete(id)
    }
    await terminateChild(child)
    await new Promise<void>(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) resolve()
      else child.once('exit', () => resolve())
    })
  }

  private async ensureStarted(): Promise<void> {
    if (this.child !== undefined && this.child.exitCode === null && this.child.signalCode === null) {
      if (this.starting !== undefined) await this.starting
      return
    }
    if (this.starting !== undefined) return this.starting
    this.starting = this.startProcess()
    try { await this.starting } finally { this.starting = undefined }
  }

  private async startProcess(): Promise<void> {
    const child = spawn(this.config.command, [...this.config.args], {
      ...(this.config.cwd === undefined ? {} : { cwd: this.config.cwd }),
      env: buildMcpEnvironment(this.config.env ?? {}),
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    })
    this.child = child
    const lines = createInterface({ input: child.stdout })
    this.lines = lines
    lines.on('line', line => this.onLine(line))
    child.on('exit', () => {
      if (this.child !== child) return
      this.child = undefined
      this.lines?.close()
      this.lines = undefined
      this.availableTools.clear()
      this.availableToolSchemas.clear()
      this.availableToolDescriptions.clear()
      for (const [id, request] of this.pending) {
        clearTimeout(request.timer)
        request.reject(new Error('MCP server exited'))
        this.pending.delete(id)
      }
    })
    child.on('error', error => { this.rejectAll(error) })
    const initialized = await this.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'dsh-remote-exec-windows-agent', version: '0.1.0' },
    })
    if (!isRecord(initialized) || typeof initialized.protocolVersion !== 'string') {
      await this.close()
      throw new Error('MCP server did not complete initialization')
    }
    this.notify('notifications/initialized', {})
  }

  private request(method: string, params: unknown, signal?: AbortSignal, timeoutMs = this.requestTimeoutMs): Promise<unknown> {
    const child = this.child
    if (child === undefined || child.exitCode !== null || child.signalCode !== null) return Promise.reject(new Error('MCP server is not running'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        signal?.removeEventListener('abort', abort)
        void this.close()
        reject(new Error(`MCP ${method} request timed out`))
      }, timeoutMs)
      const abort = (): void => {
        const pending = this.pending.get(id)
        if (pending === undefined) return
        this.pending.delete(id)
        clearTimeout(pending.timer)
        pending.cleanup()
        void this.close()
        reject(signal?.reason instanceof Error ? signal.reason : new Error('MCP request cancelled'))
      }
      this.pending.set(id, { resolve, reject, timer, cleanup: () => signal?.removeEventListener('abort', abort) })
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) abort()
      try { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`) }
      catch (error) { abort(); reject(error instanceof Error ? error : new Error(String(error))) }
    })
  }

  private notify(method: string, params: unknown): void {
    const child = this.child
    if (child !== undefined && child.exitCode === null) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }

  private onLine(line: string): void {
    let value: unknown
    try { value = JSON.parse(line) } catch { return }
    if (!isRecord(value) || typeof value.id !== 'number') return
    const pending = this.pending.get(value.id)
    if (pending === undefined) return
    this.pending.delete(value.id)
    clearTimeout(pending.timer)
    pending.cleanup()
    if (isRecord(value.error)) pending.reject(new Error('MCP server returned an error'))
    else pending.resolve(value.result)
  }

  private rejectAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.cleanup()
      pending.reject(error)
      this.pending.delete(id)
    }
  }
}

function buildMcpEnvironment(configured: Readonly<Record<string, string>>): Record<string, string> {
  const env: Record<string, string> = {}
  const allowed = process.platform === 'win32'
    ? ['PATH', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES']
    : ['PATH', 'HOME', 'TMPDIR']
  for (const name of allowed) {
    const value = process.env[name]
    if (value !== undefined) env[name] = value
  }
  for (const [name, value] of Object.entries(configured)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof value !== 'string') throw new TypeError('invalid configured MCP environment variable')
    env[name] = value
  }
  return env
}

async function terminateChild(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32' && child.pid !== undefined) {
    try {
      await execFileAsync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5_000 })
      return
    } catch {
      // Fall back to terminating the direct child when taskkill cannot reach the process tree.
    }
  }
  child.kill()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every(isJsonValue)
  return isRecord(value) && Object.values(value).every(isJsonValue)
}

function canonicalJson(value: JsonValue): string {
  if (isJsonObject(value)) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key]!)}`).join(',')}}`
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  return JSON.stringify(value)
}

function isJsonObject(value: JsonValue): value is Readonly<Record<string, JsonValue>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function toJsonObject(value: Record<string, unknown>): Readonly<Record<string, JsonValue>> {
  const encoded = JSON.stringify(value)
  const parsed: unknown = JSON.parse(encoded)
  if (!isRecord(parsed)) throw new TypeError('MCP structured output must be an object')
  return parsed as Readonly<Record<string, JsonValue>>
}
