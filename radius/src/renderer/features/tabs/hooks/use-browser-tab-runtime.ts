import * as React from 'react'

import { useAgentAuthStatuses } from '@renderer/features/chat/host/hooks/use-agent-auth-statuses'
import { useChatTabRestore } from '@renderer/features/chat/tab-restore/use-chat-tab-restore'
import { useCurrentProfile } from '@renderer/features/profiles/hooks/use-current-profile'
import { consumePendingImportedTabs } from '@renderer/features/profiles/lib/profile-window-actions'
import { useSettingsPreferencesSnapshot } from '@renderer/features/settings/hooks/use-settings-preferences-snapshot'
import { contentViewRuntimeProfileOptions } from '@renderer/features/tabs/runtime/content-view-runtime-profile-options'
import { buildNewtabPresentationSeed } from '@renderer/features/tabs/runtime/newtab-presentation-seed'
import { NEWTAB_URL } from '@shared/internal-pages/urls'
import { useContentViewRuntime } from './use-contentview-runtime'

export type BrowserTabRuntime = ReturnType<typeof useContentViewRuntime>

export interface UseBrowserTabRuntimeOptions {
  closeWindowOnLastTab?: boolean
  compatibilityTabPresentation?: boolean
  initialUrl?: string
}

/**
 * Minimal React bootstrap for the renderer-window browser runtime.
 *
 * This is intentionally separate from TabsContextProvider so a native AppKit
 * browser window can keep the Electron-backed tab services alive without
 * constructing the compatibility context, shortcut, dialog, or tab chrome
 * graph. It remains a temporary host until renderer-window startup itself no
 * longer depends on React.
 */
export function useBrowserTabRuntime({
  closeWindowOnLastTab = false,
  compatibilityTabPresentation = true,
  initialUrl = NEWTAB_URL,
}: UseBrowserTabRuntimeOptions = {}) {
  const currentProfile = useCurrentProfile()
  const settingsPreferences = useSettingsPreferencesSnapshot()
  const { statuses: agentAuthStatuses } = useAgentAuthStatuses()
  const newtabPresentationSeed = React.useMemo(
    () => currentProfile
      ? buildNewtabPresentationSeed(currentProfile, settingsPreferences, agentAuthStatuses)
      : null,
    [agentAuthStatuses, currentProfile, settingsPreferences],
  )
  const {
    getTabChatRestoreMetadata,
    handleRestoredTabSnapshotEntries,
  } = useChatTabRestore({
    currentProfileId: currentProfile?.id,
  })
  const handleImportedTabsConsumed = React.useCallback(() => {
    if (!currentProfile?.id) return
    void consumePendingImportedTabs(currentProfile.id)
  }, [currentProfile?.id])
  const runtime = useContentViewRuntime({
    initialUrl: window.browserShell.hasPendingTabTearOut()
      ? 'about:blank'
      : currentProfile?.newtabOverride?.url ?? initialUrl,
    ...contentViewRuntimeProfileOptions(currentProfile),
    closeWindowOnLastTab,
    // Imports are published to native per-window sessions before launch. The
    // profile-wide pending snapshot belongs to no particular Space: using it
    // here makes empty sibling Spaces expect another Space's precreated tabs.
    // useContentViewRuntime consumes only this window's constructor snapshot.
    onRestoreSnapshotConsumed: handleImportedTabsConsumed,
    getTabChatRestoreMetadata,
    onRestoredTabSnapshotEntries: handleRestoredTabSnapshotEntries,
    newtabPresentationSeed,
    compatibilityTabPresentation,
  })

  return { currentProfile, runtime }
}
