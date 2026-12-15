/** Fixed adapter for the pinned jianying-draft-mcp v0.1.1 provider. */
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdtempSync, opendirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { extname, isAbsolute, join, relative, sep } from 'node:path'
import type { LocalCapabilityProvider } from './capability-registry.ts'
import type { McpStdioClient } from './mcp-stdio.ts'
import type { OperationDescriptor } from '../shared/capabilities.ts'
import type { JsonValue } from '../shared/protocol.ts'

const TOOL_SCHEMA_HASH_KEYS = {
  getCapabilities: 'get_capabilities',
  validatePlan: 'validate_draft_plan',
  createDraft: 'create_draft',
  installDraft: 'install_draft',
} as const

/** Local paths and reviewed tool-schema fingerprints required by this adapter. */
export interface JianyingDraftAdapterConfig {
  readonly assetRoot: string
  readonly toolSchemaHashes: Readonly<Record<keyof typeof TOOL_SCHEMA_HASH_KEYS, string>>
}

const operation: OperationDescriptor = {
  id: 'draft.create-preview',
  version: '1',
  input: 'json',
  output: 'json',
  idempotent: false,
  cancellable: false,
  sideEffects: ['create-new-jianying-draft'],
  approval: 'user',
  limits: { timeoutMs: 300_000, maxInputBytes: 65_536, maxOutputBytes: 8_192 },
}

export const jianyingAssetsListOperation: OperationDescriptor = {
  id: 'assets.list',
  version: '1',
  input: 'json',
  output: 'json',
  idempotent: true,
  cancellable: false,
  sideEffects: [],
  approval: 'user',
  limits: { timeoutMs: 300_000, maxInputBytes: 8192, maxOutputBytes: 96 * 1024 },
}

const mediaExtensions = new Set(['.mp4', '.mov', '.m4v', '.mkv', '.avi', '.webm', '.mp3', '.wav', '.m4a', '.aac',
  '.flac', '.jpg', '.jpeg', '.png', '.webp', '.gif'])

/**
 * Register scoped media discovery and validated draft creation.
 * @param providerId Stable local provider identity.
 * @param client Stdio client for the locally configured community MCP process.
 * @param config Approved media root and expected MCP input-schema fingerprints.
 * @param probeDesktop Reports whether the interactive Windows desktop is available.
 * @returns A provider exposing the reviewed Jianying operations.
 */
export function createJianyingDraftProvider(providerId: string, client: McpStdioClient,
  config: JianyingDraftAdapterConfig, probeDesktop: () => Promise<boolean>): LocalCapabilityProvider {
  const assetRoot = realpathSync(config.assetRoot)
  const schemasMatch = async (): Promise<boolean> => {
    const tools = await client.tools()
    for (const [key, toolName] of Object.entries(TOOL_SCHEMA_HASH_KEYS) as [keyof typeof TOOL_SCHEMA_HASH_KEYS, string][]) {
      if (!tools.has(toolName) || await client.toolInputSchemaHash(toolName) !== config.toolSchemaHashes[key]) return false
    }
    return true
  }
  return {
    id: providerId,
    capabilities: [{
      id: 'media.edit.jianying',
      version: '0.1.1',
      inputKinds: ['json'],
      outputKinds: ['json'],
      operations: [jianyingAssetsListOperation, operation],
      probe: async () => {
        if (!await probeDesktop()) return { status: 'blocked', reason: 'desktop-session-unavailable' }
        if (!await schemasMatch()) return { status: 'unavailable', reason: 'jianying-mcp-schema-review-required' }
        const response = await client.callTool('get_capabilities', {}, new AbortController().signal, 15_000)
        const details = readProviderResult(response)
        return details.version === '0.1.1' && details.install_enabled === true
          ? { status: 'ready' }
          : { status: 'unavailable', reason: 'jianying-mcp-version-or-draft-root-unavailable' }
      },
      handlers: {
        [jianyingAssetsListOperation.id]: async input => listJianyingAssets(assetRoot, input),
        [operation.id]: async (input, signal) => createPreview(client, assetRoot, input, signal, schemasMatch),
      },
    }],
  }
}

