/** Fixed adapter from the approved Jianying operation contract to jianying-edit-mcp. */
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, sep, isAbsolute } from 'node:path'
import type { LocalCapabilityProvider } from './capability-registry.ts'
import type { McpStdioClient } from './mcp-stdio.ts'
import type { OperationDescriptor } from '../shared/capabilities.ts'
import type { JsonValue } from '../shared/protocol.ts'
import type { InspectedMcpTool } from './mcp-stdio.ts'
import type { McpServerToolsClient } from './mcp-aggregator.ts'
import {
  jianyingAssetsListOperation,
  listJianyingAssets,
  readJianyingPlan,
  resolveJianyingAsset,
  type JianyingPlan,
  type JianyingPlanClip,
} from './jianying-draft-adapter.ts'
import { probeMediaFile, type MediaMetadata } from './media-probe.ts'

const BUILD_TOOL = 'jy_build'
type JianyingMediaProbe = (filePath: string, ffprobePath?: string, signal?: AbortSignal) => Promise<MediaMetadata>
const planClipSchema = {
  type: 'object', properties: {
    asset_id: { type: 'string', minLength: 1, maxLength: 80 },
    source_start_us: { type: 'integer', minimum: 0 },
    target_start_us: { type: 'integer', minimum: 0 },
    duration_us: { type: 'integer', minimum: 1 },
    volume: { type: 'number', minimum: 0, maximum: 2 },
  }, required: ['asset_id', 'source_start_us', 'target_start_us', 'duration_us'], additionalProperties: false,
} as const
const JIAN_YING_PLAN_SCHEMA = {
  type: 'object', properties: {
    schema_version: { type: 'string', enum: ['1.0'] },
    name: { type: 'string', minLength: 1, maxLength: 64 },
    width: { type: 'integer', minimum: 64, maximum: 7680 },
    height: { type: 'integer', minimum: 64, maximum: 7680 },
    fps: { type: 'number', enum: [24, 25, 30, 50, 60] },
    assets: { type: 'array', minItems: 1, maxItems: 200, items: {
      type: 'object', properties: {
        id: { type: 'string', minLength: 1, maxLength: 80 }, path: { type: 'string', minLength: 1, maxLength: 1024 },
      }, required: ['id', 'path'], additionalProperties: false,
    } },
    main: { type: 'array', minItems: 1, maxItems: 5000, items: planClipSchema },
    overlays: { type: 'array', maxItems: 5000, items: planClipSchema },
    captions: { type: 'array', maxItems: 5000, items: {
      type: 'object', properties: {
        text: { type: 'string', minLength: 1, maxLength: 1000 },
        target_start_us: { type: 'integer', minimum: 0 }, duration_us: { type: 'integer', minimum: 1 },
      }, required: ['text', 'target_start_us', 'duration_us'], additionalProperties: false,
    } },
    caption_size: { type: 'number', minimum: 1, maximum: 40 }, caption_y: { type: 'number', minimum: -1, maximum: 1 },
  }, required: ['schema_version', 'name', 'assets', 'main'], additionalProperties: false,
} as const

export interface JianyingEditAdapterConfig {
  readonly assetRoot: string
  readonly workspaceRoot: string
  readonly draftRoot: string
  readonly buildToolSchemaHash: string
  readonly ffprobePath?: string
}

const createPreviewOperation: OperationDescriptor = {
  id: 'draft.create-preview',
  version: '1',
  input: 'json',
  output: 'json',
  idempotent: false,
  cancellable: false,
  sideEffects: ['create-new-jianying-draft'],
  approval: 'user',
  limits: { timeoutMs: 600_000, maxInputBytes: 65_536, maxOutputBytes: 8_192 },
  inputSchema: {
    type: 'object', properties: {
      plan: JIAN_YING_PLAN_SCHEMA, draftId: { type: 'string', minLength: 1, maxLength: 64 },
    }, required: ['plan'], additionalProperties: false,
  },
}

