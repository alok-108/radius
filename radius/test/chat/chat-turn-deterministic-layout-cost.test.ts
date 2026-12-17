import test from 'node:test'
import assert from 'node:assert/strict'

import type { AgentRunEntry } from '@inspector/chat-core'
import {
  getCachedChatTurnLayoutPlan,
  layoutChatMarkdownHeight,
  type ChatTextMeasurer,
} from '../../../packages/chat-ui/src/shells/chatTurnDeterministicLayout.ts'

// The deterministic layout compiler runs inside the transcript's render path:
// once per turn group whenever the virtual-row model is rebuilt, which happens
// on every streaming commit. These contracts pin the cost model that keeps it
// off the frame budget: cache hits must not depend on object identity, and the
// text segmenter must not be constructed per line.

function countingMeasurer(): ChatTextMeasurer & { calls: number } {
  const cache = new Map<string, number>()
  const measurer = {
    calls: 0,
    measure(text: string, font: string): number {
      measurer.calls += 1
      const key = `${font}\n${text}`
      const hit = cache.get(key)
      if (hit !== undefined) return hit
      const width = text.length * 7.2
      cache.set(key, width)
      return width
    },
  }
  return measurer
}

const WORDS = 'the quick brown fox jumps over a lazy dog while the renderer virtualizes chat transcripts and measures prefix sums'.split(' ')

function prose(wordCount: number, seed: number): string {
  const out: string[] = []
  for (let index = 0; index < wordCount; index += 1) {
    out.push(WORDS[(index * 7 + seed) % WORDS.length] + (index % 13 === 0 ? `${seed}${index}` : ''))
  }
  return out.join(' ')
}

function markdown(seed: number, minChars: number): string {
  const parts: string[] = []
  let length = 0
  let block = 0
  while (length < minChars) {
    const text = block % 4 === 0
      ? `### Heading ${block}\n\n${prose(60, seed + block)}\n\n`
      : block % 4 === 1
        ? `- ${prose(12, seed + block)}\n- ${prose(14, seed + block + 1)}\n- ${prose(9, seed + block + 2)}\n\n`
        : block % 4 === 2
          ? '```ts\n' + Array.from({ length: 18 }, (_, line) => `const value${line} = compute(${line}, "${seed}")`).join('\n') + '\n```\n\n'
          : `${prose(90, seed + block)} with \`inline.code()\` and **bold** text.\n\n`
    parts.push(text)
    length += text.length
    block += 1
  }
  return parts.join('')
}

function run(turnIndex: number, chars: number): AgentRunEntry {
  const runId = `run-${turnIndex}`
  return {
    key: runId,
    runId,
    turnIndex,
    items: [
      { kind: 'thinking', key: `think-${turnIndex}`, runId, text: prose(80, turnIndex), isComplete: true },
      { kind: 'tool', key: `tool-${turnIndex}-a`, runId, callId: `call-${turnIndex}-a`, label: 'Running command', toolName: 'bash', status: 'completed' },
      { kind: 'tool', key: `tool-${turnIndex}-b`, runId, callId: `call-${turnIndex}-b`, label: 'Reading file', toolName: 'read', status: 'completed' },
      { kind: 'assistant', key: `assistant-${turnIndex}`, runId, segmentId: `segment-${turnIndex}`, text: markdown(turnIndex, chars), isFinal: true },
    ],
  } as AgentRunEntry
}

const LAYOUT_OPTIONS = { fontFamily: 'Inter', monoFontFamily: 'Menlo' }

test('layout plans are reused for structurally identical runs regardless of object identity', () => {
  const measurer = countingMeasurer()
  const original = run(7, 3_000)
  const first = getCachedChatTurnLayoutPlan([original], 800, { ...LAYOUT_OPTIONS, measurer })
  assert.ok(measurer.calls > 0, 'the first build measures text')
  const callsAfterFirstBuild = measurer.calls

  // The surface runtime republishes every reduced run as a fresh object on each
  // streaming commit (reducer.getState() clones, then the turn-metadata
  // projection clones again). The transcript then asks for the same turn's
  // plan with a new identity and identical content.
  const republished = JSON.parse(JSON.stringify(original)) as AgentRunEntry
  const second = getCachedChatTurnLayoutPlan([republished], 800, { ...LAYOUT_OPTIONS, measurer })

  assert.equal(second.height, first.height)
  assert.equal(
    measurer.calls,
    callsAfterFirstBuild,
    `an identity-only change re-ran the full markdown layout (${measurer.calls - callsAfterFirstBuild} extra text measurements); the plan cache must key on run content, not object identity`,
  )
})

test('a streaming commit does not re-lay-out every hydrated historical turn', () => {
  const measurer = countingMeasurer()
  const turnCount = 20
  const build = (runs: AgentRunEntry[]) => {
    for (const entry of runs) getCachedChatTurnLayoutPlan([entry], 800, { ...LAYOUT_OPTIONS, measurer })
  }
  // Warm: first hydration lays out every turn once.
  build(Array.from({ length: turnCount }, (_, turnIndex) => run(turnIndex, 3_000)))
  const warmCalls = measurer.calls

  // One coalesced streaming commit: identical content, fresh identities.
  const commitStartedAt = performance.now()
  build(Array.from({ length: turnCount }, (_, turnIndex) => run(turnIndex, 3_000)))
  const commitMs = performance.now() - commitStartedAt

  assert.equal(
    measurer.calls,
    warmCalls,
    `a single streaming commit re-measured ${measurer.calls - warmCalls} text fragments across ${turnCount} unchanged turns (${commitMs.toFixed(1)} ms of layout inside the render path)`,
  )
})

test('markdown layout does not construct a text segmenter per line', () => {
  const measurer = countingMeasurer()
  const OriginalSegmenter = Intl.Segmenter
  let constructions = 0
  class CountingSegmenter extends OriginalSegmenter {
    constructor(...args: ConstructorParameters<typeof Intl.Segmenter>) {
      super(...args)
      constructions += 1
    }
  }
  ;(Intl as { Segmenter: typeof Intl.Segmenter }).Segmenter = CountingSegmenter
  try {
    // Two hundred list items: each item is laid out as its own wrapped line.
    const text = Array.from({ length: 200 }, (_, line) => `- ${prose(9, line)}`).join('\n')
    layoutChatMarkdownHeight(text, 700, { ...LAYOUT_OPTIONS, measurer })
  } finally {
    ;(Intl as { Segmenter: typeof Intl.Segmenter }).Segmenter = OriginalSegmenter
  }
  // Intl.Segmenter construction costs roughly 13 µs; the layout compiler runs
  // it for every hard line (and again per over-wide word). A single shared
  // instance per granularity is the expected shape.
  assert.ok(
    constructions <= 2,
    `laying out 200 lines constructed Intl.Segmenter ${constructions} times`,
  )
})
