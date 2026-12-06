import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: { 'windows-agent': '../src/daemon/windows-agent.ts' },
  outDir: 'agent-lib',
  format: 'esm',
  fixedExtension: false,
  platform: 'node',
  target: 'es2024',
  dts: false,
  clean: true,
  deps: { neverBundle: ['ws'] },
})
