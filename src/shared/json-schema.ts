/** Bounded JSON Schema subset used for typed operation contracts. */
export type JsonSchema = Readonly<Record<string, unknown>>

const JSON_SCHEMA_KEYS = new Set([
  '$schema', 'type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const',
  'minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems', 'minProperties', 'maxProperties',
])
const JSON_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])
const MAX_SCHEMA_BYTES = 16 * 1024
const MAX_SCHEMA_NODES = 512
const MAX_SCHEMA_DEPTH = 16

/** Validate and clone a bounded JSON Schema subset. External references and executable keywords are rejected. */
export function normalizeJsonSchema(value: unknown, label = 'JSON schema'): JsonSchema {
  if (!isRecord(value)) throw new TypeError(`${label} must be an object`)
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_SCHEMA_BYTES) throw new RangeError(`${label} exceeds the size limit`)
  let nodes = 0
  const visit = (schema: unknown, depth: number): void => {
    if (!isRecord(schema)) throw new TypeError(`${label} contains an invalid schema node`)
    if (++nodes > MAX_SCHEMA_NODES || depth > MAX_SCHEMA_DEPTH) throw new RangeError(`${label} is too complex`)
    if (Object.keys(schema).some(key => !JSON_SCHEMA_KEYS.has(key))) throw new TypeError(`${label} contains an unsupported keyword`)
    if (schema.$schema !== undefined && typeof schema.$schema !== 'string') throw new TypeError(`${label} $schema is invalid`)
    if (schema.type !== undefined) {
      const types = Array.isArray(schema.type) ? schema.type : [schema.type]
      if (types.length === 0 || types.length > JSON_TYPES.size || types.some(type => typeof type !== 'string' || !JSON_TYPES.has(type))
        || new Set(types).size !== types.length) throw new TypeError(`${label} type is invalid`)
    }
    if (schema.properties !== undefined) {
      if (!isRecord(schema.properties) || Object.keys(schema.properties).length > 64) throw new TypeError(`${label} properties are invalid`)
      for (const child of Object.values(schema.properties)) visit(child, depth + 1)
    }
    if (schema.required !== undefined) {
      if (!Array.isArray(schema.required) || schema.required.length > 64
        || schema.required.some(key => typeof key !== 'string' || key.length === 0 || key.length > 128)
        || new Set(schema.required).size !== schema.required.length
        || (isRecord(schema.properties) && schema.required.some(key => !Object.hasOwn(schema.properties!, key)))) {
        throw new TypeError(`${label} required is invalid`)
      }
    }
    if (schema.additionalProperties !== undefined) {
      if (typeof schema.additionalProperties === 'boolean') {
        // Boolean schema.
      } else visit(schema.additionalProperties, depth + 1)
    }
    if (schema.items !== undefined) visit(schema.items, depth + 1)
    if (schema.enum !== undefined && (!Array.isArray(schema.enum) || schema.enum.length === 0 || schema.enum.length > 64)) {
      throw new TypeError(`${label} enum is invalid`)
    }
    for (const key of ['minimum', 'maximum'] as const) {
      if (schema[key] !== undefined && (typeof schema[key] !== 'number' || !Number.isFinite(schema[key]))) {
        throw new TypeError(`${label} ${key} is invalid`)
      }
    }
    for (const key of ['minLength', 'maxLength', 'minItems', 'maxItems', 'minProperties', 'maxProperties'] as const) {
      if (schema[key] !== undefined && (!Number.isSafeInteger(schema[key]) || Number(schema[key]) < 0 || Number(schema[key]) > 1_000_000)) {
        throw new TypeError(`${label} ${key} is invalid`)
      }
    }
    if (typeof schema.minLength === 'number' && typeof schema.maxLength === 'number' && schema.minLength > schema.maxLength
      || typeof schema.minItems === 'number' && typeof schema.maxItems === 'number' && schema.minItems > schema.maxItems
      || typeof schema.minProperties === 'number' && typeof schema.maxProperties === 'number' && schema.minProperties > schema.maxProperties
      || typeof schema.minimum === 'number' && typeof schema.maximum === 'number' && schema.minimum > schema.maximum) {
      throw new TypeError(`${label} has inconsistent bounds`)
    }
  }
  visit(value, 0)
  return structuredClone(value) as JsonSchema
}

/** Throw when a value fails the supported JSON Schema subset. Error messages omit user values. */
export function assertJsonSchema(schema: JsonSchema, value: unknown, label = 'value'): void {
  validateValue(schema, value, label, 0)
}