export function listJianyingAssets(assetRoot: string, input: Readonly<Record<string, JsonValue>>): Readonly<Record<string, JsonValue>> {
  const directory = input.directory ?? ''
  const offset = input.offset ?? 0
  const limit = input.limit ?? 20
  if (!hasOnlyKeys(input, ['directory', 'offset', 'limit']) || typeof directory !== 'string'
    || directory.length > 1024 || (directory !== '' && !directory.split('/').every(safeAssetSegment))
    || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > 4096
    || typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 20) {
    throw new TypeError('Use a visible relative asset directory, offset 0–4096, and limit 1–20')
  }

  let folder = assetRoot
  try {
    if (!lstatSync(folder).isDirectory()) throw new Error('invalid asset root')
    for (const part of directory === '' ? [] : directory.split('/')) {
      folder = join(folder, part)
      if (!lstatSync(folder).isDirectory()) throw new Error('invalid asset directory')
    }
    const location = relative(assetRoot, realpathSync(folder))
    if (location === '..' || location.startsWith(`..${sep}`) || isAbsolute(location)) throw new Error('invalid asset directory')
  } catch {
    throw new Error('Jianying asset directory is unavailable or outside the configured root')
  }

  const entries: Array<{ path: string; kind: 'directory' | 'media'; bytes?: number }> = []
  try {
    const handle = opendirSync(folder)
    try {
      let scanned = 0
      for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) {
        if (++scanned > 4096) throw new RangeError('asset directory scan limit exceeded')
        if (!safeAssetSegment(entry.name)) continue
        const path = directory === '' ? entry.name : `${directory}/${entry.name}`
        if (path.length > 1024) continue
        if (!entry.isDirectory() && !(entry.isFile() && mediaExtensions.has(extname(entry.name).toLowerCase()))) continue
        const stat = lstatSync(join(folder, entry.name), { throwIfNoEntry: false })
        if (stat?.isDirectory() && entry.isDirectory()) entries.push({ path, kind: 'directory' })
        if (stat?.isFile() && entry.isFile()) entries.push({ path, kind: 'media', bytes: stat.size })
      }
    } finally { handle.closeSync() }
  } catch (error) {
    if (error instanceof RangeError) throw new Error('Jianying asset directory exceeds 4096 entries. Specify a smaller subdirectory.')
    throw new Error('Unable to read the Jianying asset directory')
  }
  entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  return { directory, entries: entries.slice(offset, offset + limit), nextOffset: offset + limit < entries.length ? offset + limit : null }
}

function safeAssetSegment(segment: string): boolean {
  return segment !== '' && !segment.startsWith('.') && !/[\\/:\u0000-\u001f\u007f]/.test(segment)
    && !segment.endsWith('.') && !segment.endsWith(' ')
}

async function createPreview(client: McpStdioClient, assetRoot: string, input: Readonly<Record<string, JsonValue>>,
  signal: AbortSignal, schemasMatch: () => Promise<boolean>): Promise<Readonly<Record<string, JsonValue>>> {
  if (!hasOnlyKeys(input, ['plan'])) throw new TypeError('Jianying draft input contains an unsupported field')
  const plan = readJianyingPlan(input.plan)
  for (const asset of plan.assets) resolveJianyingAsset(assetRoot, asset.path)
  if (!await schemasMatch()) throw new Error('Jianying MCP schema changed after capability advertisement')
  const tempDirectory = mkdtempSync(join(assetRoot, '.dsh-jianying-plan-'))
  const planPath = join(tempDirectory, 'plan.json')
  try {
    writeFileSync(planPath, `${JSON.stringify(plan)}\n`, { encoding: 'utf8', flag: 'wx' })
    const relativePlanPath = relative(assetRoot, planPath).split(sep).join('/')
    const validated = readProviderResult(await client.callTool('validate_draft_plan', { plan_path: relativePlanPath }, signal))
    if (validated.valid !== true) throw new Error('jianying-draft-mcp rejected the draft plan')
    const requestId = randomUUID()
    const created = readProviderResult(await client.callTool('create_draft', {
      plan_path: relativePlanPath, request_id: requestId,
    }, signal, operation.limits.timeoutMs))
    if (!isRecord(created) || created.status !== 'draft_generated' || !isRecord(created.verification)
      || created.verification.generated !== 'passed') {
      throw new Error('jianying-draft-mcp did not confirm draft creation')
    }
    const installed = readProviderResult(await client.callTool('install_draft', {
      request_id: requestId, name: plan.name,
    }, signal, operation.limits.timeoutMs))
    if (!isRecord(installed) || installed.installed !== 'passed' || installed.opened !== 'not_run') {
      throw new Error('jianying-draft-mcp did not confirm draft installation')
    }
    return { status: 'draft-ready-for-preview', projectName: plan.name, userReviewRequired: true }
  } finally {
    rmSync(tempDirectory, { recursive: true, force: true })
  }
}

