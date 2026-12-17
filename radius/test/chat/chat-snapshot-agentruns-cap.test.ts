import assert from 'node:assert/strict'
import test from 'node:test'

import type { AgentRunEntry, InterleavedExploreItem, ToolItem } from '@inspector/chat-core'
import { expandInterleavedWorkInArrivalOrder } from '../../../packages/chat-ui/src/shells/interleavedWorkOrder.ts'
import { capAgentRunsForSnapshot } from '../../src/shared/internal-pages/chat-snapshot-agentruns-cap.ts'
import { CHAT_TURN_VIEWPORT_PROJECTION_MAX_STRING_CHARS } from '../../src/shared/chat/contracts.ts'

function stringChars(value: unknown): number {
  if (typeof value === 'string') return value.length
  if (Array.isArray(value)) return value.reduce((total, entry) => total + stringChars(entry), 0)
  if (value && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>)
      .reduce<number>((total, entry) => total + stringChars(entry), 0)
  }
  return 0
}

const CAP = 10
const BIG = 'x'.repeat(100)
const cap = (runs: unknown) => capAgentRunsForSnapshot(runs as AgentRunEntry[], CAP)
const run = (items: unknown[]) => ({ runId: 'r0', key: 'k0', turnIndex: 0, items }) as unknown as AgentRunEntry
const isTruncated = (v: unknown) => typeof v === 'string' && v.length < BIG.length && v.includes('truncated')

const bigTool = () => ({
  kind: 'tool',
  key: 'tc',
  runId: 'r0',
  callId: 'c',
  label: 'Read',
  status: 'completed',
  payload: { args: { content: BIG, path: 'short' }, result: { success: BIG } },
  streamingContent: BIG,
  thinkingHistory: BIG,
  activityHistory: [BIG],
  contentHistory: [{ type: 'text', content: BIG }],
})

test('assistant top-level text is not subject to the tool per-field cap', () => {
  const out = cap([run([{ kind: 'assistant', key: 'a', runId: 'r0', segmentId: 's', text: BIG, isFinal: true }])])
  assert.equal((out[0].items[0] as { text: string }).text, BIG)
})

test('tool-heavy snapshots reserve assistant replies before tool output within the same budget', () => {
  const answer = 'The complete final answer.'.repeat(20)
  const original = [run([
    ...Array.from({ length: 20 }, () => bigTool()),
    { kind: 'assistant', key: 'answer', runId: 'r0', segmentId: 'answer', text: answer, isFinal: true, phase: 'final_answer' },
  ])]
  const before = JSON.stringify(original)
  const usage = { runCount: 0, itemCount: 0, stringChars: 0 }
  const out = capAgentRunsForSnapshot(original, 50_000, {
    maxRuns: 1, maxItems: 100, maxTotalStringChars: 3_000,
  }, usage)
  const final = out[0].items.at(-1)
  assert.equal(final?.kind === 'assistant' && final.text, answer)
  assert.ok(stringChars(out) <= 3_000)
  assert.equal(usage.stringChars, stringChars(out))
  assert.equal(JSON.stringify(original), before)
})

test('newest assistant text wins over earlier prose and marks answers that still cannot fit', () => {
  const original = [run([
    { kind: 'assistant', key: 'old', runId: 'r0', segmentId: 'old', text: 'Old prose.'.repeat(1_000), isFinal: true, phase: 'commentary' },
    { kind: 'assistant', key: 'answer', runId: 'r0', segmentId: 'answer', text: 'Final answer.', isFinal: true },
  ])]
  const out = capAgentRunsForSnapshot(original, 50_000, {
    maxRuns: 1, maxItems: 10, maxTotalStringChars: 500,
  })
  const [old, answer] = out[0].items
  assert.equal(answer.kind === 'assistant' && answer.text, 'Final answer.')
  assert.equal(old.kind === 'assistant' && old.textTruncated, true)
  assert.ok(stringChars(out) <= 500)
  const oversized = capAgentRunsForSnapshot([run([original[0].items[0]])], 50_000, {
    maxRuns: 1, maxItems: 10, maxTotalStringChars: 500,
  })
  const item = oversized[0].items[0]
  assert.equal(item.kind === 'assistant' && item.textTruncated, true)
  assert.ok(stringChars(oversized) <= 500)
})

test('thinking text is preserved; nested tool children are capped', () => {
  const out = cap([
    run([{ kind: 'thinking', key: 't', runId: 'r0', text: BIG, isComplete: true, children: [bigTool()] }]),
  ])
  const item = out[0].items[0] as { text: string; children: any[] }
  assert.equal(item.text, BIG, 'thinking prose stays untouched while the aggregate budget remains')
  assert.ok(isTruncated(item.children[0].payload.result.success), 'child tool result capped')
})