const assetsInspectOperation: OperationDescriptor = {
  id: 'assets.inspect', version: '1', input: 'json', output: 'json', idempotent: true, cancellable: true,
  sideEffects: [], approval: 'user', limits: { timeoutMs: 300_000, maxInputBytes: 8_192, maxOutputBytes: 32_768 },
  inputSchema: { type: 'object', properties: { paths: { type: 'array', items: { type: 'string', maxLength: 1024 }, minItems: 1, maxItems: 20 } }, required: ['paths'], additionalProperties: false },
}

const draftValidateOperation: OperationDescriptor = {
  id: 'draft.validate', version: '1', input: 'json', output: 'json', idempotent: true, cancellable: true,
  sideEffects: [], approval: 'user', limits: { timeoutMs: 600_000, maxInputBytes: 65_536, maxOutputBytes: 32_768 },
  inputSchema: { type: 'object', properties: { plan: JIAN_YING_PLAN_SCHEMA }, required: ['plan'], additionalProperties: false },
}

const draftStatusOperation: OperationDescriptor = {
  id: 'draft.status', version: '1', input: 'json', output: 'json', idempotent: true, cancellable: false,
  sideEffects: [], approval: 'user', limits: { timeoutMs: 15_000, maxInputBytes: 1_024, maxOutputBytes: 2_048 },
  inputSchema: { type: 'object', properties: { draftId: { type: 'string', minLength: 1, maxLength: 64 } }, required: ['draftId'], additionalProperties: false },
}

/** Register only the reviewed media listing and preview-draft operations. */
export function createJianyingEditProvider(providerId: string, client: McpStdioClient,
  config: JianyingEditAdapterConfig, probeDesktop: () => Promise<boolean>,
  mediaProbe: JianyingMediaProbe = probeMediaFile): LocalCapabilityProvider {
  const assetRoot = canonicalDirectory(config.assetRoot, 'asset')
  const workspaceRoot = canonicalDirectory(config.workspaceRoot, 'workspace')
  const draftRoot = canonicalDirectory(config.draftRoot, 'draft')
  assertSeparateRoots(assetRoot, workspaceRoot, draftRoot)

  const schemaMatches = async (): Promise<boolean> => {
    const tools = await client.tools()
    return tools.has(BUILD_TOOL)
      && await client.toolInputSchemaHash(BUILD_TOOL) === config.buildToolSchemaHash
  }

  return {
    id: providerId,
    capabilities: [{
      id: 'media.edit.jianying',
      version: '0.1.1',
      inputKinds: ['json'],
      outputKinds: ['json'],
      operations: [jianyingAssetsListOperation, assetsInspectOperation, draftValidateOperation, createPreviewOperation, draftStatusOperation],
      probe: async () => {
        if (!await probeDesktop()) return { status: 'blocked', reason: 'desktop-session-unavailable' }
        if (!await schemaMatches()) return { status: 'unavailable', reason: 'jianying-edit-mcp-schema-review-required' }
        return { status: 'ready' }
      },
      handlers: {
        [jianyingAssetsListOperation.id]: async input => listJianyingAssets(assetRoot, input),
        [assetsInspectOperation.id]: async (input, signal) => inspectAssets(assetRoot, config.ffprobePath, input, signal, mediaProbe),
        [draftValidateOperation.id]: async (input, signal) => validatePlanMedia(assetRoot, config.ffprobePath, input, signal, mediaProbe),
        [createPreviewOperation.id]: async (input, signal) => createPreview(
          client, assetRoot, workspaceRoot, draftRoot, config.ffprobePath, input, signal, schemaMatches, mediaProbe),
        [draftStatusOperation.id]: async input => readDraftStatus(workspaceRoot, input),
      },
    }],
  }
}

export const JIAN_YING_SAFE_TOOL_NAMES = [
  'assets_list', 'assets_inspect', 'draft_validate', 'draft_create_preview', 'draft_status',
] as const

