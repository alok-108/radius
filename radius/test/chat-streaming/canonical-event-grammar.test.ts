import assert from 'node:assert/strict'
import test from 'node:test'

import {
  CanonicalEventGrammarValidator,
  canonicalEventGrammarErrors,
  validateCanonicalEventStream,
} from '@inspector/chat-core/agent/canonical-event-grammar'

type GrammarEvent = Parameters<typeof validateCanonicalEventStream>[0][number]

function rules(events: readonly GrammarEvent[]): string[] {
  return validateCanonicalEventStream(events).map((violation) => `${violation.severity}:${violation.rule}`)
}

test('legal turn stream produces no violations', () => {
  assert.deepEqual(rules([
    { kind: 'turn.started', turnId: 't1', seq: 1 },
    { kind: 'message.delta', turnId: 't1', seq: 2, payload: { itemId: 'm1' } },
    { kind: 'tool.started', turnId: 't1', seq: 3, payload: { toolId: 'tool-1' } },
    { kind: 'tool.output.delta', turnId: 't1', seq: 4, payload: { toolId: 'tool-1' } },
    { kind: 'tool.completed', turnId: 't1', seq: 5, payload: { toolId: 'tool-1' } },
    { kind: 'message.completed', turnId: 't1', seq: 6, payload: { itemId: 'm1' } },
    { kind: 'turn.completed', turnId: 't1', seq: 7 },
  ]), [])
})

test('withdrawn tools are not reported as dangling at turn completion', () => {
  assert.deepEqual(rules([
    { kind: 'tool.started', payload: { toolId: 'withdrawn-tool' } },
    { kind: 'transcript.retracted', payload: { targets: [{ kind: 'tool', id: 'withdrawn-tool' }] } },
    { kind: 'turn.completed' },
  ]), [])
})

test('adapter input streams without turnId or seq validate as one turn scope', () => {
  assert.deepEqual(rules([
    { kind: 'message.delta', payload: { itemId: 'm1' } },
    { kind: 'turn.completed' },
  ]), [])
})

test('streaming after turn.completed is the cancel-flash error', () => {
  // Regression shape: a tool from a cancelled turn keeps streaming after the
  // turn's terminal event — the codex cancel->resend flash class.
  const violations = validateCanonicalEventStream([
    { kind: 'tool.started', turnId: 't1', payload: { toolId: 'tool-1' } },
    { kind: 'turn.completed', turnId: 't1' },
    { kind: 'tool.output.delta', turnId: 't1', payload: { toolId: 'tool-1' } },
    { kind: 'tool.started', turnId: 't1', payload: { toolId: 'tool-2' } },
  ])
  assert.deepEqual(
    canonicalEventGrammarErrors(violations).map((violation) => [violation.rule, violation.eventIndex]),
    [
      ['stream-event-after-turn-completed', 2],
      ['stream-event-after-turn-completed', 3],
    ],
  )
  assert.ok(violations.some((violation) =>
    violation.rule === 'dangling-tool-at-turn-completed' && violation.itemKey === 'tool:tool-1'))
})

test('events in a different turn scope are not blamed on a completed turn', () => {
  assert.deepEqual(rules([
    { kind: 'tool.started', turnId: 't1', payload: { toolId: 'tool-1' } },
    { kind: 'tool.completed', turnId: 't1', payload: { toolId: 'tool-1' } },
    { kind: 'turn.completed', turnId: 't1' },
    { kind: 'message.delta', turnId: 't2', payload: { itemId: 'm2' } },
    { kind: 'turn.completed', turnId: 't2' },
  ]), [])
})

test('duplicate turn.completed is an error', () => {
  assert.deepEqual(rules([
    { kind: 'turn.completed', turnId: 't1' },
    { kind: 'turn.completed', turnId: 't1' },
  ]), ['error:duplicate-turn-completed'])
})

test('delta after the item completed is an error', () => {
  assert.deepEqual(rules([
    { kind: 'message.delta', turnId: 't1', payload: { itemId: 'm1' } },
    { kind: 'message.completed', turnId: 't1', payload: { itemId: 'm1' } },
    { kind: 'message.delta', turnId: 't1', payload: { itemId: 'm1' } },
  ]), ['error:delta-after-item-completed'])
})

test('seq must advance within a turn', () => {
  assert.deepEqual(rules([
    { kind: 'message.delta', turnId: 't1', seq: 5, payload: { itemId: 'm1' } },
    { kind: 'message.delta', turnId: 't1', seq: 5, payload: { itemId: 'm1' } },
    { kind: 'message.delta', turnId: 't1', seq: 4, payload: { itemId: 'm1' } },
  ]), ['error:seq-regression', 'error:seq-regression'])
})

test('orphan completions and unresolved permissions are warnings, not errors', () => {
  const violations = validateCanonicalEventStream([
    { kind: 'tool.completed', turnId: 't1', payload: { toolId: 'tool-1' } },
    { kind: 'permission.requested', turnId: 't1', payload: { permissionId: 'perm-1' } },
    { kind: 'permission.resolved', turnId: 't1', payload: { permissionId: 'perm-2' } },
    { kind: 'turn.completed', turnId: 't1' },
  ])
  assert.deepEqual(canonicalEventGrammarErrors(violations), [])
  assert.deepEqual(violations.map((violation) => violation.rule), [
    'orphan-item-completion',
    'orphan-permission-resolution',
    'unresolved-permission-at-turn-completed',
  ])
})

test('resolved permissions and events without stable identity stay silent', () => {
  assert.deepEqual(rules([
    { kind: 'permission.requested', turnId: 't1', payload: { permissionId: 'perm-1' } },
    { kind: 'permission.resolved', turnId: 't1', payload: { permissionId: 'perm-1' } },
    // No toolId/itemId/parentId: pairing rules must not guess from eventId.
    { kind: 'tool.completed', turnId: 't1', eventId: 'evt-1' },
    { kind: 'turn.completed', turnId: 't1' },
  ]), [])
})

test('incremental observe reports violations at the offending event', () => {
  const validator = new CanonicalEventGrammarValidator()
  assert.deepEqual(validator.observe({ kind: 'turn.completed', turnId: 't1' }), [])
  const violations = validator.observe({ kind: 'message.delta', turnId: 't1', payload: { itemId: 'm1' } })
  assert.equal(violations.length, 1)
  assert.equal(violations[0].rule, 'stream-event-after-turn-completed')
  assert.equal(violations[0].eventIndex, 1)
  assert.deepEqual(validator.finish(), [])
})
