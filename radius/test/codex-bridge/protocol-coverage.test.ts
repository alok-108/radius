import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import type { CodexJsonRpcMessage } from '../../src/main/lib/codex/app-server-client.ts'
import {
  CodexCanonicalEventNormalizer,
  IGNORED_CODEX_NOTIFICATION_METHODS,
} from '../../src/main/lib/codex/codex-canonical-events.ts'

// Diffs the committed app-server protocol snapshot (see
// scripts/snapshot-codex-protocol.mjs) against what Radius's codex normalizer
// actually does with each message, so a codex bump that changes the wire
// contract fails here with named methods instead of surfacing as silent
// chat-surface bugs.

const snapshotPath = join(
  import.meta.dirname,
  'protocol-snapshot/codex_app_server_protocol.v2.schemas.json',
)

// Methods from older app-server protocols that Radius still references for
// back-compat but that no longer exist in the pinned schema. A method listed
// here must NOT be in the snapshot; drop the entry once the reference goes.
const LEGACY_NOTIFICATION_METHODS = new Set([
  'approval/granted',
  'approval/requested',
  'item/delta',
  'item/reasoning/completed',
  'item/reasoning/contentPartAdded',
  'item/reasoning/contentPartDone',
  'item/reasoning/summaryPartDone',
  'thread/created',
  'thread/updated',
  'turn/failed',
  'turn/progress',
])

type SchemaUnion = {
  oneOf: Array<{ properties: { method: { enum: string[] } } }>
}

function unionMethods(union: SchemaUnion): Set<string> {
  return new Set(union.oneOf.map((variant) => variant.properties.method.enum[0]))
}

const schema = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
  definitions: {
    ServerNotification: SchemaUnion
    ClientRequest: SchemaUnion
    ThreadItem: { oneOf: Array<{ properties: { type: { enum: string[] } } }> }
    MessagePhase: { oneOf: Array<{ enum: string[] }> }
  }
}
const serverNotificationMethods = unionMethods(schema.definitions.ServerNotification)
const clientRequestMethods = unionMethods(schema.definitions.ClientRequest)
const threadItemTypes = schema.definitions.ThreadItem.oneOf.map((variant) => variant.properties.type.enum[0])

type Notification = { method: string; params: Record<string, unknown> }

const notification = (method: string, params: Record<string, unknown> = {}): Notification => ({ method, params })

/** What the last message of a sequence becomes, on a normalizer that saw the earlier ones. */
function normalizedKinds(messages: Notification[]): string[] {
  const normalizer = new CodexCanonicalEventNormalizer('run-1')
  let events: ReturnType<CodexCanonicalEventNormalizer['normalize']> = []
  for (const message of messages) events = normalizer.normalize(message as CodexJsonRpcMessage)
  return events.map((event) => event.kind)
}

const unifiedDiff = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n'

// One message per notification method the normalizer turns into transcript
// events, preceded by the messages it needs to have seen. A method in the
// protocol is either here, and proven to produce events, or in the
// normalizer's IGNORED_CODEX_NOTIFICATION_METHODS.
const RENDERED_NOTIFICATIONS: Record<string, Notification[]> = {
  'error': [notification('error', { error: { message: 'Stream failed' } })],
  'thread/tokenUsage/updated': [notification('thread/tokenUsage/updated', {
    threadId: 'thread-1', tokenUsage: { last: { totalTokens: 10 }, total: {}, modelContextWindow: 100 },
  })],
  'turn/started': [notification('turn/started', { turn: { id: 'turn-1', error: { message: 'Could not start' } } })],
  'turn/completed': [
    notification('item/started', { item: { type: 'contextCompaction', id: 'compaction-1' } }),
    notification('turn/completed', { turn: { id: 'turn-1', status: 'completed' } }),
  ],
  'turn/diff/updated': [notification('turn/diff/updated', { turnId: 'turn-1', diff: unifiedDiff })],
  'turn/plan/updated': [notification('turn/plan/updated', { plan: [{ step: 'Write the test', status: 'inProgress' }] })],
  'item/started': [notification('item/started', { item: { type: 'commandExecution', id: 'command-1', command: 'ls' } })],
  'item/completed': [notification('item/completed', { item: { type: 'agentMessage', id: 'message-1', text: 'Done' } })],
  'item/agentMessage/delta': [notification('item/agentMessage/delta', { itemId: 'message-1', delta: 'Do' })],
  'item/plan/delta': [notification('item/plan/delta', { itemId: 'plan-1', delta: '# Plan' })],
  'item/commandExecution/outputDelta': [notification('item/commandExecution/outputDelta', { itemId: 'command-1', delta: 'README.md' })],
  'item/fileChange/outputDelta': [notification('item/fileChange/outputDelta', { itemId: 'file-1', delta: 'Patching' })],
  'item/mcpToolCall/progress': [notification('item/mcpToolCall/progress', { itemId: 'mcp-1', message: 'Searching' })],
  'item/reasoning/summaryTextDelta': [notification('item/reasoning/summaryTextDelta', { delta: 'Thinking' })],
  'item/reasoning/summaryPartAdded': [notification('item/reasoning/summaryPartAdded', { summaryIndex: 0 })],
  'item/reasoning/textDelta': [notification('item/reasoning/textDelta', { delta: 'Thinking' })],
  'thread/compacted': [notification('thread/compacted')],
}

