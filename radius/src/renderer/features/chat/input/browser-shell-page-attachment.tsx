import * as React from 'react'

import type { ChatInputAttachmentItem, PageReferenceLike } from '@inspector/chat-ui'

import {
  useChatHostActions,
  useChatHostState,
} from '@renderer/features/chat/host/browser-shell-chat-host'
import { useTabsBar } from '@renderer/features/tabs/context/tabs-context-state'

import { BrowserShellTabFavicon } from './browser-shell-tab-favicon'
import {
  livePageSnapshot,
  nextStickyPageSnapshot,
  type StickyPageSnapshot,
} from './browser-shell-page-attachment-state'
import { BROWSER_SHELL_MENTION_PATHS } from './browser-shell-mention-paths'
import { hostnameOrUrl } from './browser-shell-url-labels'
import { dismissedCurrentTabKey } from '../host/browser-shell-chat-host-reducer'

const PAGE_ATTACHMENT_ID_PREFIX = 'current-tab:'

export function pageAttachmentIdForConversation(
  conversationId: string,
  browserTabId?: number | null,
): string {
  return browserTabId == null
    ? `${PAGE_ATTACHMENT_ID_PREFIX}${conversationId}`
    : `${PAGE_ATTACHMENT_ID_PREFIX}${conversationId}:tab:${browserTabId}`
}

export function isPageAttachmentId(id: string): boolean {
  return id.startsWith(PAGE_ATTACHMENT_ID_PREFIX)
}

export function browserTabIdFromPageAttachmentId(id: string): number | null {
  if (!isPageAttachmentId(id)) return null
  const match = id.match(/:tab:(\d+)$/)
  if (!match) return null
  const tabId = Number(match[1])
  return Number.isFinite(tabId) ? tabId : null
}

export function isPageAttachmentEligibleUrl(rawUrl: string | undefined | null): boolean {
  const url = rawUrl?.trim()
  return Boolean(url)
}

export interface UseBrowserShellPageAttachmentArgs {
  conversationId: string | null | undefined
  browserTabId: number | null | undefined
  browserTabIds?: readonly number[]
}

export interface UseBrowserShellPageAttachmentResult {
  pageItem: ChatInputAttachmentItem | null
  pageItems: ChatInputAttachmentItem[]
  pageReferences: PageReferenceLike[]
  removeCurrentTabAttachment: (attachmentId?: string) => void
}

function dedupeTabIds(tabIds: readonly number[]): number[] {
  const out: number[] = []
  for (const tabId of tabIds) {
    if (!out.includes(tabId)) out.push(tabId)
  }
  return out
}

function pageItemForSnapshot(
  conversationId: string,
  displayedSource: StickyPageSnapshot,
): ChatInputAttachmentItem {
  const subtitle = hostnameOrUrl(displayedSource.url)
  const title = displayedSource.title?.trim() || subtitle || 'Page'

  return {
    id: pageAttachmentIdForConversation(conversationId, displayedSource.tabId),
    kind: 'page',
    countsForSubmit: false,
    title,
    subtitle,
    icon: (
      <BrowserShellTabFavicon
        favicon={displayedSource.favicon || undefined}
        imageClassName="h-6 w-6 rounded-md"
        fallbackClassName="h-6 w-6 text-blue-500"
      />
    ),
  }
}

export function pageReferenceForSnapshot(displayedSource: StickyPageSnapshot): PageReferenceLike {
  const subtitle = hostnameOrUrl(displayedSource.url)
  const label = displayedSource.title?.trim() || subtitle || 'Page'
  return {
    id: `tab:${displayedSource.tabId}`,
    path: BROWSER_SHELL_MENTION_PATHS.browserTab,
    label,
    url: displayedSource.url,
    ...(displayedSource.favicon ? { favicon: displayedSource.favicon } : {}),
  }
}

/**
 * Derive auto-attached visible page attachment items for the active browser
 * view. Each eligible visible page renders as a `kind: 'page'`
 * `PageReferenceCard` above the composer. Returns no cards when:
 *
 * - There is no active conversation,
 * - Every visible tab's card was dismissed for this conversation,
 * - A visible tab is missing or sits on an empty/browser-shell-only URL.
 *
 * Display data is sourced from the most recent fully-loaded snapshot so
 * navigations don't flash back to the placeholder favicon. The snapshot
 * updates only after the tab finishes loading the next page.
 */
