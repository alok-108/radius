import { describe, expect, it } from 'vitest'
import type { ChatMessageLike } from '@inspector/contracts'
import {
  DEFAULT_TOKEN_LIMITS,
  getReservedTokens,
  getTokenLimitForModel,
} from '../context/config'
import { createContextWindowManager } from '../context/context-window-manager'
import { ImageStripper } from '../context/image-stripper'
import { TokenCounterServiceImpl } from '../context/token-counter'

function textMessage(id: string, text: string, role: 'user' | 'assistant' = 'user'): ChatMessageLike {
  return {
    id,
    role,
    parts: [{ type: 'text', text }],
  }
}

describe('getTokenLimitForModel', () => {
  it('picks the longest matching prefix for versioned 1M Claude and Spark models', () => {
    expect(getTokenLimitForModel('claude-opus-4-7-20260101')).toBe(1_000_000)
    expect(getTokenLimitForModel('claude-opus-4-8-latest')).toBe(1_000_000)
    expect(getTokenLimitForModel('anthropic/claude-opus-5-5-preview')).toBe(1_000_000)
    expect(getTokenLimitForModel('gpt-5.3-codex-spark-latest')).toBe(128_000)
    expect(getTokenLimitForModel('openai-codex/gpt-5.3-codex-spark-2026')).toBe(128_000)
    expect(getTokenLimitForModel('gpt-5.3-codex-2026')).toBe(272_000)
  })

  it('does not match the default key as a model name prefix and respects custom limits', () => {
    expect(getTokenLimitForModel('default-custom-model')).toBe(DEFAULT_TOKEN_LIMITS['default'])
    expect(getTokenLimitForModel('custom-small-v2', { 'custom-small': 64_000, default: 128_000 })).toBe(64_000)
  })
})

describe('TokenCounterServiceImpl', () => {
  it('recomputes when message parts grow, mutate in place, or are replaced for the same id', () => {
    const counter = new TokenCounterServiceImpl()
    const message: ChatMessageLike = {
      id: 'msg-1',
      role: 'assistant',
      parts: [{ type: 'text', text: 'hi' }],
    }

    const initial = counter.countMessageTokens(message)
    expect(counter.countMessageTokens(message)).toBe(initial)
    expect(counter.getCachedCount('msg-1')).toBe(initial)

    // In-place text mutation (e.g. streaming chunk update without invalidateCache)
    ;(message.parts![0] as { text: string }).text = 'x'.repeat(400)
    const afterTextMutation = counter.countMessageTokens(message)
    expect(afterTextMutation.breakdown.text).toBe(100)
    expect(afterTextMutation.total).toBeGreaterThan(initial.total)

    // In-place array push
    message.parts!.push({ type: 'tool-result', result: 'y'.repeat(800) } as unknown as NonNullable<ChatMessageLike['parts']>[number])
    const afterToolPush = counter.countMessageTokens(message)
    expect(afterToolPush.breakdown.toolResults).toBe(200)

    counter.invalidateCache('msg-1')
    expect(counter.getCachedCount('msg-1')).toBeUndefined()
  })

  it('recomputes when ImageStripper clones a message with the same id', () => {
    const counter = new TokenCounterServiceImpl()
    const messages: ChatMessageLike[] = [
      ...Array.from({ length: 4 }, (_, i) => ({
        id: `older-image-${i}`,
        role: 'user' as const,
        parts: [{ type: 'image', url: `data:image/png;base64,AAAA${i}` } as unknown as NonNullable<ChatMessageLike['parts']>[number]],
      })),
      ...Array.from({ length: 7 }, (_, i) => textMessage(`recent-${i}`, `msg ${i}`)),
    ]

    const before = counter.countConversationTokens(messages)
    const { messages: stripped, result } = ImageStripper.stripImages(messages)
    const after = counter.countConversationTokens(stripped)

    expect(result.strippedCount).toBe(1)
    expect(before.breakdown.images).toBe(6000)
    expect(after.breakdown.images).toBe(4500)
    expect(after.total).toBeLessThan(before.total)
  })

  it('does not share cache entries when message id is empty', () => {
    const counter = new TokenCounterServiceImpl()
    const short = textMessage('', 'hi')
    const long = textMessage('', 'z'.repeat(400))

    expect(counter.countMessageTokens(short).breakdown.text).toBe(1)
    expect(counter.countMessageTokens(long).breakdown.text).toBe(100)
  })
})

describe('ContextWindowManagerImpl', () => {
  it('uses reserved effective limit consistently across setModel and updateFromMessages', () => {
    const manager = createContextWindowManager({
      modelId: 'custom-model',
      config: {
        tokenLimits: {
          'custom-model': 100_000,
          'custom-small': 10_000,
          default: 128_000,
        },
      },
    })
    expect(manager.getTokenLimit()).toBe(100_000)

    manager.updateFromMessages([textMessage('m1', 'a'.repeat(18_000))])
    manager.setModel('custom-small')

    const state = manager.getState()
    const effectiveSmall = 10_000 - getReservedTokens(10_000)
    const expectedRemaining = Math.max(0, 100 - (state.tokensUsed / effectiveSmall) * 100)
    expect(state.tokenLimit).toBe(10_000)
    expect(state.percentageRemaining).toBeCloseTo(expectedRemaining, 5)
  })

  it('falls back to clientShouldStartSendingFromInclusiveBubbleId in getMessagesToSummarize if truncation boundary is absent', () => {
    const manager = createContextWindowManager({
      modelId: 'custom-tiny',
      config: {
        tokenLimits: { 'custom-tiny': 1_000, default: 1_000 },
        compaction: {
          autoCompactThreshold: 0.5,
          forceCompactThreshold: 0.9,
          minMessagesBeforeCompact: 6,
        },
      },
    })

    // m0..m2 preceded the previous summary boundary m2 (now trimmed or absent from current view)
    const messages = Array.from({ length: 10 }, (_, i) => textMessage(`m${i}`, 'w'.repeat(400)))
    manager.applySummary({
      summary: 'Earlier summary',
      truncationLastBubbleIdInclusive: 'missing-m2',
      clientShouldStartSendingFromInclusiveBubbleId: 'm3',
      includesToolResults: false,
      createdAt: Date.now(),
    })

    const state = manager.updateFromMessages(messages)
    expect(state.messagesToCompact).toBeGreaterThan(0)

    const toSummarize = manager.getMessagesToSummarize(messages)
    expect(toSummarize.length).toBe(state.messagesToCompact)
    expect(toSummarize[0].id).toBe('m3')
  })
})
