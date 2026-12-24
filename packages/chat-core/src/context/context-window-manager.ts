/**
 * Context Window Manager
 * 
 * Central coordinator for context window tracking and compaction.
 * Manages token usage, coordinates summarization, and determines
 * when context reduction is needed.
 */

import type { ChatMessageLike } from '@inspector/contracts'
import type {
  ContextWindowState,
  ContextWindowStatus,
  ConversationSummary,
  ContextManagementConfig,
  ContextManagerEvent,
  ContextManagerEventListener,
  ContextAwareChatHistoryData,
} from './types'
import { TokenCounterService } from './token-counter'
import {
  DEFAULT_CONTEXT_MANAGEMENT_CONFIG,
  getTokenLimitForModel,
  shouldTriggerCompaction,
  getReservedTokens,
} from './config'
import { createLogger } from '@inspector/logger'

const log = createLogger('chat')

// ============================================================================
// Types
// ============================================================================

export interface ContextWindowManagerOptions {
  /** Model ID for token limit determination */
  modelId?: string
  /** Custom configuration */
  config?: Partial<ContextManagementConfig>
  /** Initial context state (for resuming sessions) */
  initialState?: ContextWindowState
  /** Initial summary (for resuming sessions) */
  initialSummary?: ConversationSummary
}

// ============================================================================
// Context Window Manager Implementation
// ============================================================================

class ContextWindowManagerImpl {
  private config: ContextManagementConfig
  private tokenLimit: number
  private currentState: ContextWindowState
  private currentSummary: ConversationSummary | undefined
  private eventListeners: Set<ContextManagerEventListener> = new Set()

  constructor(options: ContextWindowManagerOptions = {}) {
    this.config = {
      ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG,
      ...options.config,
    }
    this.tokenLimit = getTokenLimitForModel(options.modelId, this.config.tokenLimits)
    
    this.currentState = options.initialState ?? {
      tokensUsed: 0,
      tokenLimit: this.tokenLimit,
      percentageRemaining: 100,
      messagesToCompact: 0,
    }
    
    this.currentSummary = options.initialSummary
  }

  // ============================================================================
  // State Management
  // ============================================================================

  /**
   * Get current context window state
   */
  getState(): ContextWindowState {
    return { ...this.currentState }
  }

  /**
   * Get current conversation summary if any
   */
  getSummary(): ConversationSummary | undefined {
    return this.currentSummary
  }

  /**
   * Get token limit for current model
   */
  getTokenLimit(): number {
    return this.tokenLimit
  }

  /**
   * Update the model and recalculate token limit
   */
  setModel(modelId: string): void {
    this.tokenLimit = getTokenLimitForModel(modelId, this.config.tokenLimits)
    const effectiveLimit = this.tokenLimit - getReservedTokens(this.tokenLimit)
    this.currentState.tokenLimit = this.tokenLimit
    this.currentState.percentageRemaining = effectiveLimit > 0
      ? Math.max(0, 100 - (this.currentState.tokensUsed / effectiveLimit) * 100)
      : 0
  }

  // ============================================================================
  // Token Tracking
  // ============================================================================

