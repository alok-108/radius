import assert from 'node:assert/strict'
import test from 'node:test'

import type { AgentEventItem, CanonicalRadiusAgentEvent } from '@inspector/chat-core'
import { createCanonicalRadiusAgentEvent } from '../../../packages/chat-core/src/agent/canonical-radius-events.ts'
import { projectChatTurnForViewport } from '../../src/main/lib/chat/chat-turn-viewport-projection.ts'

function event(
  seq: number,
  kind: CanonicalRadiusAgentEvent['kind'],
  payload: Record<string, unknown> = {},
): CanonicalRadiusAgentEvent {
  return createCanonicalRadiusAgentEvent({
    conversationId: 'conversation-1',
    turnId: 'turn-7',
    seq,
    kind,
    source: 'pi',
    runId: 'run-7',
    payload,
    createdAt: seq,
  })
}

function flattenItems(items: readonly AgentEventItem[]): AgentEventItem[] {
  return items.flatMap((item) => {
    if (item.kind === 'thinking') return [item, ...flattenItems(item.children ?? [])]
    if (item.kind === 'explore' || item.kind === 'interleaved-explore') {
      return [item, ...flattenItems(item.items)]
    }
    return [item]
  })
}

test('viewport projection preserves work, tool, steering, and assistant primitives', () => {
  const projection = projectChatTurnForViewport(7, [
    event(1, 'turn.started'),
    event(2, 'reasoning.started'),
    event(3, 'reasoning.delta', { text: 'Inspecting the renderer.' }),
    event(4, 'tool.started', {
      toolId: 'tool-1',
      toolName: 'bash',
      label: 'Running renderer tests',
      args: { command: 'pnpm test' },
    }),
    event(5, 'tool.completed', {
      toolId: 'tool-1',
      toolName: 'bash',
      label: 'Ran renderer tests',
      result: { output: 'passed' },
    }),
    event(6, 'system.notice', {
      level: 'info',
      message: 'Steered conversation',
      display: 'status',
      presentation: 'steering',
    }),
    event(7, 'message.completed', {
      itemId: 'assistant-1',
      text: 'The renderer tests passed.',
    }),
    event(8, 'turn.completed', { exitCode: 0 }),
  ])

  assert.equal(projection.agentRuns.length, 1)
  assert.equal(projection.agentRuns[0]?.turnIndex, 7)
  const items = flattenItems(projection.agentRuns[0]?.items ?? [])
  assert.ok(items.some((item) => item.kind === 'interleaved-explore'))
  assert.ok(items.some((item) => item.kind === 'tool' && item.status === 'completed'))
  assert.ok(items.some((item) => (
    item.kind === 'system'
    && item.message === 'Steered conversation'
    && item.presentation === 'steering'
  )))
  assert.ok(items.some((item) => (
    item.kind === 'assistant'
    && item.text === 'The renderer tests passed.'
    && item.isFinal
  )))
  assert.equal(projection.renderManifest.workBlocks.length, 1)
  assert.equal(projection.renderManifest.workBlocks[0]?.pinnedStatusBlocks.length, 1)
  assert.equal(projection.renderManifest.finalAssistantBlocks.length, 1)
})