export function readJianyingPlan(value: JsonValue | undefined): JianyingPlan {
  if (isRecord(value) && Object.hasOwn(value, 'main_track')) {
    throw new TypeError('Jianying draft plans use "main" for the primary timeline array, not "main_track"')
  }
  if (!isRecord(value) || !hasOnlyKeys(value, ['schema_version', 'name', 'width', 'height', 'fps', 'assets', 'main', 'overlays', 'captions', 'caption_size', 'caption_y'])
    || value.schema_version !== '1.0' || typeof value.name !== 'string' || !isSafeDraftName(value.name)
    || !Array.isArray(value.assets) || value.assets.length === 0 || value.assets.length > 200
    || !Array.isArray(value.main) || value.main.length === 0 || value.main.length > 5_000) {
    throw new TypeError('invalid Jianying draft plan')
  }
  const assets = value.assets.map(asset => {
    if (!isRecord(asset) || !hasOnlyKeys(asset, ['id', 'path']) || typeof asset.id !== 'string'
      || !/^[A-Za-z0-9_-]{1,80}$/.test(asset.id) || typeof asset.path !== 'string'
      || asset.path.length === 0 || asset.path.length > 1024) {
      throw new TypeError('Invalid Jianying media reference. Asset IDs must use 1–80 ASCII letters, digits, underscores, or hyphens. Keep the file extension in path.')
    }
    return { id: asset.id, path: asset.path }
  })
  if (new Set(assets.map(asset => asset.id)).size !== assets.length) throw new TypeError('Jianying asset IDs must be unique')
  const assetIds = new Set(assets.map(asset => asset.id))
  const clips = [...value.main, ...(Array.isArray(value.overlays) ? value.overlays : [])]
  if (clips.some(clip => !isRecord(clip) || typeof clip.asset_id !== 'string' || !assetIds.has(clip.asset_id))) {
    throw new TypeError('Jianying clips must reference declared media')
  }
  if (value.overlays !== undefined && !Array.isArray(value.overlays)
    || value.captions !== undefined && !Array.isArray(value.captions)
    || !isJsonRecord(value)) throw new TypeError('invalid Jianying timeline')
  if (Array.isArray(value.overlays) && value.overlays.length > 5_000
    || Array.isArray(value.captions) && value.captions.length > 5_000) throw new TypeError('Jianying plan has too many timeline entries')
  const plan = value as unknown as JianyingPlan
  validateTimeline(plan)
  return plan
}

export function resolveJianyingAsset(assetRoot: string, assetPath: string): string {
  if (assetPath.length === 0 || assetPath.length > 1024 || assetPath.includes('\\') || assetPath.includes(':')
    || assetPath.startsWith('/') || assetPath.split('/').some(part => part === '' || part === '.' || part === '..')) {
    throw new TypeError('Jianying media must use an authorized relative path')
  }
  const resolved = realpathSync(join(assetRoot, ...assetPath.split('/')))
  const rel = relative(assetRoot, resolved)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) || !statSync(resolved).isFile()) {
    throw new TypeError('Jianying media reference is outside the configured asset root')
  }
  return resolved
}

function readProviderResult(value: Readonly<Record<string, JsonValue>>): Record<string, JsonValue> {
  if (value.ok !== true || !isRecord(value.result)) throw new Error('jianying-draft-mcp returned an unsuccessful result')
  return value.result
}

function hasOnlyKeys(value: Readonly<Record<string, JsonValue>>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key))
}

function isSafeDraftName(value: string): boolean {
  return /^[\w\- .\u4e00-\u9fff]{1,64}$/.test(value) && !value.startsWith('.') && !value.endsWith(' ')
    && !value.endsWith('.') && !/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(value)
}

