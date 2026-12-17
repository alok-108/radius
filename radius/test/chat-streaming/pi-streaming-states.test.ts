import test from 'node:test'
import assert from 'node:assert/strict'

import { isInterleavedAdapter } from '../../../packages/chat-core/src/agent/tool-detection.ts'
import { groupInterleavedBatches } from '../../../packages/chat-core/src/agent/group-interleaved.ts'

function readTool(status: 'started' | 'completed' = 'started') {
  return {
    kind: 'tool',
    key: 'tool-1',
    runId: 'pi-run-1',
    callId: 'read-1',
    toolName: 'Read',
    label: 'Reading src/app.ts',
    status,
    payload: { args: { path: 'src/app.ts' } },
  } as const
}

test('Pi is treated as an interleaved adapter for Codex-style streaming rows', () => {
  assert.equal(isInterleavedAdapter('pi'), true)
})

test('Codex bridge is treated as an interleaved adapter for harness-normalized events', () => {
  assert.equal(isInterleavedAdapter('codex-bridge'), true)
})

test('active Pi exploration groups thinking and tools into one streaming row', () => {
  const tool = readTool('started')
  const grouped = groupInterleavedBatches(
    [tool],
    new Map([
      ['pi-run-1', [{
        items: [
          { kind: 'thinking-segment', key: 'thinking-segment-0', text: 'Inspecting the workspace' },
          tool,
        ],
        startedAtMs: 1_000,
        isComplete: false,
        startKeyNum: 0,
      }]],
    ]),
    new Set(['tool-1']),
  )

  assert.equal(grouped.length, 1)
  assert.equal(grouped[0].kind, 'interleaved-explore')
  assert.equal(grouped[0].isActive, true)
  assert.equal(grouped[0].items.length, 2)
  assert.equal(grouped[0].items[0].kind, 'thinking-segment')
  assert.equal(grouped[0].items[1].kind, 'tool')
})

test('completed Pi exploration stays before the assistant reply and stops shimmering', () => {
  const tool = readTool('completed')
  const assistant = {
    kind: 'assistant',
    key: 'assistant-2',
    runId: 'pi-run-1',
    segmentId: 'message-1',
    text: 'Done.',
    isFinal: false,
  } as const

  const grouped = groupInterleavedBatches(
    [tool, assistant],
    new Map([
      ['pi-run-1', [{
        items: [tool],
        startedAtMs: 1_000,
        completedAtMs: 2_500,
        isComplete: true,
        startKeyNum: 1,
      }]],
    ]),
    new Set(['tool-1']),
  )

  assert.equal(grouped.length, 2)
  assert.equal(grouped[0].kind, 'interleaved-explore')
  assert.equal(grouped[0].isActive, false)
  assert.equal(grouped[1].kind, 'assistant')
  assert.equal(grouped[1].text, 'Done.')
})
