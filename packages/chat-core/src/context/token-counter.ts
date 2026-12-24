/**
 * Token Counter Service
 * 
 * Estimates token counts for messages and conversation history.
 * Uses a heuristic-based approach (~4 characters per token) that's
 * fast and accurate enough for context management decisions.
 */

import type { ChatMessageLike } from '@inspector/contracts'
import type { TokenCountResult, TokenCountBreakdown } from './types'

// ============================================================================
// Constants
// ============================================================================

/**
 * Average characters per token for estimation
 * This is a common heuristic for GPT-style tokenizers
 * Claude uses a similar ratio
 */
const CHARS_PER_TOKEN = 4

/**
 * Estimated tokens for a base64-encoded image
 * Vision models typically use ~85 tokens per 512x512 tile
 * For a typical screenshot, estimate ~1000-2000 tokens
 */
const TOKENS_PER_IMAGE = 1500

/**
 * Overhead tokens for message structure (role, separators, etc.)
 */
const MESSAGE_OVERHEAD_TOKENS = 10

/**
 * Overhead tokens per tool call (function name, structure)
 */
const TOOL_CALL_OVERHEAD_TOKENS = 20

// ============================================================================
// Token Counter Service
// ============================================================================

interface PartCacheSignature {
  part: unknown
  type: string
  text: string | undefined
  toolName: unknown
  args: unknown
  result: unknown
  data: unknown
  output: unknown
}

function capturePartSignatures(parts: ChatMessageLike['parts']): PartCacheSignature[] {
  if (!parts || parts.length === 0) return []
  return parts.map((part) => {
    const record = (part ?? {}) as Record<string, unknown>
    return {
      part,
      type: typeof record.type === 'string' ? record.type : '',
      text: typeof record.text === 'string' ? record.text : undefined,
      toolName: record.toolName,
      args: record.args,
      result: record.result,
      data: record.data,
      output: record.output,
    }
  })
}

function signaturesMatch(
  cached: readonly PartCacheSignature[],
  parts: ChatMessageLike['parts']
): boolean {
  const currentLength = parts?.length ?? 0
  if (cached.length !== currentLength) return false
  for (let i = 0; i < currentLength; i++) {
    const entry = cached[i]
    const part = parts![i]
    if (part !== entry.part) return false
    const record = (part ?? {}) as Record<string, unknown>
    const currentType = typeof record.type === 'string' ? record.type : ''
    const currentText = typeof record.text === 'string' ? record.text : undefined
    if (
      currentType !== entry.type ||
      currentText !== entry.text ||
      record.toolName !== entry.toolName ||
      record.args !== entry.args ||
      record.result !== entry.result ||
      record.data !== entry.data ||
      record.output !== entry.output
    ) {
      return false
    }
  }
  return true
}

class TokenCounterServiceImpl {
  private cache = new Map<string, TokenCountResult>()
  private partSignatures = new Map<string, PartCacheSignature[]>()

  /**
   * Count tokens in a text string
   */
  countTextTokens(text: string): number {
    if (!text) return 0
    return Math.ceil(text.length / CHARS_PER_TOKEN)
  }

  /**
   * Count tokens in JSON content
   */
  countJsonTokens(json: unknown): number {
    if (json === null || json === undefined) return 0
    try {
      const str = typeof json === 'string' ? json : JSON.stringify(json)
      return this.countTextTokens(str)
    } catch {
      return 0
    }
  }

  /**
   * Count tokens for a single message
   */
  countMessageTokens(message: ChatMessageLike): TokenCountResult {
    // Check cache first, verifying the message's parts have not been replaced
    // (e.g. by ImageStripper / truncateOldToolResults) or mutated in-place.
    const cacheKey = message.id
    if (cacheKey) {
      const cached = this.cache.get(cacheKey)
      const cachedSig = this.partSignatures.get(cacheKey)
      if (cached && cachedSig && signaturesMatch(cachedSig, message.parts)) {
        return cached
      }
    }

    const breakdown: TokenCountBreakdown = {
      text: 0,
      toolCalls: 0,
      toolResults: 0,
      agentEvents: 0,
      images: 0,
    }

    // Process message parts
    for (const part of message.parts ?? []) {
      if (!part || !part.type) continue

      switch (part.type) {
        case 'text': {
          const textPart = part as { text?: string }
          breakdown.text += this.countTextTokens(textPart.text ?? '')
          break
        }

        case 'tool-invocation':
        case 'tool-call': {
          // Tool calls have function name and arguments
          const toolPart = part as { toolName?: string; args?: unknown }
          breakdown.toolCalls += TOOL_CALL_OVERHEAD_TOKENS
          breakdown.toolCalls += this.countTextTokens(toolPart.toolName ?? '')
          breakdown.toolCalls += this.countJsonTokens(toolPart.args)
          break
        }

        case 'tool-result': {
          // Tool results can be large
          const resultPart = part as { result?: unknown }
          breakdown.toolResults += this.countJsonTokens(resultPart.result)
          break
        }

        case 'image':
        case 'file': {
          // Images consume significant context
          breakdown.images += TOKENS_PER_IMAGE
          break
        }

        default: {
          // Handle data parts (agent events, thinking, status, etc.)
          if (part.type.startsWith('data-')) {
            const dataPart = part as { data?: unknown }
            breakdown.agentEvents += this.countJsonTokens(dataPart.data)
          }
          break
        }
      }
    }

    // Add overhead for message structure
    const total = 
      breakdown.text + 
      breakdown.toolCalls + 
      breakdown.toolResults + 
      breakdown.agentEvents + 
      breakdown.images + 
      MESSAGE_OVERHEAD_TOKENS

    const result: TokenCountResult = { total, breakdown }

    // Cache the result along with lightweight structural signatures
    if (cacheKey) {
      this.cache.set(cacheKey, result)
      this.partSignatures.set(cacheKey, capturePartSignatures(message.parts))
    }

    return result
  }