const JIAN_YING_TOOL_SCHEMAS: readonly InspectedMcpTool[] = [
  {
    name: 'assets_list',
    description: 'List a page of media files under the locally configured Jianying asset root. Omit directory to use the root.',
    inputSchema: {
      type: 'object', properties: {
        directory: { type: 'string', maxLength: 1024 },
        offset: { type: 'integer', minimum: 0, maximum: 4096 },
        limit: { type: 'integer', minimum: 1, maximum: 20 },
      }, additionalProperties: false,
    },
  },
  {
    name: 'assets_inspect',
    description: 'Read duration, frame rate, dimensions and audio/video codecs for listed relative media paths. Local absolute paths stay on this device.',
    inputSchema: {
      type: 'object', properties: {
        paths: { type: 'array', items: { type: 'string', maxLength: 1024 }, minItems: 1, maxItems: 20 },
      }, required: ['paths'], additionalProperties: false,
    },
  },
  {
    name: 'draft_validate',
    description: 'Validate a Jianying timeline plan against local files, measured source durations and frame boundaries without creating a draft.',
    inputSchema: {
      type: 'object', properties: { plan: JIAN_YING_PLAN_SCHEMA }, required: ['plan'], additionalProperties: false,
    },
  },
  {
    name: 'draft_create_preview',
    description: 'Create a new encrypted Jianying preview draft in the configured draft root. Supply a unique draftId so draft_status can verify a timed-out call. The operation validates source durations locally and does not export or overwrite an existing draft.',
    inputSchema: {
      type: 'object', properties: {
        plan: JIAN_YING_PLAN_SCHEMA, draftId: { type: 'string', minLength: 1, maxLength: 64 },
      }, required: ['plan'], additionalProperties: false,
    },
  },
  {
    name: 'draft_status',
    description: 'Read the local recorded status for a preview draft by draftId. If status is outcome-unknown, inspect Jianying before retrying. No local path is returned.',
    inputSchema: {
      type: 'object', properties: { draftId: { type: 'string', minLength: 1, maxLength: 64 } },
      required: ['draftId'], additionalProperties: false,
    },
  },
]

/** Present safe Jianying workflow tools through the device MCP gateway, while keeping jy_build local. */
export function createJianyingMcpToolsClient(client: McpStdioClient, config: JianyingEditAdapterConfig,
  probeDesktop: () => Promise<boolean>, mediaProbe: JianyingMediaProbe = probeMediaFile): McpServerToolsClient {
  const assetRoot = canonicalDirectory(config.assetRoot, 'asset')
  const workspaceRoot = canonicalDirectory(config.workspaceRoot, 'workspace')
  const draftRoot = canonicalDirectory(config.draftRoot, 'draft')
  assertSeparateRoots(assetRoot, workspaceRoot, draftRoot)
  const schemaMatches = async (): Promise<boolean> => await client.tools().then(tools => tools.has(BUILD_TOOL))
    && await client.toolInputSchemaHash(BUILD_TOOL) === config.buildToolSchemaHash

  return {
    inspectTools: async () => JIAN_YING_TOOL_SCHEMAS.map(tool => ({
      ...tool,
      inputSchemaHash: `sha256-${createHash('sha256').update(canonicalJson(tool.inputSchema)).digest('hex')}`,
    })),
    callTool: async (toolName, input, signal) => {
      signal.throwIfAborted()
      switch (toolName) {
        case 'assets_list':
          return listJianyingAssets(assetRoot, input)
        case 'assets_inspect':
          return await inspectAssets(assetRoot, config.ffprobePath, input, signal, mediaProbe)
        case 'draft_validate':
          return await validatePlanMedia(assetRoot, config.ffprobePath, input, signal, mediaProbe)
        case 'draft_create_preview': {
          if (!await probeDesktop()) throw new Error('Jianying draft creation requires an unlocked interactive desktop')
          return await createPreview(client, assetRoot, workspaceRoot, draftRoot, config.ffprobePath, input, signal,
            schemaMatches, mediaProbe)
        }
        case 'draft_status':
          return readDraftStatus(workspaceRoot, input)
        default:
          throw new Error('Jianying MCP tool is not exposed by the local reviewed tool set')
      }
    },
  }
}

