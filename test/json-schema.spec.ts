import { describe, expect, it } from 'vitest'
import { CapabilityRegistry } from '../src/daemon/capability-registry.ts'
import { assertJsonSchema, normalizeJsonSchema, publicJsonSchema } from '../src/shared/json-schema.ts'
import type { OperationDescriptor } from '../src/shared/capabilities.ts'
import type { EnvironmentInvokeParams, JsonValue } from '../src/shared/protocol.ts'

describe('bounded operation JSON schemas', () => {
  it('validates required fields, types, bounds, and additional properties', () => {
    const schema = normalizeJsonSchema({
      type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 8 } },
      required: ['name'], additionalProperties: false,
    })
    expect(() => assertJsonSchema(schema, { name: 'clip' })).not.toThrow()
    expect(() => assertJsonSchema(schema, {})).toThrow(/required/)
    expect(() => assertJsonSchema(schema, { name: 4 })).toThrow(/declared type/)
    expect(() => assertJsonSchema(schema, { name: 'too-long-name' })).toThrow(/longer than allowed/)
    expect(() => assertJsonSchema(schema, { name: 'clip', path: 'C:\\secret' })).toThrow(/unsupported property/)
  })

  it('rejects external references and unsupported schema keywords', () => {
    expect(() => normalizeJsonSchema({ type: 'object', $ref: 'https://example.test/schema' })).toThrow(/unsupported keyword/)
    expect(() => normalizeJsonSchema({ type: 'string', pattern: '.*' })).toThrow(/unsupported keyword/)
  })

  it('publishes sanitized schemas and closes undeclared object fields', () => {
    expect(publicJsonSchema({
      type: 'object', description: 'local C:\\Users\\secret',
      properties: { name: { type: 'string', description: 'secret token' } },
    })).toEqual({ type: 'object', properties: { name: { type: 'string' } }, additionalProperties: false })
    expect(publicJsonSchema({ type: 'object', additionalProperties: true })).toBeUndefined()
    expect(publicJsonSchema({ type: 'object', properties: { path: { type: 'string', pattern: '.*' } } })).toBeUndefined()
  })

  it('validates invocation input and provider output in the local registry', async () => {
    const registry = new CapabilityRegistry()
    let calls = 0
    const operation: OperationDescriptor = {
      id: 'inspect', version: '1', input: 'json', output: 'json', idempotent: false, cancellable: false,
      sideEffects: [], approval: 'none', limits: { timeoutMs: 5_000, maxInputBytes: 8_192, maxOutputBytes: 8_192 },
      inputSchema: normalizeJsonSchema({ type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false }),
      outputSchema: normalizeJsonSchema({ type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false }),
    }
    registry.register({
      id: 'provider.schema', capabilities: [{ id: 'test.schema', version: '1', inputKinds: ['json'], outputKinds: ['json'],
        operations: [operation], probe: async () => ({ status: 'ready' }),
        handlers: { inspect: async () => { calls += 1; return { ok: true } } } }],
    })
    const summary = await registry.refresh()
    const invoke = (input: Readonly<Record<string, JsonValue>>, suffix: string): EnvironmentInvokeParams => ({
      invocationId: `invoke-${suffix}`, taskId: 'task-a', stepId: 'step-a', provider: 'provider.schema',
      capability: 'test.schema', capabilityVersion: '1', operation: 'inspect', operationVersion: '1',
      snapshotId: summary.snapshotId, idempotencyKey: `schema-${suffix}`, expiresAt: new Date(Date.now() + 5_000).toISOString(),
      limits: operation.limits, authorization: { version: 1, revision: 1, decision: 'grant', policy: 'always', reference: 'test-grant' }, input,
    })
    await expect(registry.invoke(invoke({ name: 'ok', extra: true }, 'bad-input'))).rejects.toThrow(/unsupported property/)
    expect(calls).toBe(0)
    await expect(registry.invoke(invoke({ name: 'ok' }, 'valid-input'))).resolves.toEqual({ ok: true })
    expect(calls).toBe(1)
  })
})