test('all heavy tool fields are capped', () => {
  const t = cap([run([bigTool()])])[0].items[0] as any
  assert.ok(isTruncated(t.payload.result.success), 'result')
  assert.ok(isTruncated(t.payload.args.content), 'args.content')
  assert.equal(t.payload.args.path, 'short', 'short arg untouched')
  assert.ok(isTruncated(t.streamingContent), 'streamingContent')
  assert.ok(isTruncated(t.thinkingHistory), 'thinkingHistory')
  assert.ok(isTruncated(t.activityHistory[0]), 'activityHistory')
  assert.ok(isTruncated(t.contentHistory[0].content), 'contentHistory')
  assert.ok(t.payload.result.success.startsWith('x'.repeat(CAP)), 'keeps a CAP-length prefix')
})

test('nested tools inside explore are capped', () => {
  const out = cap([run([{ kind: 'explore', key: 'e', runId: 'r0', optimisticActive: false, items: [bigTool()] }])])
  assert.ok(isTruncated((out[0].items[0] as any).items[0].payload.result.success))
})

test('interleaved-explore: thinking-segment text preserved, tool capped', () => {
  const out = cap([
    run([
      {
        kind: 'interleaved-explore',
        key: 'i',
        runId: 'r0',
        isActive: false,
        items: [{ kind: 'thinking-segment', key: 'ts', text: BIG }, bigTool()],
      },
    ]),
  ])
  const items = (out[0].items[0] as any).items
  assert.equal(items[0].text, BIG, 'thinking-segment prose untouched')
  assert.ok(isTruncated(items[1].payload.result.success), 'tool capped')
})

test('does not mutate the caller’s objects (live store keeps full content)', () => {
  const original = bigTool()
  cap([run([original])])
  assert.equal((original.payload.result as { success: string }).success, BIG)
  assert.equal(original.streamingContent, BIG)
  assert.equal(original.contentHistory[0].content, BIG)
})

test('content under the cap is passed through unchanged', () => {
  const small = { kind: 'tool', key: 'tc', runId: 'r0', callId: 'c', label: 'Read', status: 'completed', payload: { result: { success: 'tiny' } } }
  const out = cap([run([small])])
  assert.equal((out[0].items[0] as any).payload.result.success, 'tiny')
})

test('empty runs pass through', () => {
  assert.deepEqual(cap([]), [])
})

test('a budget-exhausted historical turn keeps interleaved tools renderable after JSON reload', () => {
  const limit = CHAT_TURN_VIEWPORT_PROJECTION_MAX_STRING_CHARS
  const tool: ToolItem = {
    ...bigTool(),
    kind: 'tool',
    status: 'completed',
    toolName: 'Bash',
    tool: { kind: 'terminal', protocol: 'bash', isExploreLike: false },
    contentHistory: [{ type: 'text', content: BIG }],
  }
  const group: InterleavedExploreItem = {
    kind: 'interleaved-explore', key: 'work', runId: 'r0', isActive: false,
    items: [
      { kind: 'thinking-segment', key: 'reasoning', text: 'x'.repeat(limit) },
      tool,
    ],
  }
  const original = [run([group]), { ...run([bigTool()]), runId: 'later-run', key: 'later-key' }]
  const usage = { runCount: 0, itemCount: 0, stringChars: 0 }
  const capped = capAgentRunsForSnapshot(original, 50_000, {
    maxRuns: 32, maxItems: 2_000, maxTotalStringChars: limit,
  }, usage)
  const restored: AgentRunEntry[] = JSON.parse(JSON.stringify(capped))
  const restoredGroup = restored[0].items[0] as InterleavedExploreItem

  // This was the actual reload crash in RADIUS-5V: kind became "", so the
  // transcript treated a tool without a text field as a thinking segment.
  assert.doesNotThrow(() => expandInterleavedWorkInArrivalOrder(restoredGroup))
  assert.equal(restoredGroup.items[1].kind, 'tool')
  assert.equal(restoredGroup.items[1].key, tool.key)
  assert.equal((restoredGroup.items[1] as typeof tool).callId, tool.callId)
  assert.equal((restoredGroup.items[1] as typeof tool).status, tool.status)
  assert.deepEqual((restoredGroup.items[1] as typeof tool).tool, tool.tool)
  assert.equal(restored[1].runId, 'later-run')
  assert.equal(restored[1].key, 'later-key')
  assert.equal(restored[1].items[0].kind, 'tool')
  assert.ok(stringChars(restored) <= limit)
  assert.equal(usage.stringChars, stringChars(restored))
  assert.equal(usage.itemCount, 4)
  assert.equal(group.items[0].kind === 'thinking-segment' && group.items[0].text.length, limit)
  assert.equal(tool.kind, 'tool', 'the live source is not mutated')
})

