import assert from 'node:assert/strict'
import test from 'node:test'

import { createPageDraft } from '../../src/renderer/internal-pages/chat/use-chat-page-draft.ts'

test('typing updates only the local subscriber and mirrors the latest draft to the host after 250 ms', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const draft = createPageDraft()
  const edits: string[] = []
  const writes: string[] = []
  const unsubscribe = draft.subscribe(() => edits.push(draft.getSnapshot()))
  draft.edit('a', () => writes.push('a'))
  t.mock.timers.tick(200)
  draft.edit('ab', () => writes.push('ab'))
  t.mock.timers.tick(249)
  assert.deepEqual(edits, ['a', 'ab'])
  assert.deepEqual(writes, [])
  t.mock.timers.tick(1)
  assert.deepEqual(writes, ['ab'])
  unsubscribe()
  draft.flush()
  assert.deepEqual(writes, ['ab'])
})

test('restoring a different conversation flushes the previous surface without copying its draft', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const draft = createPageDraft()
  const writes: string[] = []
  draft.edit('previous', () => writes.push(draft.getSnapshot()))
  draft.restore('new')
  assert.deepEqual(writes, ['previous'])
  assert.equal(draft.getSnapshot(), 'new')
  t.mock.timers.tick(1000)
  assert.deepEqual(writes, ['previous'])
})

test('sending cancels a pending write and clears only the sending surface immediately', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const page = createPageDraft()
  const side = createPageDraft()
  const writes: string[] = []
  page.edit('sent', () => writes.push('sent'))
  side.edit('private', () => writes.push('private'))
  page.edit('', () => writes.push(''))
  assert.deepEqual(writes, [''])
  assert.equal(side.getSnapshot(), 'private')
  t.mock.timers.tick(250)
  assert.deepEqual(writes, ['', 'private'])
})
