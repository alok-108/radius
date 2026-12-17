import test from 'node:test'
import assert from 'node:assert/strict'

import { RadiusAgentEventReducer } from '../../../packages/chat-core/src/agent/radius-event-reducer.ts'
import { createCanonicalRadiusAgentEvent } from '../../../packages/chat-core/src/agent/canonical-radius-events.ts'
import type { CanonicalRadiusAgentEvent } from '../../../packages/chat-core/src/agent/canonical-radius-events.ts'
import type { ToolItem } from '../../../packages/chat-core/src/agent/output-types.ts'

function makeEvents(args: {
  source: string
  transcript?: { interleavedTools: string }
}): CanonicalRadiusAgentEvent[] {
  let seq = 0
  const event = (kind: string, payload: Record<string, unknown>): CanonicalRadiusAgentEvent =>
    createCanonicalRadiusAgentEvent({
      conversationId: 'conv-1',
      turnId: 'turn-1',
      seq: (seq += 1),
      runId: 'run-1',
      source: args.source,
      kind: kind as CanonicalRadiusAgentEvent['kind'],
      payload,
    })
  return [
    event('turn.started', {
      requestId: 'req-1',
      provider: args.source,
      ...(args.transcript ? { transcript: args.transcript } : {}),
    }),
    // An explore-like read followed by a plain generic tool: under 'all' the
    // generic tool is absorbed into the batch; under 'explore-and-edits' or
    // 'off' it renders standalone.
    event('tool.started', {
      toolId: 'read-1',
      toolName: 'acme_read',
      label: 'Reading data',
      tool: { kind: 'read', protocol: 'native', isExploreLike: true },
    }),
    event('tool.started', {
      toolId: 'gen-1',
      toolName: 'acme_generic',
      label: 'Doing something',
      tool: { kind: 'unknown', protocol: 'native', isExploreLike: false },
    }),
  ]
}

function standaloneToolIds(events: CanonicalRadiusAgentEvent[]): string[] {
  const reducer = new RadiusAgentEventReducer()
  const state = reducer.apply(events, { isStreaming: true })
  return state.agentItems
    .filter((item) => item.kind === 'tool')
    .map((item) => (item as ToolItem).callId)
}

test('declared "all" groups every tool, even from an unknown harness source', () => {
  const ids = standaloneToolIds(makeEvents({
    source: 'acme-harness',
    transcript: { interleavedTools: 'all' },
  }))
  assert.deepEqual(ids, [], 'both tools should be absorbed into the interleaved batch')
})

test('declared "explore-and-edits" keeps non-explore tools standalone', () => {
  const ids = standaloneToolIds(makeEvents({
    source: 'acme-harness',
    transcript: { interleavedTools: 'explore-and-edits' },
  }))
  assert.deepEqual(ids, ['gen-1'], 'only the generic tool should render standalone')
})

test('missing declaration falls back to the legacy source map (cursor → explore-and-edits)', () => {
  const ids = standaloneToolIds(makeEvents({ source: 'cursor' }))
  assert.deepEqual(ids, ['gen-1'])
})

test('missing declaration falls back to the legacy source map (codex → all)', () => {
  const ids = standaloneToolIds(makeEvents({ source: 'codex' }))
  assert.deepEqual(ids, [])
})

test('unknown source without a declaration gets no interleaved grouping', () => {
  const ids = standaloneToolIds(makeEvents({ source: 'acme-harness' }))
  assert.deepEqual(ids, ['read-1', 'gen-1'], 'both tools render standalone with grouping off')
})

test('mixed-provider conversation groups each turn under its own mode', () => {
  // Turn 1: cursor (explore-and-edits via legacy source map) — generic tool
  // stays standalone. Turn 2: claude-code (absorb-all via legacy map) — its
  // plain commands must group even though cursor spoke first (the
  // processor-global adapter must not leak across turns).
  let seq = 0
  const event = (turn: string, source: string, kind: string, payload: Record<string, unknown>): CanonicalRadiusAgentEvent =>
    createCanonicalRadiusAgentEvent({
      conversationId: 'conv-mixed',
      turnId: turn,
      seq: (seq += 1),
      runId: `${turn}-run`,
      source,
      kind: kind as CanonicalRadiusAgentEvent['kind'],
      payload,
    })
  const events = [
    event('turn-1', 'cursor', 'turn.started', { requestId: 'r1', provider: 'cursor' }),
    event('turn-1', 'cursor', 'tool.started', {
      toolId: 'cur-gen',
      toolName: 'acme_generic',
      label: 'Doing something',
      tool: { kind: 'unknown', protocol: 'native', isExploreLike: false },
    }),
    event('turn-1', 'cursor', 'turn.completed', {}),
    event('turn-2', 'claude-code', 'turn.started', { requestId: 'r2', provider: 'claude-code' }),
    event('turn-2', 'claude-code', 'tool.started', {
      toolId: 'cl-bash-1',
      toolName: 'Bash',
      label: 'Running command',
      args: { command: 'sleep 5' },
      tool: { kind: 'terminal', protocol: 'bash', isExploreLike: false, command: 'sleep 5' },
    }),
    event('turn-2', 'claude-code', 'tool.started', {
      toolId: 'cl-bash-2',
      toolName: 'Bash',
      label: 'Running command',
      args: { command: 'sleep 5' },
      tool: { kind: 'terminal', protocol: 'bash', isExploreLike: false, command: 'sleep 5' },
    }),
  ]
  const reducer = new RadiusAgentEventReducer()
  const state = reducer.apply(events, { isStreaming: true })
  const standalone = state.agentItems
    .filter((item) => item.kind === 'tool')
    .map((item) => (item as ToolItem).callId)
  assert.deepEqual(standalone, ['cur-gen'], 'cursor generic tool stays standalone; claude commands must group')
  const grouped = state.agentItems.filter((item) => item.kind === 'interleaved-explore')
  assert.ok(
    grouped.some((g) => (g as { items: ToolItem[] }).items.some((t) => t.callId === 'cl-bash-1')),
    'claude commands should live inside an interleaved group',
  )
})
