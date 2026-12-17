import { closeMainWindowTabPeers } from '@renderer/browser-runtime/window-session'

/**
 * What a window does when its tab projection changes. A managed window's
 * last-tab disposition belongs to main: a transient empty projection (during
 * tear-out, restore or a cross-window move) must never close it from the
 * renderer, or every tab it was about to receive is lost. A standalone window
 * that asked to close on its last tab closes only once it has had a tab.
 */
export function emptyProjectionWindowAction(input: {
  mainOwned: boolean
  closeWindowOnLastTab: boolean
  tabCount: number
  hadTabs: boolean
}): 'close-window' | 'remember-tabs' | 'none' {
  if (input.mainOwned || !input.closeWindowOnLastTab) return 'none'
  if (input.tabCount > 0) return 'remember-tabs'
  return input.hadTabs ? 'close-window' : 'none'
}

export interface RendererTabPeerCloseService {
  closeOtherTabs: (tabId: number) => Promise<void>
  closeTabsToRight: (tabId: number) => Promise<void>
}

/**
 * Close the tabs beside `tabId`. A managed window sends main one intent and
 * nothing else: a renderer close or selection repair would race main and can
 * leave the wrong tab selected. Other windows use the renderer close service.
 */
export function closeTabPeers(
  tabId: number,
  mode: 'other' | 'right',
  options: { mainOwned: boolean; renderer: RendererTabPeerCloseService },
): Promise<void> {
  if (options.mainOwned) return closeMainWindowTabPeers(tabId, mode)
  return mode === 'other'
    ? options.renderer.closeOtherTabs(tabId)
    : options.renderer.closeTabsToRight(tabId)
}
