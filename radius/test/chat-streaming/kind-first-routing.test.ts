import test from 'node:test'
import assert from 'node:assert/strict'

import { IncrementalAgentProcessor } from '../../../packages/chat-core/src/IncrementalAgentProcessor.ts'
import type { AgentEvent } from '../../../packages/chat-core/src/agent/types.ts'
import type { ToolItem } from '../../../packages/chat-core/src/agent/output-types.ts'

/**
 * Kind-declared rows from a hypothetical extension harness: names the host
 * has never seen, semantics carried entirely by ToolMetadata. This is the
 * extensibility contract under test — no host code knows these tool names.
 */
function startedTool(args: {
  callId: string
  toolName: string
  kind?: string
  isExploreLike?: boolean
}): AgentEvent {
  return {
    type: 'tool_call',
    subtype: 'started',
    callId: args.callId,
    toolName: args.toolName,
    toolLabel: `Running ${args.toolName}`,
    __adapter: 'codex',
    ...(args.kind
      ? {
          tool: {
            kind: args.kind,
            protocol: 'native',
            isExploreLike: args.isExploreLike ?? false,
          },
        }
      : {}),
  } as AgentEvent
}

function topLevelToolItems(processor: InstanceType<typeof IncrementalAgentProcessor>, events: AgentEvent[]) {
  const { items } = processor.processEvents(events, { isStreaming: true, adapterId: 'codex' })
  return items
}

test('kind-declared subagent from an unknown harness renders standalone, not batched', () => {
  const processor = new IncrementalAgentProcessor()
  const events: AgentEvent[] = [
    startedTool({ callId: 'read-1', toolName: 'acme_read', kind: 'read', isExploreLike: true }),
    startedTool({ callId: 'sub-1', toolName: 'AcmeAgent', kind: 'subagent' }),
  ]
  const items = topLevelToolItems(processor, events)
  const standaloneTool = items.find((i) => i.kind === 'tool' && (i as ToolItem).callId === 'sub-1')
  assert.ok(standaloneTool, 'subagent row must be a standalone top-level tool item')
  const readStandalone = items.find((i) => i.kind === 'tool' && (i as ToolItem).callId === 'read-1')
  assert.equal(readStandalone, undefined, 'explore-like read should be absorbed into the interleaved batch')
})

test('kind-declared compaction from an unknown harness renders standalone', () => {
  const processor = new IncrementalAgentProcessor()
  const events: AgentEvent[] = [
    startedTool({ callId: 'read-1', toolName: 'acme_read', kind: 'read', isExploreLike: true }),
    startedTool({ callId: 'comp-1', toolName: 'AcmeCompact', kind: 'compaction' }),
  ]
  const items = topLevelToolItems(processor, events)
  assert.ok(
    items.find((i) => i.kind === 'tool' && (i as ToolItem).callId === 'comp-1'),
    'compaction row must be a standalone top-level tool item',
  )
})

test('kind-declared plan rows are not absorbed as edit tools', () => {
  const processor = new IncrementalAgentProcessor()
  const events: AgentEvent[] = [
    startedTool({ callId: 'plan-1', toolName: 'acme_write_plan', kind: 'plan' }),
  ]
  const { items } = processor.processEvents(events, { isStreaming: true, adapterId: 'codex' })
  const planItem = items.find((i) => i.kind === 'tool' && (i as ToolItem).callId === 'plan-1')
  // Plan rows join the transcript as plain tool items (the renderer gives
  // them the plan views); the edit-name regex ('write' in acme_write_plan)
  // must not have classified them as edits inside a batch.
  assert.ok(planItem, 'plan row should render as its own tool item')
})

test('streaming activity accumulates for kind-declared subagents', () => {
  const processor = new IncrementalAgentProcessor()
  const events: AgentEvent[] = [
    startedTool({ callId: 'sub-1', toolName: 'AcmeAgent', kind: 'subagent' }),
    {
      type: 'tool_call',
      subtype: 'streaming',
      callId: 'sub-1',
      toolName: 'AcmeAgent',
      toolLabel: 'Running AcmeAgent',
      streamingOutput: 'Reading src/main.ts',
      __adapter: 'codex',
      tool: { kind: 'subagent', protocol: 'native', isExploreLike: false },
    } as AgentEvent,
  ]
  const { items } = processor.processEvents(events, { isStreaming: true, adapterId: 'codex' })
  const sub = items.find((i) => i.kind === 'tool' && (i as ToolItem).callId === 'sub-1') as ToolItem | undefined
  assert.ok(sub)
  assert.equal(sub.streamingContent, 'Reading src/main.ts')
  assert.equal(sub.contentHistory?.[0]?.content, 'Reading src/main.ts')
})

test('legacy-named subagent without metadata still renders standalone (fallback path)', () => {
  const processor = new IncrementalAgentProcessor()
  const events: AgentEvent[] = [
    startedTool({ callId: 'read-1', toolName: 'acme_read', kind: 'read', isExploreLike: true }),
    startedTool({ callId: 'agent-1', toolName: 'Agent' }),
  ]
  const items = topLevelToolItems(processor, events)
  assert.ok(
    items.find((i) => i.kind === 'tool' && (i as ToolItem).callId === 'agent-1'),
    'legacy Agent name must keep standalone rendering via the quarantined fallback',
  )
})

test('task-tracking tools (kind todos, non-todo names) stay absorbed in batches', () => {
  // Claude's TaskCreate/TaskUpdate declare kind `todos` but never rendered
  // standalone — widening the plan gate to the kind made them escape as bare
  // "Todo / 0 todos" cards in old chats (found on real journals).
  const processor = new IncrementalAgentProcessor()
  const events: AgentEvent[] = [
    startedTool({ callId: 'read-1', toolName: 'acme_read', kind: 'read', isExploreLike: true }),
    startedTool({ callId: 'task-create-1', toolName: 'TaskCreate', kind: 'todos' }),
  ]
  const { items } = processor.processEvents(events, { isStreaming: true, adapterId: 'claude-code' })
  const standalone = items.find((i) => i.kind === 'tool' && (i as ToolItem).callId === 'task-create-1')
  assert.equal(standalone, undefined, 'TaskCreate must be absorbed into the interleaved batch, not standalone')
  // Name-based plan tools keep rendering standalone.
  const events2: AgentEvent[] = [
    startedTool({ callId: 'todo-1', toolName: 'TodoWrite', kind: 'todos' }),
  ]
  const p2 = new IncrementalAgentProcessor()
  const r2 = p2.processEvents(events2, { isStreaming: true, adapterId: 'claude-code' })
  assert.ok(
    r2.items.find((i) => i.kind === 'tool' && (i as ToolItem).callId === 'todo-1'),
    'TodoWrite (todo name) still renders standalone',
  )
})