async function createPreview(client: McpStdioClient, assetRoot: string, workspaceRoot: string, draftRoot: string,
  ffprobePath: string | undefined,
  input: Readonly<Record<string, JsonValue>>, signal: AbortSignal,
  schemaMatches: () => Promise<boolean>,
  mediaProbe: JianyingMediaProbe): Promise<Readonly<Record<string, JsonValue>>> {
  if (Object.keys(input).some(key => key !== 'plan' && key !== 'draftId')) throw new TypeError('Jianying draft input contains an unsupported field')
  const plan = readJianyingPlan(input.plan)
  const draftId = typeof input.draftId === 'string' ? input.draftId : randomUUID()
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(draftId)) throw new TypeError('invalid Jianying draft ID')
  const prior = readDraftStatusRecord(workspaceRoot, draftId)
  if (prior?.status === 'draft-ready-for-preview') return publicDraftStatus(prior)
  if (prior !== undefined) throw new Error(`Jianying draft ${prior.status}; use draft.status and do not retry with the same draftId`)
  const validation = await validatePlan(plan, assetRoot, ffprobePath, signal, mediaProbe)
  if (validation.issues.length > 0) throw new Error(`Jianying draft plan failed validation: ${validation.issues[0]?.message ?? 'invalid plan'}`)
  if (!await schemaMatches()) throw new Error('Jianying MCP schema changed after capability advertisement')

  const edl = toEdl(plan, assetRoot)
  const uniqueName = `${plan.name}_${draftId.slice(0, 8)}`
  edl.name = uniqueName
  const createdAt = new Date().toISOString()
  writeDraftStatus(workspaceRoot, { draftId, status: 'building', projectName: uniqueName, createdAt, updatedAt: createdAt })
  const tempDirectory = mkdtempSync(join(workspaceRoot, '.dsh-jianying-edl-'))
  const edlPath = join(tempDirectory, 'plan.json')
  try {
    writeFileSync(edlPath, `${JSON.stringify(edl)}\n`, { encoding: 'utf8', flag: 'wx' })
    try {
      const result = await client.callTool(BUILD_TOOL, { edlPath, outDir: draftRoot }, signal,
        createPreviewOperation.limits.timeoutMs)
      const build = parseBuildResult(result)
      if (build.ok !== true || build.encrypted !== true || typeof build.draftForJianying !== 'string') {
        throw new Error('jianying-edit-mcp did not confirm an encrypted preview draft')
      }
    } catch (error) {
      writeDraftStatus(workspaceRoot, {
        draftId, status: 'outcome-unknown', projectName: uniqueName, createdAt, updatedAt: new Date().toISOString(),
      })
      throw error
    }
    writeDraftStatus(workspaceRoot, {
      draftId, status: 'draft-ready-for-preview', projectName: uniqueName, createdAt, updatedAt: new Date().toISOString(),
    })
    return {
      draftId,
      status: 'draft-ready-for-preview',
      projectName: uniqueName,
      userReviewRequired: true,
      encrypted: true,
    }
  } finally {
    rmSync(tempDirectory, { recursive: true, force: true })
  }
}

async function inspectAssets(assetRoot: string, ffprobePath: string | undefined,
  input: Readonly<Record<string, JsonValue>>,
  signal: AbortSignal, mediaProbe: JianyingMediaProbe): Promise<Readonly<Record<string, JsonValue>>> {
  if (Object.keys(input).some(key => key !== 'paths') || !Array.isArray(input.paths)
    || input.paths.length < 1 || input.paths.length > 20 || !input.paths.every(path => typeof path === 'string')) {
    throw new TypeError('assets.inspect requires 1–20 relative media paths from assets.list')
  }
  const assets: JsonValue[] = []
  for (const path of input.paths as string[]) {
    const file = resolveJianyingAsset(assetRoot, path)
    const metadata = await mediaProbe(file, ffprobePath, signal)
    assets.push({ path, bytes: statSync(file).size, ...metadata })
  }
  return { assets }
}

