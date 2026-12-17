import assert from 'node:assert/strict'
import test from 'node:test'
import type { ChatMessage } from '@inspector/contracts'
import { buildUserMessageEntryRecords } from '../../src/renderer/features/chat/components/chat-surface.helpers'

test('the confirmed queue steer stays anchored to its stamped turn when a later turn starts', () => {
  const initial: ChatMessage = {
    id: 'u', role: 'user', parts: [{ type: 'text', text: 'Initial' }],
    metadata: { activeTurnIndex: 4 },
  }
  const later: ChatMessage = {
    id: 'v', role: 'user', parts: [{ type: 'text', text: 'Later' }],
    metadata: { activeTurnIndex: 6 },
  }
  const steer: ChatMessage = {
    id: 's', role: 'user', parts: [{ type: 'text', text: 'Adjust' }],
    metadata: { delivery: 'steer', turnId: 'turn-4', clientMessageId: 'queue-steer-s' },
  }
  const runs = [4, 6].map(turnIndex => ({
    key: String(turnIndex), runId: String(turnIndex), turnId: 'turn-' + turnIndex, turnIndex, items: [],
  }))
  const records = buildUserMessageEntryRecords([initial, later, steer, { ...steer, id: 'echo' }], [], runs)
  assert.deepEqual(records.map(({ entry }) => [entry.turnIndex, entry.text, entry.delivery]), [
    [4, 'Initial', undefined], [6, 'Later', undefined], [4, 'Adjust', 'steer'],
  ])
})
