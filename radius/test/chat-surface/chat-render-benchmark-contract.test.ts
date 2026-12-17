import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  CHAT_RENDER_BENCHMARK_PRESETS,
  applyChatRenderBenchmarkStreamingFrame,
  generateChatRenderBenchmarkTranscript,
} from '../../src/renderer/internal-pages/chat/chat-render-benchmark-data.ts'

test('streaming benchmark updates only the last assistant on a running page', () => {
  const config = {
    ...CHAT_RENDER_BENCHMARK_PRESETS['single-long'],
    turnsPerPage: 3, streamingPageCount: 1, assistantTargetChars: 180, loopStream: false, charsPerTick: 4,
  }
  const original = generateChatRenderBenchmarkTranscript(config, 0)
  const next = applyChatRenderBenchmarkStreamingFrame(original, config, 0, 1, true)
  assert.equal(next.userMessageEntries, original.userMessageEntries)
  assert.equal(next.agentRuns[0], original.agentRuns[0])
  assert.equal(next.agentRuns[1], original.agentRuns[1])
  const lastAssistant = next.agentRuns[2].items.findLast(item => item.kind === 'assistant')
  assert.equal(lastAssistant?.text.length, 4)
  assert.equal(lastAssistant?.isFinal, false)
  assert.deepEqual(original, generateChatRenderBenchmarkTranscript(config, 0))
  assert.equal(applyChatRenderBenchmarkStreamingFrame(original, config, 1, 1, true), original)
  assert.equal(applyChatRenderBenchmarkStreamingFrame(original, config, 0, 1, false), original)
})