  /**
   * Update context state based on current messages
   * When a summary exists, counts only effective (post-summary) messages + summary tokens
   */
  updateFromMessages(messages: ChatMessageLike[]): ContextWindowState {
    const reserved = getReservedTokens(this.tokenLimit)
    const effectiveLimit = this.tokenLimit - reserved
    
    // When a summary exists, only count effective messages (post-summary) + summary text
    let tokensUsed: number
    let effectiveMessages: ChatMessageLike[]
    
    if (this.currentSummary?.clientShouldStartSendingFromInclusiveBubbleId) {
      const startIdx = messages.findIndex(
        m => m.id === this.currentSummary!.clientShouldStartSendingFromInclusiveBubbleId
      )
      effectiveMessages = startIdx >= 0 ? messages.slice(startIdx) : messages
      
      // Count tokens for effective messages + summary
      const effectiveTokenResult = TokenCounterService.countConversationTokens(effectiveMessages)
      const summaryTokens = TokenCounterService.countTextTokens(this.currentSummary.summary)
      tokensUsed = effectiveTokenResult.total + summaryTokens
    } else {
      effectiveMessages = messages
      const tokenResult = TokenCounterService.countConversationTokens(messages)
      tokensUsed = tokenResult.total
    }
    
    const percentageRemaining = effectiveLimit > 0
      ? Math.max(0, 100 - (tokensUsed / effectiveLimit) * 100)
      : 0
    // Calculate how many messages should be compacted (based on effective messages)
    const { shouldCompact, isForced } = shouldTriggerCompaction(
      tokensUsed,
      effectiveLimit,
      effectiveMessages.length,
      this.config.compaction
    )

    // Determine messages to compact (aggressively compact older messages)
    let messagesToCompact = 0
    if (shouldCompact) {
      // Don't compact the most recent 4 messages (2 exchanges)
      const compactableCount = Math.max(0, effectiveMessages.length - 4)
      // Compact 75% of eligible messages to reduce frequency of compaction
      // This is more aggressive than 50% but keeps some recent context
      messagesToCompact = Math.ceil(compactableCount * 0.75)
    }

    // Log context usage (verbose logs removed to reduce console noise)
    // Compaction decisions are made in StreamingSessionService, not here

    this.currentState = {
      tokensUsed,
      tokenLimit: this.tokenLimit,
      percentageRemaining,
      source: 'estimated',
      updatedAtMs: Date.now(),
      messagesToCompact,
      lastSummaryBubbleId: this.currentSummary?.truncationLastBubbleIdInclusive,
      clientShouldStartSendingFromInclusiveBubbleId: 
        this.currentSummary?.clientShouldStartSendingFromInclusiveBubbleId,
    }

    // Emit events based on context usage
    if (isForced) {
      this.emitEvent('context_critical', { percentageRemaining, tokensUsed })
    } else if (shouldCompact) {
      this.emitEvent('context_warning', { percentageRemaining, tokensUsed })
    }

    return this.currentState
  }

  /**
   * Get context status for a specific point in time
   */
  getContextStatusAtMessage(
    messages: ChatMessageLike[],
    upToIndex: number
  ): ContextWindowStatus {
    const relevantMessages = messages.slice(0, upToIndex + 1)
    const tokenResult = TokenCounterService.countConversationTokens(relevantMessages)
    
    return {
      tokensUsed: tokenResult.total,
      tokenLimit: this.tokenLimit,
      percentageRemaining: this.tokenLimit > 0
        ? Math.max(0, 100 - (tokenResult.total / this.tokenLimit) * 100)
        : 0,
    }
  }

  // ============================================================================
  // Compaction Support
  // ============================================================================

  /**
   * Check if compaction is needed
   * Uses cached state to avoid redundant recalculation
   */
  needsCompaction(_messages?: ChatMessageLike[]): boolean {
    return this.currentState.messagesToCompact > 0
  }

  /**
   * Get messages that should be summarized (for compaction)
   * Uses cached state to avoid redundant recalculation
   */
  getMessagesToSummarize(messages: ChatMessageLike[]): ChatMessageLike[] {
    // Use cached state instead of recalculating
    if (this.currentState.messagesToCompact === 0) return []
    
    // Get messages up to the compaction point
    // Start from the first message after any existing summary
    let startIndex = 0
    if (this.currentSummary) {
      const lastSummarizedIdx = messages.findIndex(
        m => m.id === this.currentSummary!.truncationLastBubbleIdInclusive
      )
      if (lastSummarizedIdx >= 0) {
        startIndex = lastSummarizedIdx + 1
      } else if (this.currentSummary.clientShouldStartSendingFromInclusiveBubbleId) {
        const effectiveStartIdx = messages.findIndex(
          m => m.id === this.currentSummary!.clientShouldStartSendingFromInclusiveBubbleId
        )
        if (effectiveStartIdx >= 0) {
          startIndex = effectiveStartIdx
        }
      }
    }
    
    const endIndex = startIndex + this.currentState.messagesToCompact
    return messages.slice(startIndex, endIndex)
  }

