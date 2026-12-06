/** Print local schema fingerprints for the four supported Jianying MCP tools. */
import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { McpStdioClient, type McpStdioConfig } from './mcp-stdio.ts'

const toolNames = {
  getCapabilities: 'get_capabilities',
  validatePlan: 'validate_draft_plan',
  createDraft: 'create_draft',
  installDraft: 'install_draft',
} as const

async function main(): Promise<void> {
  const configPath = process.argv[2]
  if (configPath === undefined || !isAbsolute(configPath)) throw new TypeError('usage: inspect-jianying-mcp <absolute-windows-agent-config>')
  const parsed: unknown = JSON.parse(readFileSync(configPath, 'utf8'))
  if (!isRecord(parsed) || !Array.isArray(parsed.providers)) throw new TypeError('invalid Windows Agent config')
  const provider = parsed.providers.map(readJianyingProvider).find(item => item !== undefined)
  if (provider === undefined) throw new Error('no jianying-draft-mcp provider is configured')
  const client = new McpStdioClient(provider.mcp)
  try {
    const tools = await client.tools()
    const toolSchemaHashes: Record<string, string> = {}
    for (const [key, name] of Object.entries(toolNames)) {
      if (!tools.has(name)) throw new Error(`reviewed Jianying MCP tool is not advertised: ${name}`)
      const hash = await client.toolInputSchemaHash(name)
      if (hash === undefined) throw new Error(`Jianying MCP tool has no JSON input schema: ${name}`)
      toolSchemaHashes[key] = hash
    }
    process.stdout.write(`${JSON.stringify({ provider: provider.id, toolSchemaHashes }, null, 2)}\n`)
  } finally {
    await client.close()
  }
}

interface JianyingProviderConfig {
  readonly id: string
  readonly mcp: McpStdioConfig
}

function readJianyingProvider(value: unknown): JianyingProviderConfig | undefined {
  if (!isRecord(value) || value.adapter !== 'jianying-draft-mcp' || typeof value.id !== 'string' || !isRecord(value.mcp)) return undefined
  const mcp = value.mcp
  if (typeof mcp.command !== 'string' || !isAbsolute(mcp.command) || !Array.isArray(mcp.args)
    || !mcp.args.every(argument => typeof argument === 'string')) return undefined
  if (mcp.cwd !== undefined && (typeof mcp.cwd !== 'string' || !isAbsolute(mcp.cwd))) return undefined
  if (mcp.env !== undefined && (!isRecord(mcp.env) || !Object.values(mcp.env).every(item => typeof item === 'string'))) return undefined
  const env = isRecord(mcp.env) ? Object.fromEntries(Object.entries(mcp.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) : undefined
  return {
    id: value.id,
    mcp: {
      command: mcp.command,
      args: mcp.args.map(argument => String(argument)),
      ...(typeof mcp.cwd === 'string' ? { cwd: mcp.cwd } : {}),
      ...(env === undefined ? {} : { env }),
    },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

if (process.argv[1]?.toLowerCase().endsWith('inspect-jianying-mcp.js')) {
  void main().catch(error => {
    const message = error instanceof Error ? error.message : 'unknown error'
    process.stderr.write(`${message.replace(/[\r\n]/g, ' ').slice(0, 256)}\n`)
    process.exitCode = 1
  })
}
