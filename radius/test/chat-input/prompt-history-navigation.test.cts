import assert from 'node:assert/strict'
import test from 'node:test'
import { resolvePromptHistoryNavigation } from '../../../packages/chat-ui/src/composer/promptHistoryNavigation.ts'

test('prompt history walks newest to oldest and then back to the scratch draft', () => {
  const newest = resolvePromptHistoryNavigation('ArrowUp', 3, null)
  assert.deepEqual(newest, { kind: 'entry', cursor: 2 })

  const older = resolvePromptHistoryNavigation('ArrowUp', 3, newest.cursor)
  assert.deepEqual(older, { kind: 'entry', cursor: 1 })

  const newer = resolvePromptHistoryNavigation('ArrowDown', 3, older.cursor)
  assert.deepEqual(newer, { kind: 'entry', cursor: 2 })

  assert.deepEqual(
    resolvePromptHistoryNavigation('ArrowDown', 3, newer.cursor),
    { kind: 'scratch', cursor: null },
  )
})

test('prompt history clamps at the oldest entry and ignores ArrowDown before navigation starts', () => {
  assert.deepEqual(
    resolvePromptHistoryNavigation('ArrowUp', 2, 0),
    { kind: 'entry', cursor: 0 },
  )
  assert.deepEqual(
    resolvePromptHistoryNavigation('ArrowDown', 2, null),
    { kind: 'none', cursor: null },
  )
  assert.deepEqual(
    resolvePromptHistoryNavigation('ArrowUp', 0, null),
    { kind: 'none', cursor: null },
  )
})