  /**
   * Get messages to send to API (after applying summary)
   */
  getMessagesForApi(messages: ChatMessageLike[]): ChatMessageLike[] {
    if (!this.currentSummary?.clientShouldStartSendingFromInclusiveBubbleId) {
      return messages
    }
    
    const startIdx = messages.findIndex(
      m => m.id === this.currentSummary!.clientShouldStartSendingFromInclusiveBubbleId
    )
    
    if (startIdx < 0) {
      // Summary pointer not found, return all messages
      return messages
    }
    
    return messages.slice(startIdx)
  }

  /**
   * Apply a new summary to the context
   */
  applySummary(summary: ConversationSummary): void {
    this.currentSummary = summary
    this.currentState.lastSummaryBubbleId = summary.truncationLastBubbleIdInclusive
    this.currentState.clientShouldStartSendingFromInclusiveBubbleId = 
      summary.clientShouldStartSendingFromInclusiveBubbleId
    
    this.emitEvent('summary_generated', {
      summaryLength: summary.summary.length,
      tokensRecovered: summary.summaryTokenCount ?? 0,
    })
  }

  // ============================================================================
  // Serialization
  // ============================================================================

  /**
   * Get data for persistence
   */
  getDataForPersistence(): Pick<
    ContextAwareChatHistoryData,
    'latestConversationSummary' | 'contextWindowState'
  > {
    return {
      latestConversationSummary: this.currentSummary,
      contextWindowState: this.currentState,
    }
  }

  /**
   * Load data from persistence
   */
  loadFromPersistence(data: Partial<ContextAwareChatHistoryData>): void {
    if (data.contextWindowState) {
      this.currentState = data.contextWindowState
      this.tokenLimit = data.contextWindowState.tokenLimit || this.tokenLimit
    }
    if (data.latestConversationSummary) {
      this.currentSummary = data.latestConversationSummary
    }
  }

  // ============================================================================
  // Event System
  // ============================================================================

  /**
   * Subscribe to context manager events
   */
  addEventListener(listener: ContextManagerEventListener): () => void {
    this.eventListeners.add(listener)
    return () => this.eventListeners.delete(listener)
  }

  /**
   * Emit an event to all listeners
   */
  private emitEvent(
    type: ContextManagerEvent['type'],
    details?: Record<string, unknown>
  ): void {
    const event: ContextManagerEvent = {
      type,
      timestamp: Date.now(),
      details,
    }
    
    for (const listener of this.eventListeners) {
      try {
        listener(event)
      } catch (error) {
        log.error('[ContextWindowManager] Event listener error:', error)
      }
    }
  }

  // ============================================================================
  // Utilities
  // ============================================================================

  /**
   * Get a human-readable context usage summary
   */
  getUsageSummary(): string {
    const { tokensUsed, tokenLimit, percentageRemaining } = this.currentState
    const used = TokenCounterService.estimateTokensDisplay(tokensUsed)
    const limit = TokenCounterService.estimateTokensDisplay(tokenLimit)
    return `${used} / ${limit} (${percentageRemaining.toFixed(1)}% remaining)`
  }

  /**
   * Reset the manager to initial state
   */
  reset(): void {
    this.currentState = {
      tokensUsed: 0,
      tokenLimit: this.tokenLimit,
      percentageRemaining: 100,
      messagesToCompact: 0,
    }
    this.currentSummary = undefined
    TokenCounterService.clearCache()
  }
}

// ============================================================================
// Factory and Singleton
// ============================================================================

/**
 * Create a new context window manager
 */
export function createContextWindowManager(
  options?: ContextWindowManagerOptions
): ContextWindowManagerImpl {
  return new ContextWindowManagerImpl(options)
}

// Singleton instance for shared use
let defaultInstance: ContextWindowManagerImpl | null = null

/**
 * Get the default (singleton) context window manager
 */
export function getContextWindowManager(): ContextWindowManagerImpl {
  if (!defaultInstance) {
    defaultInstance = new ContextWindowManagerImpl()
  }
  return defaultInstance
}

/**
 * Reset the default instance (for testing)
 */
export function resetContextWindowManager(): void {
  defaultInstance?.reset()
  defaultInstance = null
}

// Export class for testing
export { ContextWindowManagerImpl }
