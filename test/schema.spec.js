import test from 'node:test'
import assert from 'node:assert/strict'
import { OUTPUT_SCHEMA } from '../schema.js'

// Mirror of dsh-tools' supported JSON Schema subset (assertSupportedJsonSchema):
// type/oneOf/properties/required/additionalProperties/items/enum/const + annotations.
const TYPES = ['string', 'number', 'integer', 'boolean', 'null', 'object', 'array']
const ANNOTATIONS = new Set(['description', 'title', 'default', 'examples', 'deprecated'])
const CONSTRAINTS = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const'])

function check(node, path, violations, seen) {
  if (typeof node !== 'object' || node === null || Array.isArray(node)) { violations.push(`${path} must be a schema object`); return }
  if (seen.has(node)) { violations.push(`${path} is circular`); return }
  seen.add(node)
  for (const key of Object.keys(node)) {
    if (CONSTRAINTS.has(key) || ANNOTATIONS.has(key)) continue
    violations.push(`${path}.${key} is not a supported keyword`)
  }
  const hasType = Object.hasOwn(node, 'type')
  const hasOneOf = Object.hasOwn(node, 'oneOf')
  if (hasType && hasOneOf) violations.push(`${path} cannot declare both type and oneOf`)
  if (hasOneOf) {
    for (const key of Object.keys(node)) if (key !== 'oneOf' && !ANNOTATIONS.has(key)) violations.push(`${path}.${key} is not supported beside oneOf`)
    assert.ok(Array.isArray(node.oneOf) && node.oneOf.length >= 2, `${path}.oneOf needs >=2 branches`)
    node.oneOf.forEach((branch, i) => check(branch, `${path}.oneOf[${i}]`, violations, seen))
  }
  if (hasType) {
    assert.ok(TYPES.includes(node.type), `${path}.type must be a single supported type string`)
    if (Object.hasOwn(node, 'required')) {
      assert.equal(node.type, 'object', `${path}.required only on object`)
      assert.ok(Array.isArray(node.required) && node.required.every(k => typeof k === 'string'), `${path}.required must be an array of strings`)
      for (const key of node.required) assert.ok(Object.hasOwn(node.properties ?? {}, key), `${path}.required names undeclared ${key}`)
    }
    if (Object.hasOwn(node, 'properties')) {
      assert.equal(node.type, 'object')
      for (const [key, child] of Object.entries(node.properties)) check(child, `${path}.properties.${key}`, violations, seen)
    }
    if (Object.hasOwn(node, 'additionalProperties')) assert.equal(typeof node.additionalProperties, 'boolean')
    if (Object.hasOwn(node, 'const')) assert.ok(['string', 'number', 'integer', 'boolean', 'null'].includes(node.type))
  }
  seen.delete(node)
}

test('output schema belongs to the supported JSON Schema subset', () => {
  const violations = []
  check(OUTPUT_SCHEMA, 'schema', violations, new Set())
  assert.deepEqual(violations, [])
})

test('each oneOf branch declares its required fields as arrays', () => {
  for (const branch of OUTPUT_SCHEMA.oneOf) {
    assert.ok(Array.isArray(branch.required))
    assert.ok(branch.required.includes('kind'))
    assert.equal(branch.properties.kind.const !== undefined, true)
  }
})

test('canonical results carry every required field of their branch', () => {
  const samples = [
    { kind: 'background', jobId: 'j1', cwd: 'C:\\x' },
    { kind: 'promoted', cwd: 'C:\\x', jobId: 'j1', timeoutMs: 1000, output: 'out' },
    {
      kind: 'foreground', cwd: 'C:\\x', exitCode: null, signal: null,
      timedOut: false, aborted: false, timeoutMs: 1000,
      stdout: { text: 'a', truncated: false }, stderr: { text: '', truncated: false },
    },
  ]
  for (const sample of samples) {
    const branch = OUTPUT_SCHEMA.oneOf.find(b => b.properties.kind.const === sample.kind)
    for (const key of branch.required) assert.ok(Object.hasOwn(sample, key), `${sample.kind} missing ${key}`)
    for (const key of ['stdout', 'stderr']) {
      if (sample[key] === undefined) continue
      for (const req of branch.properties[key].required) assert.ok(Object.hasOwn(sample[key], req))
    }
  }
})
