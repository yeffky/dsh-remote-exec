import { describe, expect, it } from 'vitest'
import { decideMcpAuthorization, validateMcpGrants, type McpGrant } from '../src/cloud/execution-policy.ts'

const expiresAt = new Date(Date.now() + 60_000).toISOString()
const request = { deviceId: 'windows-main', serverId: 'jianying', toolName: 'jianying__assets_list', taskId: 'task-1' }
const grant = (override: Partial<McpGrant> = {}): McpGrant => ({
  id: 'mcp-grant-1', ...request, mode: 'always', expiresAt, ...override,
})

describe('MCP tool authorization', () => {
  it('requires a grant for the exact device, server, tool and task', () => {
    const active = grant()
    validateMcpGrants([active])
    expect(decideMcpAuthorization(request, [active])).toEqual({ kind: 'granted', grantId: active.id, mode: 'always' })
    expect(decideMcpAuthorization({ ...request, deviceId: 'another-device' }, [active])).toEqual({ kind: 'review', mode: 'ask' })
    expect(decideMcpAuthorization({ ...request, toolName: 'other__assets_list' }, [active])).toEqual({ kind: 'review', mode: 'ask' })
  })

  it('applies the strictest overlapping matching grant and ignores expired or revoked grants', () => {
    expect(decideMcpAuthorization(request, [grant(), grant({ id: 'mcp-review', mode: 'ask' })]))
      .toEqual({ kind: 'review', mode: 'ask' })
    expect(decideMcpAuthorization(request, [grant({ expiresAt: new Date(Date.now() - 1).toISOString() })]))
      .toEqual({ kind: 'review', mode: 'ask' })
    expect(decideMcpAuthorization(request, [grant({ revokedAt: new Date().toISOString() })]))
      .toEqual({ kind: 'review', mode: 'ask' })
  })

  it('rejects scopes that omit or combine task and project identity', () => {
    expect(() => validateMcpGrants([grant({ taskId: undefined })])).toThrow('exactly one')
    expect(() => validateMcpGrants([grant({ projectId: 'project-1' })])).toThrow('exactly one')
  })
})