test('nested work and content-history types survive exhausted content budgets', () => {
  const original = [run([{
    kind: 'thinking', key: 'thinking', runId: 'r0', text: BIG.repeat(10), isComplete: true,
    children: [{ kind: 'explore', key: 'explore', runId: 'r0', optimisticActive: false, items: [bigTool()] }],
  }])]
  const before = JSON.stringify(original)
  const usage = { runCount: 0, itemCount: 0, stringChars: 0 }
  const out = capAgentRunsForSnapshot(original, 50_000, {
    maxRuns: 1, maxItems: 10, maxTotalStringChars: 100,
  }, usage)
  const thinking = out[0].items[0]
  assert.equal(thinking.kind, 'thinking')
  if (thinking.kind !== 'thinking') return
  const explore = thinking.children?.[0]
  assert.equal(explore?.kind, 'explore')
  if (explore?.kind !== 'explore') return
  const tool = explore.items[0]
  assert.equal(tool.kind, 'tool')
  assert.equal(tool.status, 'completed')
  assert.equal(tool.contentHistory?.[0].type, 'text')
  assert.equal(usage.itemCount, 3)
  assert.equal(usage.stringChars, stringChars(out))
  assert.ok(usage.stringChars <= 100)
  assert.equal(JSON.stringify(original), before)
})

test('metadata that cannot fit is omitted as whole items, preferring recent items', () => {
  const newer = { kind: 'assistant', key: 'new', runId: 'r0', segmentId: 's1', text: '', isFinal: true }
  const older = { ...newer, key: 'old', segmentId: 's0' }
  const original = [run([older, newer])]
  const limit = stringChars([run([newer])])
  const usage = { runCount: 0, itemCount: 0, stringChars: 0 }
  assert.deepEqual(capAgentRunsForSnapshot(original, 50_000, {
    maxRuns: 1, maxItems: 10, maxTotalStringChars: limit,
  }, usage), [run([newer])])
  assert.deepEqual(usage, { runCount: 1, itemCount: 1, stringChars: limit })

  for (const maxTotalStringChars of [0, 1, limit - 1]) {
    assert.deepEqual(capAgentRunsForSnapshot([run([newer])], 50_000, {
      maxRuns: 1, maxItems: 10, maxTotalStringChars,
    }, usage), [])
    assert.deepEqual(usage, { runCount: 0, itemCount: 0, stringChars: 0 })
  }
})

test('aggregate run, item, and character budgets prioritize the newest fallback data', () => {
  const runs = Array.from({ length: 4 }, (_, runIndex) => run([
    { kind: 'assistant', key: `a-${runIndex}-0`, runId: `r-${runIndex}`, segmentId: 's0', text: `old-${runIndex}-${'x'.repeat(30)}`, isFinal: true },
    { kind: 'assistant', key: `a-${runIndex}-1`, runId: `r-${runIndex}`, segmentId: 's1', text: `new-${runIndex}-${'y'.repeat(30)}`, isFinal: true },
  ]))
  runs.forEach((entry, index) => {
    entry.runId = `r-${index}`
    entry.key = `k-${index}`
  })

  const out = capAgentRunsForSnapshot(runs, 50_000, {
    maxRuns: 2,
    maxItems: 3,
    maxTotalStringChars: 80,
  })
  assert.deepEqual(out.map((entry) => entry.runId), ['r-2', 'r-3'])
  assert.equal(out.reduce((total, entry) => total + entry.items.length, 0), 3)
  assert.ok(stringChars(out) <= 80)
})

test('aggregate item budget includes nested explore entries', () => {
  const nestedTools = Array.from({ length: 8 }, (_, index) => ({
    ...bigTool(),
    key: `tool-${index}`,
    callId: `call-${index}`,
  }))
  const out = capAgentRunsForSnapshot([
    run([{ kind: 'explore', key: 'explore', runId: 'r0', optimisticActive: false, items: nestedTools }]),
  ], 50_000, {
    maxRuns: 1,
    maxItems: 3,
    maxTotalStringChars: 1_000_000,
  })
  const explore = out[0].items[0] as { items: unknown[] }
  assert.equal(explore.items.length, 2, 'one explore row plus two nested tools consume the three-item budget')
  assert.deepEqual(explore.items.map((item: any) => item.key), ['tool-6', 'tool-7'])
})
