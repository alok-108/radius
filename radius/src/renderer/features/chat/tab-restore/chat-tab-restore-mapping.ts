import type { PersistedTabChatRestoreMetadata } from '@shared/tabs/chat-restore-metadata'
import type { BrowserShellTabExtras } from '@shared/tabs/tab-extras'

/** What the chat services resolved for a tab's conversation, if anything. */
export type ResolvedChatRestoreIdentity = {
  scopeId?: string
  /** The resolved chat context's identity. */
  context?: {
    projectPath?: string | null
    projectLabel?: string | null
    profileId?: string | null
    browsingSessionId?: string | null
    workspaceRootPath?: string | null
  }
  /** A scratch workspace's persistence root. */
  scratchPersistenceRootPath?: string
}

/**
 * The chat metadata a tab persists for restore. Every field is optional, so a
 * dropped field type-checks; losing the workspace fields reopens a restored
 * worktree chat against its source checkout.
 */
export function chatRestoreMetadataForTab(input: {
  conversationId: string
  extras: BrowserShellTabExtras | undefined
  resolved: ResolvedChatRestoreIdentity
  currentProfileId?: string | null
}): PersistedTabChatRestoreMetadata {
  const { conversationId, extras, resolved } = input
  const context = resolved.context
  const projectPath = context?.projectPath ?? extras?.projectPath
  const projectLabel = context?.projectLabel ?? extras?.projectLabel
  const profileId = context?.profileId ?? extras?.profileId ?? input.currentProfileId ?? undefined
  const workspaceKind = extras?.workspaceKind
  const workspaceId = extras?.workspaceId
  const sourceProjectPath = extras?.sourceProjectPath
  const browsingSessionId = context?.browsingSessionId ?? extras?.browsingSessionId
  const persistenceRootPath =
    context?.workspaceRootPath ??
    resolved.scratchPersistenceRootPath ??
    extras?.persistenceRootPath
  return {
    conversationId,
    ...(resolved.scopeId ? { scopeId: resolved.scopeId } : {}),
    ...(profileId ? { profileId } : {}),
    ...(projectPath ? { projectPath } : {}),
    ...(projectLabel ? { projectLabel } : {}),
    ...(workspaceKind ? { workspaceKind } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(sourceProjectPath ? { sourceProjectPath } : {}),
    ...(browsingSessionId ? { browsingSessionId } : {}),
    ...(persistenceRootPath ? { persistenceRootPath } : {}),
  }
}

/** The tab extras a restored chat tab starts with. */
export function chatTabExtrasFromRestore(
  chat: PersistedTabChatRestoreMetadata,
  currentProfileId?: string | null,
): Partial<BrowserShellTabExtras> {
  return {
    activeConversationId: chat.conversationId,
    profileId: chat.profileId ?? currentProfileId ?? undefined,
    projectPath: chat.projectPath,
    projectLabel: chat.projectLabel,
    workspaceKind: chat.workspaceKind,
    workspaceId: chat.workspaceId,
    sourceProjectPath: chat.sourceProjectPath,
    browsingSessionId: chat.browsingSessionId,
    persistenceRootPath: chat.persistenceRootPath,
  }
}
