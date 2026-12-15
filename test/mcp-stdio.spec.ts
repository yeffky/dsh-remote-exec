import { afterEach, describe, expect, it } from 'vitest'
import { McpStdioClient } from '../src/daemon/mcp-stdio.ts'

const clients: McpStdioClient[] = []

afterEach(async () => {
  await Promise.all(clients.splice(0).map(client => client.close()))
})

describe('McpStdioClient', () => {
  it('initializes, confirms tool discovery, and returns structured content', async () => {
    const server = `
      const { createInterface } = require('node:readline');
      const lines = createInterface({ input: process.stdin });
      lines.on('line', line => {
        const message = JSON.parse(line);
        if (message.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'fixture', version: '1' } } }) + '\\n');
        else if (message.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 'read_project', inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'C:\\\\Users\\\\private' } }, required: ['name'], additionalProperties: true }, outputSchema: { type: 'object', properties: { accepted: { type: 'boolean' } }, required: ['accepted'] } }] } }) + '\\n');
        else if (message.method === 'tools/call') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { structuredContent: { accepted: true, input: message.params.arguments } } }) + '\\n');
      });
    `
    const client = new McpStdioClient({ command: process.execPath, args: ['--input-type=commonjs', '-e', server] })
    clients.push(client)
    expect([...(await client.tools())]).toEqual(['read_project'])
    expect(await client.toolInputSchema('read_project')).toMatchObject({ type: 'object', properties: { name: { type: 'string' } } })
    const inspected = await client.inspectTools()
    expect(inspected[0]?.inputSchema).toEqual({
      type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false,
    })
    expect(inspected[0]?.outputSchema).toEqual({
      type: 'object', properties: { accepted: { type: 'boolean' } }, required: ['accepted'], additionalProperties: false,
    })
    expect(await client.callTool('read_project', { name: 'timeline' }, new AbortController().signal)).toEqual({
      accepted: true, input: { name: 'timeline' },
    })
    await expect(client.callTool('unlisted_tool', {}, new AbortController().signal)).rejects.toThrow(/not currently advertised/)
  })
})
