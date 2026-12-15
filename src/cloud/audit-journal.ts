/** Retained local JSONL records for remote execution authorization and outcomes. */
import { appendFileSync, chmodSync, lstatSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import type { RemoteShellAuditEntry } from './shell-remote.ts'
import type { EnvironmentAuditEntry, McpAuditEntry } from './hub.ts'

const DAY_MS = 24 * 60 * 60 * 1_000
const AUDIT_FILE = /^execution-(\d{4}-\d{2}-\d{2})\.jsonl$/

/** Append structured audit entries and remove expired daily files. */
export class AuditJournal {
  private readonly directory: string | undefined
  private readonly retentionDays: number

  constructor(directory: string, retentionDays: number) {
    if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3_650) {
      throw new RangeError('audit retention must be an integer from 1 through 3650 days')
    }
    this.directory = directory === '' ? undefined : directory
    this.retentionDays = retentionDays
    if (this.directory !== undefined) this.initialize()
  }

  /** Persist one already-redacted entry before the caller starts remote work. */
  append(entry: RemoteShellAuditEntry | EnvironmentAuditEntry | McpAuditEntry): void {
    if (this.directory === undefined) return
    const day = new Date().toISOString().slice(0, 10)
    const path = join(this.directory, `execution-${day}.jsonl`)
    appendFileSync(path, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 })
    chmodSync(path, 0o600)
  }

  private initialize(): void {
    const directory = this.directory!
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    if (!lstatSync(directory).isDirectory()) throw new Error('audit directory must be a directory, not a symlink or file')
    chmodSync(directory, 0o700)
    const cutoff = new Date(Date.now() - (this.retentionDays - 1) * DAY_MS).toISOString().slice(0, 10)
    for (const name of readdirSync(directory)) {
      const match = AUDIT_FILE.exec(name)
      if (match === null || match[1]! >= cutoff) continue
      const path = join(directory, name)
      if (lstatSync(path).isFile()) unlinkSync(path)
    }
  }
}