  /**
   * Count tokens for an entire conversation
   */
  countConversationTokens(messages: ChatMessageLike[]): TokenCountResult {
    const aggregate: TokenCountBreakdown = {
      text: 0,
      toolCalls: 0,
      toolResults: 0,
      agentEvents: 0,
      images: 0,
    }

    let total = 0

    for (const message of messages) {
      const result = this.countMessageTokens(message)
      total += result.total
      aggregate.text += result.breakdown.text
      aggregate.toolCalls += result.breakdown.toolCalls
      aggregate.toolResults += result.breakdown.toolResults
      aggregate.agentEvents += result.breakdown.agentEvents
      aggregate.images += result.breakdown.images
    }

    return { total, breakdown: aggregate }
  }

  /**
   * Estimate tokens for tool definitions
   */
  countToolDefinitionTokens(
    definitions: Array<{ name: string; description?: string; parameters?: Record<string, unknown> }>
  ): number {
    let total = 0

    for (const def of definitions) {
      total += TOOL_CALL_OVERHEAD_TOKENS
      total += this.countTextTokens(def.name)
      total += this.countTextTokens(def.description ?? '')
      total += this.countJsonTokens(def.parameters ?? {})
    }

    return total
  }

  /**
   * Estimate tokens for a system prompt
   */
  countSystemPromptTokens(prompt: string): number {
    return this.countTextTokens(prompt) + MESSAGE_OVERHEAD_TOKENS
  }

  /**
   * Get cached token count for a message if available
   */
  getCachedCount(messageId: string): TokenCountResult | undefined {
    return this.cache.get(messageId)
  }

  /**
   * Invalidate cache for a message (call when message is modified)
   */
  invalidateCache(messageId: string): void {
    this.cache.delete(messageId)
    this.partSignatures.delete(messageId)
  }

  /**
   * Clear entire cache
   */
  clearCache(): void {
    this.cache.clear()
    this.partSignatures.clear()
  }

  /**
   * Get estimated tokens for a string preview
   * Useful for showing "~X tokens" in UI
   */
  estimateTokensDisplay(tokens: number): string {
    if (tokens < 1000) {
      return `~${tokens} tokens`
    } else if (tokens < 1000000) {
      return `~${(tokens / 1000).toFixed(1)}K tokens`
    } else {
      return `~${(tokens / 1000000).toFixed(2)}M tokens`
    }
  }

  /**
   * Calculate percentage of context used
   */
  getContextUsagePercent(tokensUsed: number, tokenLimit: number): number {
    if (tokenLimit <= 0) return 100
    return Math.min(100, (tokensUsed / tokenLimit) * 100)
  }

  /**
   * Get remaining context as a percentage
   */
  getContextRemainingPercent(tokensUsed: number, tokenLimit: number): number {
    return Math.max(0, 100 - this.getContextUsagePercent(tokensUsed, tokenLimit))
  }
}

// ============================================================================
// Singleton Export
// ============================================================================

export const TokenCounterService = new TokenCounterServiceImpl()

// Export class for testing
export { TokenCounterServiceImpl }

// ============================================================================
// Utility Functions
// ============================================================================

/**
 * Quick token estimate for a string
 */
export function estimateTokens(text: string): number {
  return Math.ceil((text?.length ?? 0) / CHARS_PER_TOKEN)
}

/**
 * Check if content exceeds a token limit
 */
export function exceedsTokenLimit(content: string, limit: number): boolean {
  return estimateTokens(content) > limit
}

/**
 * Truncate text to approximately fit within a token limit
 */
export function truncateToTokenLimit(text: string, maxTokens: number): string {
  const maxChars = maxTokens * CHARS_PER_TOKEN
  if (text.length <= maxChars) return text
  return text.slice(0, maxChars - 3) + '...'
}
