/** Fixed adapter from the approved Jianying operation contract to jianying-edit-mcp. */
import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, sep, isAbsolute } from 'node:path'
import type { LocalCapabilityProvider } from './capability-registry.ts'
import type { McpStdioClient } from './mcp-stdio.ts'
import type { OperationDescriptor } from '../shared/capabilities.ts'
import type { JsonValue } from '../shared/protocol.ts'
import {
  jianyingAssetsListOperation,
  listJianyingAssets,
  readJianyingPlan,
  resolveJianyingAsset,
  type JianyingPlan,
  type JianyingPlanClip,
} from './jianying-draft-adapter.ts'

const BUILD_TOOL = 'jy_build'

export interface JianyingEditAdapterConfig {
  readonly assetRoot: string
  readonly workspaceRoot: string
  readonly draftRoot: string
  readonly buildToolSchemaHash: string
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
}

/** Register only the reviewed media listing and preview-draft operations. */
export function createJianyingEditProvider(providerId: string, client: McpStdioClient,
  config: JianyingEditAdapterConfig, probeDesktop: () => Promise<boolean>): LocalCapabilityProvider {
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
      operations: [jianyingAssetsListOperation, createPreviewOperation],
      probe: async () => {
        if (!await probeDesktop()) return { status: 'blocked', reason: 'desktop-session-unavailable' }
        if (!await schemaMatches()) return { status: 'unavailable', reason: 'jianying-edit-mcp-schema-review-required' }
        return { status: 'ready' }
      },
      handlers: {
        [jianyingAssetsListOperation.id]: async input => listJianyingAssets(assetRoot, input),
        [createPreviewOperation.id]: async (input, signal) => createPreview(
          client, assetRoot, workspaceRoot, draftRoot, input, signal, schemaMatches),
      },
    }],
  }
}

async function createPreview(client: McpStdioClient, assetRoot: string, workspaceRoot: string, draftRoot: string,
  input: Readonly<Record<string, JsonValue>>, signal: AbortSignal,
  schemaMatches: () => Promise<boolean>): Promise<Readonly<Record<string, JsonValue>>> {
  if (Object.keys(input).some(key => key !== 'plan')) throw new TypeError('Jianying draft input contains an unsupported field')
  const plan = readJianyingPlan(input.plan)
  if (!await schemaMatches()) throw new Error('Jianying MCP schema changed after capability advertisement')

  const edl = toEdl(plan, assetRoot)
  const requestId = randomUUID()
  const uniqueName = `${plan.name}_${requestId.slice(0, 8)}`
  edl.name = uniqueName
  const tempDirectory = mkdtempSync(join(workspaceRoot, '.dsh-jianying-edl-'))
  const edlPath = join(tempDirectory, 'plan.json')
  try {
    writeFileSync(edlPath, `${JSON.stringify(edl)}\n`, { encoding: 'utf8', flag: 'wx' })
    const result = await client.callTool(BUILD_TOOL, { edlPath, outDir: draftRoot }, signal,
      createPreviewOperation.limits.timeoutMs)
    const build = parseBuildResult(result)
    if (build.ok !== true) throw new Error('jianying-edit-mcp could not build the preview draft')
    if (build.encrypted !== true || typeof build.draftForJianying !== 'string') {
      throw new Error('jianying-edit-mcp did not produce a Jianying-readable encrypted draft')
    }
    return {
      status: 'draft-ready-for-preview',
      projectName: uniqueName,
      userReviewRequired: true,
      encrypted: true,
    }
  } finally {
    rmSync(tempDirectory, { recursive: true, force: true })
  }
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