async function validatePlanMedia(assetRoot: string, ffprobePath: string | undefined,
  input: Readonly<Record<string, JsonValue>>,
  signal: AbortSignal, mediaProbe: JianyingMediaProbe): Promise<Readonly<Record<string, JsonValue>>> {
  if (Object.keys(input).some(key => key !== 'plan')) throw new TypeError('draft.validate accepts only a plan')
  let plan: JianyingPlan
  try { plan = readJianyingPlan(input.plan) } catch (error) {
    return { valid: false, issues: [{ code: 'invalid-plan', message: safeValidationMessage(error) }] }
  }
  const validation = await validatePlan(plan, assetRoot, ffprobePath, signal, mediaProbe)
  return { valid: validation.issues.length === 0, assets: validation.assets, issues: validation.issues }
}

async function validatePlan(plan: JianyingPlan, assetRoot: string, ffprobePath: string | undefined,
  signal: AbortSignal, mediaProbe: JianyingMediaProbe): Promise<{
    assets: JsonValue[]; issues: Array<{ code: string; assetId?: string; message: string }>
  }> {
  const assets: JsonValue[] = []
  const issues: Array<{ code: string; assetId?: string; message: string }> = []
  const metadataById = new Map<string, MediaMetadata>()
  for (const asset of plan.assets) {
    try {
      const file = resolveJianyingAsset(assetRoot, asset.path)
      const metadata = await mediaProbe(file, ffprobePath, signal)
      metadataById.set(asset.id, metadata)
      assets.push({ id: asset.id, path: asset.path, ...metadata })
    } catch (error) {
      issues.push({ code: 'asset-metadata-unavailable', assetId: asset.id, message: safeValidationMessage(error) })
    }
  }
  for (const clip of [...plan.main, ...(plan.overlays ?? [])]) {
    const metadata = metadataById.get(clip.asset_id)
    if (metadata?.durationUs !== null && metadata?.durationUs !== undefined
      && clip.source_start_us + clip.duration_us > metadata.durationUs) {
      issues.push({ code: 'source-range-exceeds-duration', assetId: clip.asset_id,
        message: `source range exceeds media duration ${metadata.durationUs}us` })
    }
  }
  return { assets, issues }
}

interface JianyingDraftStatus {
  readonly draftId: string
  readonly status: 'building' | 'draft-ready-for-preview' | 'outcome-unknown'
  readonly projectName: string
  readonly createdAt: string
  readonly updatedAt: string
}

function readDraftStatus(workspaceRoot: string, input: Readonly<Record<string, JsonValue>>): Readonly<Record<string, JsonValue>> {
  if (Object.keys(input).some(key => key !== 'draftId') || typeof input.draftId !== 'string'
    || !/^[A-Za-z0-9_-]{1,64}$/.test(input.draftId)) throw new TypeError('draft.status requires a valid draftId')
  const status = readDraftStatusRecord(workspaceRoot, input.draftId)
  return status === undefined ? { draftId: input.draftId, status: 'not-found' } : publicDraftStatus(status)
}

function readDraftStatusRecord(workspaceRoot: string, draftId: string): JianyingDraftStatus | undefined {
  const location = join(workspaceRoot, '.dsh-jianying-status', `${draftId}.json`)
  try {
    const value: unknown = JSON.parse(readFileSync(location, 'utf8'))
    if (isRecord(value) && value.draftId === draftId && typeof value.status === 'string'
      && typeof value.projectName === 'string' && typeof value.createdAt === 'string' && typeof value.updatedAt === 'string') {
      return value as unknown as JianyingDraftStatus
    }
  } catch { /* Unknown or absent IDs are reported as not-found. */ }
  return undefined
}

function writeDraftStatus(workspaceRoot: string, status: JianyingDraftStatus): void {
  const directory = join(workspaceRoot, '.dsh-jianying-status')
  mkdirSync(directory, { recursive: true })
  const destination = join(directory, `${status.draftId}.json`)
  const temporary = join(directory, `.${status.draftId}.${randomUUID()}.tmp`)
  if (status.status === 'building') {
    writeFileSync(destination, `${JSON.stringify(status)}\n`, { encoding: 'utf8', flag: 'wx' })
    return
  }
  writeFileSync(temporary, `${JSON.stringify(status)}\n`, { encoding: 'utf8', flag: 'wx' })
  try { renameSync(temporary, destination) } finally { rmSync(temporary, { force: true }) }
}