function isRecord(value: unknown): value is Record<string, JsonValue> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isJsonRecord(value: Record<string, JsonValue>): boolean {
  if (!isOptionalInteger(value.width, 64, 7680) || !isOptionalInteger(value.height, 64, 7680)
    || (value.fps !== undefined && (typeof value.fps !== 'number' || ![24, 25, 30, 50, 60].includes(value.fps)))
    || !isOptionalNumber(value.caption_size, 1, 40) || !isOptionalNumber(value.caption_y, -1, 1)) return false
  const main = value.main
  if (!Array.isArray(main)) return false
  const overlays = value.overlays
  const clips = [...main, ...(Array.isArray(overlays) ? overlays : [])]
  if (!clips.every(clip => isRecord(clip) && hasOnlyKeys(clip,
    ['asset_id', 'source_start_us', 'target_start_us', 'duration_us', 'volume']) && typeof clip.asset_id === 'string'
    && isOptionalInteger(clip.source_start_us, 0, Number.MAX_SAFE_INTEGER)
    && isOptionalInteger(clip.target_start_us, 0, Number.MAX_SAFE_INTEGER)
    && isOptionalInteger(clip.duration_us, 1, Number.MAX_SAFE_INTEGER)
    && isOptionalNumber(clip.volume, 0, 2))) return false
  const captions = value.captions
  if (captions !== undefined && !Array.isArray(captions)) return false
  return (Array.isArray(captions) ? captions : []).every(caption => isRecord(caption)
    && hasOnlyKeys(caption, ['text', 'target_start_us', 'duration_us']) && typeof caption.text === 'string'
    && caption.text.length >= 1 && caption.text.length <= 1000
    && isOptionalInteger(caption.target_start_us, 0, Number.MAX_SAFE_INTEGER)
    && isOptionalInteger(caption.duration_us, 1, Number.MAX_SAFE_INTEGER))
}

function validateTimeline(plan: JianyingPlan): void {
  const fps = typeof plan.fps === 'number' ? plan.fps : 30
  const finalClip = plan.main.at(-1)
  if (finalClip === undefined) throw new TypeError('Jianying main track is empty')
  const duration = clipEnd(finalClip)
  if (duration > 3 * 60 * 60 * 1_000_000) throw new TypeError('Jianying plan exceeds the maximum duration')
  for (const [name, clips] of [['main', plan.main], ['overlays', Array.isArray(plan.overlays) ? plan.overlays : []],
    ['captions', Array.isArray(plan.captions) ? plan.captions : []]] as const) {
    let cursor = 0
    for (const clip of clips) {
      if (!isRecord(clip)) throw new TypeError(`invalid Jianying ${name} clip`)
      const start = clip.target_start_us
      const end = typeof start === 'number' ? start + Number(clip.duration_us) : NaN
      if (typeof start !== 'number' || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)
        || start < cursor || end > duration || (name === 'main' && start !== cursor)
        || frameIndex(end, fps) <= frameIndex(start, fps)) {
        throw new TypeError(`invalid or overlapping Jianying ${name} timeline`)
      }
      if (frameIndex(start, fps) !== start || frameIndex(end, fps) !== end) {
        throw new TypeError(`Jianying ${name} timeline timestamps must align to ${fps} fps frame boundaries`)
      }
      if (name !== 'captions' && (typeof clip.source_start_us !== 'number'
        || frameIndex(clip.source_start_us, fps) !== clip.source_start_us
        || frameIndex(clip.source_start_us + Number(clip.duration_us), fps) !== clip.source_start_us + Number(clip.duration_us))) {
        throw new TypeError('Jianying source cuts must align to output frames')
      }
      cursor = end
    }
  }
}

function clipEnd(value: JianyingPlanClip): number {
  if (typeof value.target_start_us !== 'number' || typeof value.duration_us !== 'number') return NaN
  return value.target_start_us + value.duration_us
}

function frameIndex(timeUs: number, fps: number): number {
  const frame = Math.round(timeUs * fps / 1_000_000)
  return Math.round(frame * 1_000_000 / fps)
}

function isOptionalInteger(value: JsonValue | undefined, minimum: number, maximum: number): boolean {
  return value === undefined || typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum && value <= maximum
}

function isOptionalNumber(value: JsonValue | undefined, minimum: number, maximum: number): boolean {
  return value === undefined || typeof value === 'number' && Number.isFinite(value) && value >= minimum && value <= maximum
}

export interface JianyingPlan {
  readonly name: string
  readonly width?: number
  readonly height?: number
  readonly fps?: number
  readonly assets: readonly JianyingPlanAsset[]
  readonly main: readonly JianyingPlanClip[]
  readonly overlays?: readonly JianyingPlanClip[]
  readonly captions?: readonly JianyingPlanCaption[]
}

export interface JianyingPlanAsset {
  readonly id: string
  readonly path: string
}

export interface JianyingPlanClip {
  readonly asset_id: string
  readonly source_start_us: number
  readonly target_start_us: number
  readonly duration_us: number
  readonly volume?: number
}

export interface JianyingPlanCaption {
  readonly text: string
  readonly target_start_us: number
  readonly duration_us: number
}
