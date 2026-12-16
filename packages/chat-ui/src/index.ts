/**
 * `@inspector/chat-ui` root barrel — starter kit.
 *
 * Only cross-cutting symbols that nearly every chat host needs live here.
 * Specialized areas (tool views, agent-item renderers, composer pieces,
 * markdown helpers, hooks, low-level components) are reachable via
 * subpaths declared in `package.json#exports`:
 *
 *   - `@inspector/chat-ui/tools`         — per-tool containers + presentations
 *   - `@inspector/chat-ui/agent-items`   — Shared* renderers + planning views
 *   - `@inspector/chat-ui/composer`      — ChatInput building blocks
 *   - `@inspector/chat-ui/markdown`      — MarkdownMessage internals + CodeBlock
 *   - `@inspector/chat-ui/components`    — leaf presentational widgets
 *   - `@inspector/chat-ui/shells`        — ChatPageShell / ChatScrollableTranscript / ...
 *   - `@inspector/chat-ui/contexts`      — *Context modules
 *   - `@inspector/chat-ui/hooks`         — use* hooks
 *   - `@inspector/chat-ui/helpers`       — diff / markdown / streaming text helpers
 *   - `@inspector/chat-ui/styles`        — CSS-in-JS style constants
 *   - `@inspector/chat-ui/UserMessage`   — UserMessage bubble + resubmit helpers
 *
 * Adding a new symbol here requires it to be a true cross-cutting "starter"
 * API. Otherwise add it to the relevant subpath barrel instead.
 */

// ----------------------------------------------------------------------------
// Starter components — what nearly every host renders directly
// ----------------------------------------------------------------------------
export { ChatBubble, type ChatBubbleRole } from './components/ChatBubble'
export { ChatInput } from './composer/ChatInput'
export {
  MarkdownMessage,
  normalizeCodeFences,
  type MarkdownMessageVariant,
} from './markdown/MarkdownMessage'

// ----------------------------------------------------------------------------
// Shells — full-screen / scrollable chat surfaces
// ----------------------------------------------------------------------------
export { ChatPageShell } from './shells/ChatPageShell'
export {
  ChatScrollableTranscript,
  normalizeChatReadingPosition,
  type ChatReadingPosition,
  collectChatFileChanges,
  type ChatFileChangeSummaryActionContext,
  type ChatFileChangeSummaryFile,
  type ChatScrollableTranscriptProps,
  type ChatScrollableTranscriptUserMessageRenderArgs,
  type ChatTranscriptModelChangeEvent,
  type ChatVirtualTurnRangeIntent,
} from './shells/ChatScrollableTranscript'
export {
  buildChatTurnLayoutPlan,
  getCachedChatTurnLayoutPlan,
  getBrowserChatTextMeasurer,
  layoutChatMarkdownHeight,
  CHAT_TURN_LAYOUT_PLAN_VERSION,
  type BuildChatTurnLayoutPlanOptions,
  type ChatTextMeasurer,
  type ChatTurnLayoutBlockPlan,
  type ChatTurnLayoutPlan,
} from './shells/chatTurnDeterministicLayout'
export {
  ChatTranscript,
  type ChatTranscriptProps,
  type UserMessageEntryLike,
} from './shells/ChatTranscript'
export { ChatEmptyState } from './shells/ChatEmptyState'

// ----------------------------------------------------------------------------
// Hooks — primary chat session driver
// ----------------------------------------------------------------------------
export {
  useChatSession,
  type UseChatSessionOptions,
  type UseChatSessionReturn,
  type UseChatSessionExtras,
} from './hooks/useChatSession'

// ----------------------------------------------------------------------------
// Public ChatInput / composer types — used by every host that owns its own
// ChatInput state. The implementation lives in `./composer/composerTypes`.
// ----------------------------------------------------------------------------
export type {
  ChatInputAttachmentItem,
  ChatInputAttachmentsFeature,
  ChatInputContextUsageFeature,
  ChatInputContextWindowState,
  ChatInputEditorContent,
  ChatInputEditorFeature,
  ChatInputEnterDuringTurn,
  ChatInputIntelligenceFeature,
  ChatInputIntelligenceOption,
  ChatInputModelGroup,
  ChatInputModelOption,
  ChatInputModelPresentationPolicy,
  ChatInputModelSelection,
  ChatInputModelsFeature,
  ChatInputPermissionOption,
  ChatInputPermissionsFeature,
  ChatInputPreSendNoticeFeature,
  ChatInputPreSendNoticeOption,
  ChatInputPromptHistoryEntry,
  ChatInputPromptHistoryFeature,
  ChatInputProviderOption,
  ChatInputProvidersFeature,
  ChatInputProviderStatusMap,
  ChatInputQueueFeature,
  ChatInputQueuedMessage,
  ChatInputReviewFeature,
  ChatInputReviewFile,
  ChatInputShortcuts,
  ChatInputSpeedFeature,
  ChatInputSpeedOption,
  ChatInputToolbarAction,
} from './composer/composerTypes'

// ----------------------------------------------------------------------------
// User-message bubble (read view + inline edit + resubmit)
// ----------------------------------------------------------------------------
export {
  UserMessage,
  useUserMessageState,
  type UserMessageState,
  ConfirmResubmitDialog,
  getResubmitDefaultAction,
  getResubmitSkipPreference,
  setResubmitDefaultAction,
  setResubmitSkipPreference,
  type ResubmitAction,
  getAutomaticResubmitAction,
  mapExistingAttachments,
  MAX_CONSOLE_LOG_SNAPSHOTS,
  EMPTY_ATTACHMENTS,
  type AttachedImageLike,
  type ConsoleLogsLike,
  type ConsoleLogsSnapshot,
  type ExistingAttachmentEntry,
  type ExtractMentionContexts,
  type FormatConsoleLogsSnapshot,
  type PageReferenceLike,
  type RenderModelSelector,
  type RenderProviderSelector,
  type ResubmitMessageMetadata,
  type ResubmitMessageRequest,
  type SessionLifecycleLike,
  type SessionLifecyclePhase,
  type UserMessageAttachmentsFeature,
  type UserMessageProps,
  type UserMessageRenderSelectorApi,
} from './UserMessage'

// ----------------------------------------------------------------------------
// Editing-state contexts shared between message-list hosts and UserMessage
// ----------------------------------------------------------------------------
export {
  ChatMessageEditingContext,
  type ChatMessageEditingState,
  UserMessageEditingStateContext,
  type UserMessageEditingState,
  type UserMessageEditingStateContextValue,
  type ExistingAttachmentMetadata,
  AgentStreamingContext,
  type AgentStreamingContextValue,
  UndoBaselineContext,
  type UndoBaseline,
  type UndoBaselineContextValue,
  type ChatTranscriptUserEntry,
} from './contexts'
