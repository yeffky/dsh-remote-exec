import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createJianyingEditProvider, createJianyingMcpToolsClient, JIAN_YING_SAFE_TOOL_NAMES, pathsOverlap } from '../src/daemon/jianying-edit-adapter.ts'
import { McpDeviceAggregator } from '../src/daemon/mcp-aggregator.ts'
import type { McpStdioClient } from '../src/daemon/mcp-stdio.ts'
import type { MediaMetadata } from '../src/daemon/media-probe.ts'
import type { JsonValue } from '../src/shared/protocol.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function createRoots() {
  const root = mkdtempSync(join(tmpdir(), 'jianying-edit-test-'))
  roots.push(root)
  const assetRoot = join(root, 'assets')
  const workspaceRoot = join(root, 'workspace')
  const draftRoot = join(root, 'drafts')
  for (const directory of [assetRoot, workspaceRoot, draftRoot]) mkdirSync(directory)
  for (const id of ['first', 'second', 'third']) writeFileSync(join(assetRoot, `${id}.mp4`), 'media')
  return { assetRoot, workspaceRoot, draftRoot }
}

function makePlan(): JsonValue {
  const ids = ['first', 'second', 'third']
  return {
    schema_version: '1.0',
    name: 'Preview draft',
    width: 1920,
    height: 1080,
    fps: 30,
    assets: ids.map(id => ({ id, path: `${id}.mp4` })),
    main: ids.map((asset_id, index) => ({
      asset_id,
      source_start_us: 0,
      target_start_us: index * 1_000_000,
      duration_us: 1_000_000,
    })),
  }
}

const probeMedia = async (): Promise<MediaMetadata> => ({
  mediaType: 'video', durationUs: 10_000_000, width: 1920, height: 1080,
  frameRateNumerator: 30, frameRateDenominator: 1, videoCodec: 'h264', audioCodec: 'aac', audioTrackCount: 1,
})

