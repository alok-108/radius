import * as React from 'react'

import { DEFAULT_CHAT_CHROME_TITLE, getBrowserTabChromeTitle } from '@renderer/features/tabs/lib/browser-tab-title'
import type {
  BrowserTab,
  RestoredTabSnapshotEntry,
} from '@renderer/features/tabs/hooks/use-contentview-runtime'
import type { PersistedTabChatRestoreMetadata } from '@renderer/features/tabs/groups/tab-groups'
import { isChatPageUrl, parseChatPageUrl } from '@shared/chat/chat-url'
import type {
  BrowserShellChatTabExtras,
} from '../context/chat-conversations-state'
import { rendererChatConversationService } from '../host/renderer-chat-conversation-service'
import { rendererChatContextService } from '../host/renderer-chat-context-service'
import { chatRestoreMetadataForTab, chatTabExtrasFromRestore } from './chat-tab-restore-mapping'

export function resolveTabChatRestoreConversationId(
  tab: Pick<BrowserTab, 'url'>,
  extras?: Pick<BrowserShellChatTabExtras, 'activeConversationId'>,
): string | null {
  const urlConversationId = parseChatPageUrl(tab.url)
  if (urlConversationId) return urlConversationId

  const extrasConversationId = extras?.activeConversationId?.trim()
  if (!extrasConversationId || !isChatPageUrl(tab.url)) return null
  return extrasConversationId
}

export function useChatTabRestore({
  currentProfileId,
}: {
  currentProfileId?: string | null
}) {
  const getTabChatRestoreMetadata = React.useCallback((tab: BrowserTab): PersistedTabChatRestoreMetadata | null => {
    const extras = rendererChatConversationService.getBrowserTabExtras(tab.tabId)
    const conversationId = resolveTabChatRestoreConversationId(tab, extras)
    if (!conversationId) {
      return null
    }

    const identity = rendererChatConversationService.findConversationForTab({
      browserTabId: tab.tabId,
      conversationId,
      profileId: extras?.profileId ?? currentProfileId ?? null,
      projectPath: extras?.projectPath,
      projectLabel: extras?.projectLabel,
      browsingSessionId: extras?.browsingSessionId,
      persistenceRootPath: extras?.persistenceRootPath,
      label: getBrowserTabChromeTitle(tab, DEFAULT_CHAT_CHROME_TITLE),
    })
    const context = identity ? rendererChatContextService.resolveChatContext(identity) : null
    return chatRestoreMetadataForTab({
      conversationId,
      extras,
      currentProfileId,
      resolved: {
        scopeId: identity?.scopeId,
        context: context?.identity,
        scratchPersistenceRootPath: identity?.conversation.workspace?.kind === 'scratch'
          ? identity.conversation.workspace.persistenceRootPath
          : undefined,
      },
    })
  }, [currentProfileId])

  const handleRestoredTabSnapshotEntries = React.useCallback((entries: RestoredTabSnapshotEntry[]) => {
    for (const entry of entries) {
      if (!entry.chat) continue
      rendererChatConversationService.updateBrowserTabExtras(
        entry.tabId,
        chatTabExtrasFromRestore(entry.chat, currentProfileId),
      )
    }
  }, [currentProfileId])

  return {
    getTabChatRestoreMetadata,
    handleRestoredTabSnapshotEntries,
  }
}
