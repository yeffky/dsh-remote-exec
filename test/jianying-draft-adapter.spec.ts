import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createJianyingDraftProvider } from '../src/daemon/jianying-draft-adapter.ts'
import type { McpStdioClient } from '../src/daemon/mcp-stdio.ts'

const temporaryRoots: string[] = []

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function createHandler() {
  const assetRoot = mkdtempSync(join(tmpdir(), 'jianying-adapter-test-'))
  temporaryRoots.push(assetRoot)
  const provider = createJianyingDraftProvider('dsh.jianying.local', {} as McpStdioClient, {
    assetRoot,
    toolSchemaHashes: { getCapabilities: '', validatePlan: '', createDraft: '', installDraft: '' },
  }, async () => true)
  const handler = provider.capabilities[0]?.handlers?.['draft.create-preview']
  if (!handler) throw new Error('draft.create-preview handler was not registered')
  return handler
}

describe('Jianying draft plan validation', () => {
  it('explains that the primary track field is main', async () => {
    const handler = createHandler()
    await expect(handler({ plan: { main_track: [] } }, new AbortController().signal, () => {}))
      .rejects.toThrow('use "main" for the primary timeline array')
  })

  it('explains that media extensions belong in path, not asset IDs', async () => {
    const handler = createHandler()
    await expect(handler({ plan: {
      schema_version: '1.0', name: 'Preview',
      assets: [{ id: 'clip.mp4', path: 'clip.mp4' }],
      main: [{ asset_id: 'clip.mp4', source_start_us: 0, target_start_us: 0, duration_us: 1_000_000 }],
    } }, new AbortController().signal, () => {}))
      .rejects.toThrow('Keep the file extension in path')
  })

  it('explains when a timeline timestamp misses a frame boundary', async () => {
    const handler = createHandler()
    await expect(handler({ plan: {
      schema_version: '1.0', name: 'Preview',
      assets: [{ id: 'clip', path: 'clip.mp4' }],
      main: [{ asset_id: 'clip', source_start_us: 0, target_start_us: 0, duration_us: 333_330 }],
    } }, new AbortController().signal, () => {}))
      .rejects.toThrow('timestamps must align to 30 fps frame boundaries')
  })
})
