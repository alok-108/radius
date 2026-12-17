import assert from 'node:assert/strict'
import test from 'node:test'

import { createCanonicalRadiusAgentEvent, RadiusAgentEventReducer } from '../../../packages/chat-core/src/index.ts'
import { eventForRenderers } from '../../src/main/lib/chat/live-event-payload.ts'

const event = (seq: number, kind: Parameters<typeof createCanonicalRadiusAgentEvent>[0]['kind'], payload: Record<string, unknown>, raw?: unknown) =>
  createCanonicalRadiusAgentEvent({ conversationId: 'c', turnId: 't', runId: 'r', seq, kind, payload, source: 'codex-bridge', createdAt: seq, raw })

test('a live event reaches renderers without the provider message it came from', () => {
  const diff = 'diff --git a/a.json b/a.json\n'.repeat(1_000)
  const live = event(2, 'file.patch.updated', { toolId: 'edit-1', snapshotScope: 'turn', snapshotPaths: ['a.json'], file: { path: 'a.json', kind: 'add', patch: '@@ -0,0 +1 @@\n+1\n', linesAdded: 1, linesRemoved: 0 } },
    { method: 'turn/diff/updated', params: { diff } })
  const sent = eventForRenderers(live)
  assert.equal('raw' in sent, false)
  assert.ok(JSON.stringify(sent).length < 1_000)
  assert.deepEqual(sent.payload, live.payload)
  assert.equal(sent.eventId, live.eventId)
  // The event the journal and the recorders keep is untouched.
  assert.equal((live.raw as { params: { diff: string } }).params.diff, diff)
  const bare = event(3, 'turn.heartbeat', {})
  assert.equal(eventForRenderers(bare), bare)
})

test('the transcript is the same with and without provider messages', () => {
  const events = [
    event(1, 'turn.started', {}, { method: 'turn/started' }),
    event(2, 'tool.started', { toolId: 'cmd-1', toolName: 'CodexCommandExec', args: { command: 'ls' }, tool: { kind: 'terminal', protocol: 'bash', isExploreLike: false } }, { method: 'item/started', params: { item: { id: 'cmd-1' } } }),
    event(3, 'tool.completed', { toolId: 'cmd-1', toolName: 'CodexCommandExec', args: { command: 'ls' }, result: { success: { stdout: 'a\nb\n', exitCode: 0 } }, tool: { kind: 'terminal', protocol: 'bash', isExploreLike: false } }, { method: 'item/completed', params: { item: { id: 'cmd-1', aggregatedOutput: 'a\nb\n' } } }),
    event(4, 'message.delta', { itemId: 'm-1', text: 'Done', role: 'assistant' }, { method: 'item/agentMessage/delta', params: { delta: 'Done' } }),
    event(5, 'message.completed', { itemId: 'm-1', text: 'Done.', role: 'assistant' }, { method: 'item/completed' }),
    event(6, 'turn.completed', { exitCode: 0 }, { method: 'turn/completed' }),
  ]
  const withRaw = new RadiusAgentEventReducer().apply(events, { isStreaming: false })
  const withoutRaw = new RadiusAgentEventReducer().apply(events.map(eventForRenderers), { isStreaming: false })
  const comparable = (value: unknown) => JSON.parse(JSON.stringify(value, (key, entry) => (key === 'raw' ? undefined : entry)))
  assert.deepEqual(comparable(withoutRaw.agentItems), comparable(withRaw.agentItems))
  assert.ok(withRaw.agentItems.length > 0)
})