function publicDraftStatus(status: JianyingDraftStatus): Readonly<Record<string, JsonValue>> {
  return {
    draftId: status.draftId, status: status.status, projectName: status.projectName,
    createdAt: status.createdAt, updatedAt: status.updatedAt,
    ...(status.status === 'draft-ready-for-preview' ? { userReviewRequired: true } : {}),
  }
}

function safeValidationMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : 'invalid media or plan'
  return message.replace(/[A-Za-z]:[\\/][^\s]*/g, '[local path]').slice(0, 240)
}

function isRecord(value: unknown): value is Record<string, JsonValue> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

function toEdl(plan: JianyingPlan, assetRoot: string): Record<string, JsonValue> {
  const assets = new Map(plan.assets.map(asset => [asset.id, resolveJianyingAsset(assetRoot, asset.path)]))
  const tracks: JsonValue[] = [{
    type: 'video',
    name: '主视频',
    clips: plan.main.map(clip => edlClip(clip, assets)),
  }]
  for (const [index, clip] of (plan.overlays ?? []).entries()) {
    tracks.push({
      type: 'video',
      name: `叠加 ${index + 1}`,
      start: clip.target_start_us / 1_000_000,
      clips: [edlClip(clip, assets)],
    })
  }
  if ((plan.captions?.length ?? 0) > 0) {
    tracks.push({
      type: 'text',
      name: '字幕',
      texts: plan.captions!.map(caption => ({
        text: caption.text,
        start: caption.target_start_us / 1_000_000,
        duration: caption.duration_us / 1_000_000,
      })),
    })
  }
  return {
    name: plan.name,
    canvas: {
      width: plan.width ?? 1920,
      height: plan.height ?? 1080,
      fps: plan.fps ?? 30,
    },
    tracks,
  }
}

function edlClip(clip: JianyingPlanClip, assets: ReadonlyMap<string, string>): JsonValue {
  const src = assets.get(clip.asset_id)
  if (src === undefined) throw new TypeError('Jianying clip references an unavailable asset')
  return {
    src,
    in: clip.source_start_us / 1_000_000,
    duration: clip.duration_us / 1_000_000,
    ...(clip.volume === undefined ? {} : { volume: clip.volume }),
  }
}

function parseBuildResult(result: Readonly<Record<string, JsonValue>>): Record<string, JsonValue> {
  if (typeof result.text !== 'string' || result.text.length > createPreviewOperation.limits.maxOutputBytes) {
    throw new Error('jianying-edit-mcp returned an invalid build result')
  }
  let parsed: unknown
  try { parsed = JSON.parse(result.text) } catch { throw new Error('jianying-edit-mcp returned an invalid build result') }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('jianying-edit-mcp returned an invalid build result')
  }
  return parsed as Record<string, JsonValue>
}

function canonicalDirectory(value: string, label: string): string {
  if (!isAbsolute(value)) throw new TypeError(`Jianying ${label} root must be absolute`)
  const resolved = realpathSync(value)
  if (!statSync(resolved).isDirectory()) throw new TypeError(`Jianying ${label} root must be a directory`)
  return resolved
}

function assertSeparateRoots(assetRoot: string, workspaceRoot: string, draftRoot: string): void {
  const roots = [assetRoot, workspaceRoot, draftRoot].map(root => root.toLowerCase())
  for (let left = 0; left < roots.length; left += 1) {
    for (let right = left + 1; right < roots.length; right += 1) {
      if (pathsOverlap(roots[left]!, roots[right]!)) {
        throw new TypeError('Jianying asset, workspace, and draft roots must be separate directories')
      }
    }
  }
}

export function pathsOverlap(first: string, second: string): boolean {
  const isSameOrDescendant = (relativePath: string): boolean => relativePath === ''
    || (!isAbsolute(relativePath) && relativePath !== '..' && !relativePath.startsWith(`..${sep}`))
  return isSameOrDescendant(relative(first, second)) || isSameOrDescendant(relative(second, first))
}