describe('jianying-edit-mcp adapter', () => {
  it('treats Windows roots on different volumes as separate directories', () => {
    if (process.platform !== 'win32') return
    expect(pathsOverlap('C:\\Users\\zjk\\Videos\\dsh-jianying-assets', 'D:\\JianyingPro Drafts')).toBe(false)
    expect(pathsOverlap('C:\\Users\\zjk\\Videos\\dsh-jianying-assets', 'C:\\Users\\zjk\\Videos\\dsh-jianying-assets\\workspace')).toBe(true)
  })

  it('translates the approved plan to a scoped EDL and hides local paths', async () => {
    const roots = createRoots()
    const calls: Array<{ tool: string; args: Readonly<Record<string, JsonValue>> }> = []
    let edlText = ''
    const client = {
      tools: async () => new Set(['jy_build']),
      toolInputSchemaHash: async () => 'sha256-reviewed',
      callTool: async (tool: string, args: Readonly<Record<string, JsonValue>>) => {
        calls.push({ tool, args })
        edlText = readFileSync(String(args.edlPath), 'utf8')
        return { text: JSON.stringify({ ok: true, encrypted: true, draftForJianying: 'C:\\private\\draft', segments: 3 }) }
      },
    } as unknown as McpStdioClient
    const provider = createJianyingEditProvider('dsh.jianying.local', client, {
      ...roots,
      buildToolSchemaHash: 'sha256-reviewed',
    }, async () => true, probeMedia)
    const handler = provider.capabilities[0]?.handlers?.['draft.create-preview']
    if (handler === undefined) throw new Error('draft.create-preview handler was not registered')

    const result = await handler({ plan: makePlan() }, new AbortController().signal, () => {})
    expect(result).toMatchObject({ draftId: expect.any(String), status: 'draft-ready-for-preview', userReviewRequired: true, encrypted: true })
    expect(JSON.stringify(result)).not.toContain('C:\\private')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.tool).toBe('jy_build')
    expect(calls[0]?.args.outDir).toBe(roots.draftRoot)
    const edl = JSON.parse(edlText) as {
      name: string
      canvas: { width: number; height: number; fps: number }
      tracks: Array<{ clips: Array<{ src: string; duration: number }> }>
    }
    expect(edl.name).toMatch(/^Preview draft_[0-9a-f]{8}$/)
    expect(edl.canvas).toEqual({ width: 1920, height: 1080, fps: 30 })
    expect(edl.tracks[0]?.clips).toHaveLength(3)
    expect(edl.tracks[0]?.clips[0]?.src).toBe(join(roots.assetRoot, 'first.mp4'))
    expect(edl.tracks[0]?.clips[0]?.duration).toBe(1)
    expect(edlText).toContain('first.mp4')
  })

  it('does not report a preview when the MCP returns an unencrypted project', async () => {
    const roots = createRoots()
    const client = {
      tools: async () => new Set(['jy_build']),
      toolInputSchemaHash: async () => 'sha256-reviewed',
      callTool: vi.fn(async () => ({ text: JSON.stringify({ ok: true, encrypted: false }) })),
    } as unknown as McpStdioClient
    const provider = createJianyingEditProvider('dsh.jianying.local', client, {
      ...roots,
      buildToolSchemaHash: 'sha256-reviewed',
    }, async () => true, probeMedia)
    const handler = provider.capabilities[0]?.handlers?.['draft.create-preview']
    if (handler === undefined) throw new Error('draft.create-preview handler was not registered')
    await expect(handler({ draftId: 'uncertain-1', plan: makePlan() }, new AbortController().signal, () => {}))
      .rejects.toThrow('did not confirm an encrypted preview draft')
    const status = await provider.capabilities[0]?.handlers?.['draft.status']?.(
      { draftId: 'uncertain-1' }, new AbortController().signal, () => {})
    expect(status).toMatchObject({ draftId: 'uncertain-1', status: 'outcome-unknown' })
  })

  it('keeps asset listing rooted in the configured media directory', async () => {
    const roots = createRoots()
    const provider = createJianyingEditProvider('dsh.jianying.local', {} as McpStdioClient, {
      ...roots,
      buildToolSchemaHash: 'sha256-reviewed',
    }, async () => true)
    const handler = provider.capabilities[0]?.handlers?.['assets.list']
    if (handler === undefined) throw new Error('assets.list handler was not registered')
    const result = await handler({ directory: '', offset: 0, limit: 10 }, new AbortController().signal, () => {})
    expect(result).toMatchObject({
      directory: '',
      entries: [
        { path: 'first.mp4', kind: 'media', bytes: 5 },
        { path: 'second.mp4', kind: 'media', bytes: 5 },
        { path: 'third.mp4', kind: 'media', bytes: 5 },
      ],
      nextOffset: null,
    })
  })

  it('inspects media metadata without returning absolute paths', async () => {
    const roots = createRoots()
    const provider = createJianyingEditProvider('jianying', {} as McpStdioClient, {
      ...roots, buildToolSchemaHash: 'sha256-reviewed',
    }, async () => true, probeMedia)
    const handler = provider.capabilities[0]?.handlers?.['assets.inspect']
    if (handler === undefined) throw new Error('assets.inspect handler was not registered')

    const result = await handler({ paths: ['first.mp4'] }, new AbortController().signal, () => {})
    expect(result).toMatchObject({ assets: [{
      path: 'first.mp4', bytes: 5, mediaType: 'video', durationUs: 10_000_000,
      width: 1920, height: 1080, frameRateNumerator: 30, frameRateDenominator: 1,
    }] })
    expect(JSON.stringify(result)).not.toContain(roots.assetRoot)
  })

  it('rejects timeline clips that exceed probed source duration', async () => {
    const roots = createRoots()
    const shortProbe = async (): Promise<MediaMetadata> => ({ ...await probeMedia(), durationUs: 500_000 })
    const provider = createJianyingEditProvider('jianying', {} as McpStdioClient, {
      ...roots, buildToolSchemaHash: 'sha256-reviewed',
    }, async () => true, shortProbe)
    const handler = provider.capabilities[0]?.handlers?.['draft.validate']
    if (handler === undefined) throw new Error('draft.validate handler was not registered')

    const result = await handler({ plan: makePlan() }, new AbortController().signal, () => {})
    expect(result.valid).toBe(false)
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'source-range-exceeds-duration', assetId: 'first' }),
    ]))
  })

  it('exposes safe high-level Jianying tools through the MCP gateway and records draft status', async () => {
    const roots = createRoots()
    let builds = 0
    const client = {
      tools: async () => new Set(['jy_build']),
      toolInputSchemaHash: async () => 'sha256-reviewed',
      callTool: async () => {
        builds += 1
        return { text: JSON.stringify({ ok: true, encrypted: true, draftForJianying: 'C:\\private\\draft' }) }
      },
    } as unknown as McpStdioClient
    const bridge = createJianyingMcpToolsClient(client, { ...roots, buildToolSchemaHash: 'sha256-reviewed' }, async () => true, probeMedia)
    const gateway = new McpDeviceAggregator([{
      id: 'jianying', enabled: true, allowedTools: JIAN_YING_SAFE_TOOL_NAMES, client: bridge,
    }])
    const catalog = await gateway.listTools()
    expect(catalog.tools.map(tool => tool.name)).toEqual([
      'jianying__assets_inspect', 'jianying__assets_list', 'jianying__draft_create_preview',
      'jianying__draft_status', 'jianying__draft_validate',
    ])
    expect(catalog.tools.some(tool => tool.originalName === 'jy_build')).toBe(false)

    const created = await gateway.callTool({
      invocationId: 'preview-1', catalogVersion: catalog.catalogVersion, serverId: 'jianying',
      toolName: 'jianying__draft_create_preview', schemaHash: catalog.tools.find(tool => tool.name === 'jianying__draft_create_preview')!.schemaHash,
      arguments: { draftId: 'acceptance-1', plan: makePlan() }, timeoutMs: 60_000,
    })
    expect(created).toMatchObject({ draftId: 'acceptance-1', status: 'draft-ready-for-preview' })
    const status = await bridge.callTool('draft_status', { draftId: 'acceptance-1' }, new AbortController().signal)
    expect(status).toMatchObject({ draftId: 'acceptance-1', status: 'draft-ready-for-preview' })
    const duplicate = await gateway.callTool({
      invocationId: 'preview-2', catalogVersion: catalog.catalogVersion, serverId: 'jianying',
      toolName: 'jianying__draft_create_preview', schemaHash: catalog.tools.find(tool => tool.name === 'jianying__draft_create_preview')!.schemaHash,
      arguments: { draftId: 'acceptance-1', plan: makePlan() }, timeoutMs: 60_000,
    })
    expect(duplicate).toMatchObject({ draftId: 'acceptance-1', status: 'draft-ready-for-preview' })
    expect(builds).toBe(1)
  })
})