/** Remove provider-authored text and unsupported details before an input contract is published. */
export function publicJsonSchema(value: unknown): JsonSchema | undefined {
  if (!isRecord(value)) return undefined
  const validateSource = (schema: Record<string, unknown>, depth: number): void => {
    if (depth > MAX_SCHEMA_DEPTH || Object.keys(schema).some(key => !JSON_SCHEMA_KEYS.has(key) && key !== 'title' && key !== 'description')) {
      throw new TypeError('unsupported MCP schema keyword')
    }
    if (isRecord(schema.properties)) for (const child of Object.values(schema.properties)) {
      if (!isRecord(child)) throw new TypeError('invalid MCP schema property')
      validateSource(child, depth + 1)
    }
    if (schema.items !== undefined) {
      if (!isRecord(schema.items)) throw new TypeError('invalid MCP item schema')
      validateSource(schema.items, depth + 1)
    }
    if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') {
      if (!isRecord(schema.additionalProperties)) throw new TypeError('invalid MCP additionalProperties schema')
      validateSource(schema.additionalProperties, depth + 1)
    }
  }
  const clean = (schema: Record<string, unknown>): Record<string, unknown> => {
    if (schema.type === 'object' && schema.properties === undefined && schema.additionalProperties !== false) {
      throw new TypeError('open object schemas need a reviewed input contract')
    }
    const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    if (schema.type !== undefined) result.type = structuredClone(schema.type)
    for (const key of ['minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems', 'minProperties', 'maxProperties'] as const) {
      if (schema[key] !== undefined) result[key] = schema[key]
    }
    if (Array.isArray(schema.required)) result.required = schema.required.filter((item): item is string => typeof item === 'string')
    if (Array.isArray(schema.enum)) result.enum = structuredClone(schema.enum)
    if (Object.hasOwn(schema, 'const')) result.const = structuredClone(schema.const)
    if (isRecord(schema.properties)) {
      const properties: Record<string, unknown> = Object.create(null) as Record<string, unknown>
      for (const [name, child] of Object.entries(schema.properties)) {
        if (isRecord(child)) properties[name] = clean(child)
      }
      result.properties = properties
    }
    if (schema.items !== undefined && isRecord(schema.items)) result.items = clean(schema.items)
    if (schema.type === 'object' || schema.properties !== undefined || schema.additionalProperties !== undefined) {
      if (isRecord(schema.additionalProperties)) result.additionalProperties = clean(schema.additionalProperties)
      else result.additionalProperties = false
    }
    return result
  }
  try {
    validateSource(value, 0)
    return normalizeJsonSchema(clean(value), 'MCP input schema')
  } catch { return undefined }
}

function validateValue(schema: JsonSchema, value: unknown, label: string, depth: number): void {
  if (depth > MAX_SCHEMA_DEPTH) throw new RangeError(`${label} exceeds schema depth`)
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type]
    if (!types.some(type => matchesType(String(type), value))) throw new TypeError(`${label} does not match its declared type`)
  }
  if (Array.isArray(schema.enum) && !schema.enum.some(item => JSON.stringify(item) === JSON.stringify(value))) {
    throw new TypeError(`${label} is outside its declared enum`)
  }
  if (Object.hasOwn(schema, 'const') && JSON.stringify(schema.const) !== JSON.stringify(value)) {
    throw new TypeError(`${label} does not match its declared constant`)
  }
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && [...value].length < schema.minLength) throw new TypeError(`${label} is shorter than allowed`)
    if (typeof schema.maxLength === 'number' && [...value].length > schema.maxLength) throw new TypeError(`${label} is longer than allowed`)
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) throw new TypeError(`${label} is below its minimum`)
    if (typeof schema.maximum === 'number' && value > schema.maximum) throw new TypeError(`${label} exceeds its maximum`)
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) throw new TypeError(`${label} has too few items`)
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) throw new TypeError(`${label} has too many items`)
    if (isRecord(schema.items)) value.forEach((item, index) => validateValue(schema.items as JsonSchema, item, `${label}[${index}]`, depth + 1))
  }
  if (isRecord(value)) {
    const keys = Object.keys(value)
    if (typeof schema.minProperties === 'number' && keys.length < schema.minProperties) throw new TypeError(`${label} has too few properties`)
    if (typeof schema.maxProperties === 'number' && keys.length > schema.maxProperties) throw new TypeError(`${label} has too many properties`)
    const properties = isRecord(schema.properties) ? schema.properties : undefined
    for (const key of Array.isArray(schema.required) ? schema.required : []) {
      if (typeof key === 'string' && !Object.hasOwn(value, key)) throw new TypeError(`${label}.${key} is required`)
    }
    for (const [key, item] of Object.entries(value)) {
      if (properties !== undefined && Object.hasOwn(properties, key)) {
        const propertySchema = properties[key]
        if (isRecord(propertySchema)) validateValue(propertySchema, item, `${label}.${key}`, depth + 1)
      } else if (schema.additionalProperties === false) throw new TypeError(`${label} contains an unsupported property`)
      else if (isRecord(schema.additionalProperties)) validateValue(schema.additionalProperties, item, `${label}.${key}`, depth + 1)
    }
  }
}

function matchesType(type: string, value: unknown): boolean {
  switch (type) {
    case 'object': return isRecord(value)
    case 'array': return Array.isArray(value)
    case 'string': return typeof value === 'string'
    case 'number': return typeof value === 'number' && Number.isFinite(value)
    case 'integer': return typeof value === 'number' && Number.isSafeInteger(value)
    case 'boolean': return typeof value === 'boolean'
    case 'null': return value === null
    default: return false
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