// One item per thread item variant the normalizer renders, in the envelope
// (item/started or item/completed) where that variant first produces events.
const RENDERED_THREAD_ITEMS: Record<string, { method: 'item/started' | 'item/completed'; item: Record<string, unknown> }> = {
  agentMessage: { method: 'item/completed', item: { text: 'Done' } },
  plan: { method: 'item/completed', item: { text: '# Plan' } },
  reasoning: { method: 'item/started', item: {} },
  commandExecution: { method: 'item/started', item: { command: 'ls' } },
  fileChange: { method: 'item/completed', item: { status: 'completed', changes: [{ path: 'a.ts', kind: 'modify', diff: unifiedDiff }] } },
  mcpToolCall: { method: 'item/started', item: { server: 'docs', tool: 'search', arguments: {} } },
  dynamicToolCall: { method: 'item/started', item: { tool: 'browser_run', arguments: {} } },
  collabAgentToolCall: { method: 'item/started', item: { tool: 'spawnAgent', prompt: 'Check the output' } },
  subAgentActivity: { method: 'item/completed', item: { agentThreadId: 'child-1', kind: 'started' } },
  webSearch: { method: 'item/started', item: { query: 'radius' } },
  contextCompaction: { method: 'item/started', item: {} },
}

// Known unrendered item variants, not a claim of complete item support. Unlike
// notification-name coverage, this inventory catches new variants inside the
// existing item/started and item/completed envelopes. Native subagent and
// compaction items are handled; the remaining gaps are recorded explicitly.
const UNRENDERED_THREAD_ITEM_TYPES = new Set([
  'userMessage', // Deliberately omitted: Radius owns user-message presentation.
  'hookPrompt',
  'functionCallOutput',
  'imageView',
  'sleep',
  'imageGeneration', // Disabled at app-server launch.
  'enteredReviewMode',
  'exitedReviewMode',
])

test('protocol snapshot includes the experimental API enabled by the client', () => {
  const meta = JSON.parse(readFileSync(join(import.meta.dirname, 'protocol-snapshot/meta.json'), 'utf8'))
  assert.equal(meta.experimentalApi, true)
  assert.ok(clientRequestMethods.has('thread/sample'))
})

test('every thread item variant is normalized or recorded as an unrendered surface', () => {
  const unaccounted = threadItemTypes
    .filter((type) => !(type in RENDERED_THREAD_ITEMS) && !UNRENDERED_THREAD_ITEM_TYPES.has(type)).sort()
  assert.deepEqual(unaccounted, [],
    'Review new item variants: render them and add a sample, or record them as known gaps.')
  const stale = [...Object.keys(RENDERED_THREAD_ITEMS), ...UNRENDERED_THREAD_ITEM_TYPES]
    .filter((type) => !threadItemTypes.includes(type)).sort()
  assert.deepEqual(stale, [], 'These item variants are no longer in the pinned protocol snapshot.')

  for (const [type, { method, item }] of Object.entries(RENDERED_THREAD_ITEMS)) {
    assert.notDeepEqual(normalizedKinds([notification(method, { item: { type, id: `${type}-1`, ...item } })]), [], type)
  }
  for (const type of UNRENDERED_THREAD_ITEM_TYPES) {
    for (const method of ['item/started', 'item/completed']) {
      assert.deepEqual(
        normalizedKinds([notification(method, { item: { type, id: `${type}-1`, text: 'Hello', status: 'completed' } })]),
        [],
        `${type} now produces transcript events; move it out of the known gaps inventory.`,
      )
    }
  }
})

test('every assistant message phase survives normalization', () => {
  const phases = schema.definitions.MessagePhase.oneOf.flatMap((variant) => variant.enum).sort()
  assert.ok(phases.length > 0)
  for (const phase of phases) {
    const [completed] = new CodexCanonicalEventNormalizer('run-1').normalize(notification('item/completed', {
      item: { type: 'agentMessage', id: 'message-1', text: 'Done', phase },
    }) as CodexJsonRpcMessage)
    assert.equal(completed?.kind, 'message.completed')
    assert.equal((completed?.payload as { phase?: string }).phase, phase)
  }
})

test('every app-server notification method is rendered or explicitly ignored', () => {
  // No item/* family exemption: a new item notification must be explicitly
  // rendered or explicitly ignored — the generic item branch silently drops
  // item shapes normalizeItemEvent does not understand, which is exactly the
  // failure mode this gate exists to catch.
  const uncovered = [...serverNotificationMethods].filter((method) => (
    !(method in RENDERED_NOTIFICATIONS) &&
    !IGNORED_CODEX_NOTIFICATION_METHODS.has(method)
  )).sort()

  assert.deepEqual(
    uncovered,
    [],
    'New app-server notification methods appeared in the protocol snapshot. '
    + 'Handle them in codex-canonical-events.ts and add a sample here, or add them to '
    + 'IGNORED_CODEX_NOTIFICATION_METHODS as a deliberate decision.',
  )

  for (const [method, messages] of Object.entries(RENDERED_NOTIFICATIONS)) {
    assert.equal(messages.at(-1)?.method, method)
    assert.notDeepEqual(normalizedKinds(messages), [], `${method} produced no transcript events`)
  }
})

test('normalizer does not reference notification methods the protocol dropped', () => {
  const referenced = [...Object.keys(RENDERED_NOTIFICATIONS), ...IGNORED_CODEX_NOTIFICATION_METHODS]
  const stale = referenced.filter((method) => (
    method.includes('/') &&
    !serverNotificationMethods.has(method) &&
    !LEGACY_NOTIFICATION_METHODS.has(method)
  )).sort()

  assert.deepEqual(
    stale,
    [],
    'These methods are referenced by the normalizer but absent from the pinned '
    + 'protocol snapshot. Remove them or record them in LEGACY_NOTIFICATION_METHODS.',
  )

  const resurrected = [...LEGACY_NOTIFICATION_METHODS]
    .filter((method) => serverNotificationMethods.has(method))
    .sort()
  assert.deepEqual(
    resurrected,
    [],
    'These methods are marked legacy but exist in the pinned protocol snapshot.',
  )
})
