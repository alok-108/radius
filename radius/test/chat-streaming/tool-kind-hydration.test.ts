import test from 'node:test'
import assert from 'node:assert/strict'

import { projectCanonicalRadiusEventToAgentEvents, createCanonicalRadiusAgentEvent } from '../../../packages/chat-core/src/agent/canonical-radius-events.ts'
import type { CanonicalRadiusAgentEvent } from '../../../packages/chat-core/src/agent/canonical-radius-events.ts'
import type { AgentToolCallEvent, ToolMetadata } from '../../../packages/chat-core/src/agent/types.ts'

let seq = 0
function toolEvent(args: {
  source: string
  toolName: string
  tool?: ToolMetadata
  args?: Record<string, unknown>
  kind?: 'tool.started' | 'tool.completed'
}): CanonicalRadiusAgentEvent {
  seq += 1
  return createCanonicalRadiusAgentEvent({
    conversationId: 'conv-1',
    turnId: 'turn-1',
    seq,
    runId: 'run-1',
    source: args.source,
    kind: args.kind ?? 'tool.started',
    status: args.kind === 'tool.completed' ? 'completed' : 'running',
    payload: {
      toolId: `tool-${seq}`,
      toolName: args.toolName,
      label: args.toolName,
      ...(args.tool ? { tool: args.tool, kind: args.tool.kind, protocol: args.tool.protocol } : {}),
      ...(args.args ? { args: args.args } : {}),
    },
  })
}

function projectedTool(event: CanonicalRadiusAgentEvent): AgentToolCallEvent {
  const projected = projectCanonicalRadiusEventToAgentEvents(event)
  assert.equal(projected.length, 1)
  const toolCall = projected[0] as AgentToolCallEvent
  assert.equal(toolCall.type, 'tool_call')
  return toolCall
}

test('kind-declared metadata from current normalizers passes through with provider backfill', () => {
  const declared: ToolMetadata = {
    kind: 'subagent',
    protocol: 'native',
    isExploreLike: false,
    background: true,
  }
  const projected = projectedTool(toolEvent({ source: 'cursor', toolName: 'CursorAgent', tool: declared }))
  assert.equal(projected.tool?.kind, 'subagent')
  assert.equal(projected.tool?.background, true)
  assert.equal(projected.tool?.provider, 'cursor')
})

test('journaled-era subagent metadata (terminal kind) upgrades to subagent, flags untouched', () => {
  const journaled: ToolMetadata = { kind: 'terminal', protocol: 'native', isExploreLike: false, background: true }
  const projected = projectedTool(toolEvent({ source: 'claude-code', toolName: 'Agent', tool: journaled }))
  assert.equal(projected.tool?.kind, 'subagent')
  assert.equal(projected.tool?.background, true)
  assert.equal(projected.tool?.isExploreLike, false)
  assert.equal(projected.tool?.provider, 'claude-code')
})

test('journaled compaction rows upgrade for both Pi and Claude names', () => {
  const journaled: ToolMetadata = { kind: 'unknown', protocol: 'native', isExploreLike: false }
  for (const [source, toolName] of [['pi', 'PiCompaction'], ['claude-code', 'Compaction']] as const) {
    const projected = projectedTool(toolEvent({ source, toolName, tool: journaled }))
    assert.equal(projected.tool?.kind, 'compaction', `${toolName} should upgrade`)
    assert.equal(projected.tool?.provider, source)
  }
})

test('pre-metadata-era events (no tool payload) get minted metadata for legacy row names only', () => {
  const subagent = projectedTool(toolEvent({ source: 'claude-code', toolName: 'Task' }))
  assert.deepEqual(subagent.tool, {
    kind: 'subagent',
    protocol: 'native',
    isExploreLike: false,
    provider: 'claude-code',
  })
  // Ordinary tools without metadata stay metadata-free (regex fallbacks own them).
  const read = projectedTool(toolEvent({ source: 'claude-code', toolName: 'Read' }))
  assert.equal(read.tool, undefined)
})

test('pre-metadata-era Explore Task keeps explore-like grouping when minted', () => {
  const projected = projectedTool(toolEvent({
    source: 'claude-code',
    toolName: 'Task',
    args: { subagent_type: 'Explore', prompt: 'look around' },
  }))
  assert.equal(projected.tool?.kind, 'subagent')
  assert.equal(projected.tool?.isExploreLike, true)
})

test('ordinary tool metadata is untouched apart from provider backfill', () => {
  const declared: ToolMetadata = { kind: 'read', protocol: 'native', isExploreLike: true }
  const projected = projectedTool(toolEvent({ source: 'codex-bridge', toolName: 'CodexCommandExec', tool: declared }))
  assert.equal(projected.tool?.kind, 'read')
  assert.equal(projected.tool?.isExploreLike, true)
  assert.equal(projected.tool?.provider, 'codex-bridge')
})
