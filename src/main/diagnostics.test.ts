import assert from 'node:assert/strict'
import test from 'node:test'
import { diagnosticDirectoryName, diagnosticSafeSegment, serializeDiagnostic } from './diagnostics.ts'
import { diagnosticReceiverOrigin } from './diagnostic-local.ts'

test('diagnostic output names are unique, path-safe and use Asia/Shanghai timestamps', () => {
  const date = Date.parse('2026-10-26T01:02:03Z')
  const first = diagnosticDirectoryName('12345678-rest', date)
  assert.match(first, /^chatgo-diagnostics-20261026090203-12345678-[a-f0-9-]+$/)
  assert.notEqual(first, diagnosticDirectoryName('12345678-rest', date))
  assert.match(diagnosticSafeSegment('../../escape/request:1'), /^[\w.-]+$/)
  assert.ok(!diagnosticSafeSegment('..').startsWith('.'))
})

test('raw diagnostic serialization retains original text, headers and error details', () => {
  const raw = { body: '原始正文\nnot redacted', headers: { Authorization: 'local-fixture-token', Cookie: 'local-fixture-cookie' }, error: new Error('full failure') }
  const saved = JSON.parse(serializeDiagnostic(raw))
  assert.equal(saved.body, raw.body)
  assert.deepEqual(saved.headers, raw.headers)
  assert.equal(saved.error.message, 'full failure')
  assert.match(saved.error.stack, /full failure/)
})

test('unsupported JSON values are represented explicitly rather than dropping the record', () => {
  const value: Record<string, unknown> = { counter: 12n, handler: () => 1 }
  value.self = value
  const saved = JSON.parse(serializeDiagnostic(value))
  assert.equal(saved.counter.$bigint, '12')
  assert.ok(saved.handler.$function.includes('1'))
  assert.equal(saved.self.$reference, 'already serialized / circular')
})

test('workspace diagnostic transport is restricted to a literal loopback origin', () => {
  assert.equal(diagnosticReceiverOrigin(undefined), 'http://127.0.0.1:18765')
  assert.equal(diagnosticReceiverOrigin('http://127.0.0.1:12345'), 'http://127.0.0.1:12345')
  for (const address of ['https://remote.example', 'http://localhost.evil.example', 'http://127.0.0.1@evil.example',
    'http://127.0.0.1/path', 'http://127.0.0.1/?redirect=https://remote.example']) {
    assert.throws(() => diagnosticReceiverOrigin(address))
  }
})