export function useBrowserShellPageAttachment({
  conversationId,
  browserTabId,
  browserTabIds,
}: UseBrowserShellPageAttachmentArgs): UseBrowserShellPageAttachmentResult {
  const hostActions = useChatHostActions()
  const { dismissedCurrentTabByConversationId } = useChatHostState()
  const { tabs } = useTabsBar()

  const trackedBrowserTabIds = React.useMemo(
    () => dedupeTabIds(browserTabIds?.length ? browserTabIds : browserTabId == null ? [] : [browserTabId]),
    [browserTabId, browserTabIds],
  )
  const trackedTabs = React.useMemo(() => {
    if (trackedBrowserTabIds.length === 0) return []
    const tracked = new Set(trackedBrowserTabIds)
    const byId = new Map(tabs.map((tab) => [tab.tabId, tab]))
    return trackedBrowserTabIds
      .map((tabId) => byId.get(tabId) ?? null)
      .filter((tab): tab is NonNullable<typeof tab> => (
        Boolean(tab && tracked.has(tab.tabId) && isPageAttachmentEligibleUrl(tab.url))
      ))
  }, [tabs, trackedBrowserTabIds])

  const dismissedGroup = conversationId
    ? Boolean(dismissedCurrentTabByConversationId[conversationId])
    : false

  // Snapshot of each visible tab's last fully-loaded presentation. This keeps
  // page cards stable while navigation metadata arrives in partial updates.
  const [stickyByTabId, setStickyByTabId] = React.useState<Record<number, StickyPageSnapshot>>({})

  // Drop sticky snapshots for tabs no longer tracked by this browser view.
  React.useEffect(() => {
    const keep = new Set(trackedBrowserTabIds)
    setStickyByTabId((prev) => {
      let changed = false
      const next: Record<number, StickyPageSnapshot> = {}
      for (const [rawTabId, snapshot] of Object.entries(prev)) {
        const tabId = Number(rawTabId)
        if (!keep.has(tabId)) {
          changed = true
          continue
        }
        next[tabId] = snapshot
      }
      return changed ? next : prev
    })
  }, [trackedBrowserTabIds])

  // Refresh sticky snapshots. Gating logic, derived from runtime observation
  // (see debug logs from the merriam → reddit nav):
  //
  // - `tab.loading` is unreliable: it stays `false` through navigation, so
  //   we cannot use it as a "page settled" signal.
  // - When `tab.url` flips to a new page, `tab.title` and `tab.favicons`
  //   can still hold the *previous* page's values for one or more ticks.
  //   The renderer then emits the new page's title, and only later the
  //   new favicon (which can come from a CDN host such as `gstatic.com`
  //   or `redditstatic.com`, so favicon-host matching is NOT a workable
  //   freshness signal).
  // - The reliable freshness signal is `title` differing from the previous
  //   sticky's title: once we see a different title, the new page has
  //   emitted at least one of its own metadata updates.
  React.useEffect(() => {
    if (trackedTabs.length === 0) return
    setStickyByTabId((prev) => {
      let next = prev
      for (const tab of trackedTabs) {
        const current = prev[tab.tabId] ?? null
        const snapshot = nextStickyPageSnapshot(current, tab)
        if (snapshot === current) continue
        next = next === prev ? { ...prev } : next
        if (snapshot) next[tab.tabId] = snapshot
        else delete next[tab.tabId]
      }
      return next
    })
  }, [trackedTabs])

  // Single source of truth for what the cards are currently displaying.
  const displayedSources = React.useMemo<StickyPageSnapshot[]>(() => {
    if (!conversationId) return []
    if (dismissedGroup) return []
    return trackedTabs.flatMap((tab) => {
      if (dismissedCurrentTabByConversationId[dismissedCurrentTabKey(conversationId, tab.tabId)]) return []
      return [stickyByTabId[tab.tabId] ?? livePageSnapshot(tab)]
    })
  }, [conversationId, dismissedCurrentTabByConversationId, dismissedGroup, stickyByTabId, trackedTabs])

  const pageItems = React.useMemo<ChatInputAttachmentItem[]>(() => {
    if (!conversationId) return []
    return displayedSources.map((source) => pageItemForSnapshot(conversationId, source))
  }, [conversationId, displayedSources])
  const pageItem = pageItems[0] ?? null
  const pageReferences = React.useMemo<PageReferenceLike[]>(
    () => displayedSources.map(pageReferenceForSnapshot),
    [displayedSources],
  )

  const removeCurrentTabAttachment = React.useCallback((attachmentId?: string) => {
    if (!conversationId) return
    const tabId = attachmentId ? browserTabIdFromPageAttachmentId(attachmentId) : undefined
    hostActions.dismissCurrentTabAttachment(conversationId, tabId)
  }, [conversationId, hostActions])

  // Publish what the primary card is showing to the chat host so the outbound
  // request payload's `currentBrowserTab` matches the visible card 1:1. When
  // hidden, publish `null` so the host falls back to normal behavior.
  const publishedSource = React.useMemo(() => {
    if (displayedSources.length === 0) return null
    return displayedSources.find((source) => source.tabId === browserTabId) ?? displayedSources[0] ?? null
  }, [browserTabId, displayedSources])
  const publishedTabId = publishedSource?.tabId
  const publishedUrl = publishedSource?.url
  const publishedTitle = publishedSource?.title
  const publishedFavicon = publishedSource?.favicon
  React.useEffect(() => {
    if (!conversationId) return
    if (publishedTabId != null && publishedUrl && publishedTitle) {
      hostActions.setDisplayedCurrentTab(conversationId, {
        tabId: String(publishedTabId),
        url: publishedUrl,
        title: publishedTitle,
        ...(publishedFavicon ? { favicon: publishedFavicon } : {}),
      })
    } else {
      hostActions.setDisplayedCurrentTab(conversationId, null)
    }
  }, [conversationId, publishedFavicon, publishedTabId, publishedUrl, publishedTitle, hostActions])

  return { pageItem, pageItems, pageReferences, removeCurrentTabAttachment }
}
