import { BrowserWindow, ipcMain, type WebContents } from 'electron'

import { isFocusModeTabsOverlayEnabled } from '@main/features/settings/feature-gates'
import { getNativeSidebarOverlayBridge } from '@main/features/sidebar/native-sidebar-overlay-bridge'
import {
  SIDEBAR_OVERLAY_HIDE_CHANNEL,
  SIDEBAR_OVERLAY_INTENT_EVENT,
  SIDEBAR_OVERLAY_SHOW_CHANNEL,
  type SidebarOverlayIntentEvent,
  type SidebarOverlayShowRequest,
} from '@shared/sidebar-overlay/contracts'

function sanitizeRequest(request: SidebarOverlayShowRequest): SidebarOverlayShowRequest {
  return {
    promptId: String(request?.promptId ?? ''),
    activeTabId:
      typeof request?.activeTabId === 'number' && Number.isFinite(request.activeTabId)
        ? request.activeTabId
        : null,
    profileName:
      typeof request?.profileName === 'string' && request.profileName.length > 0
        ? request.profileName
        : null,
    openTabSearch: Boolean(request?.openTabSearch),
    width:
      typeof request?.width === 'number' && Number.isFinite(request.width)
        ? Math.max(180, Math.min(420, Math.round(request.width)))
        : 220,
    tabs: Array.isArray(request?.tabs)
      ? request.tabs.map((tab) => ({
          tabId: Number(tab?.tabId) || 0,
          title: String(tab?.title ?? ''),
          url: String(tab?.url ?? ''),
          faviconDataUri:
            typeof tab?.faviconDataUri === 'string' ? tab.faviconDataUri : null,
          active: Boolean(tab?.active),
          split: Boolean(tab?.split),
          leaves: Array.isArray(tab?.leaves)
            ? tab.leaves.map((leaf) => ({
                cellId:
                  typeof leaf?.cellId === 'string' && leaf.cellId.length > 0
                    ? leaf.cellId
                    : null,
                tabId: Number(leaf?.tabId) || 0,
                title: String(leaf?.title ?? ''),
                url: String(leaf?.url ?? ''),
                faviconDataUri:
                  typeof leaf?.faviconDataUri === 'string' ? leaf.faviconDataUri : null,
                active: Boolean(leaf?.active),
              }))
            : undefined,
        }))
      : [],
  }
}

const defaultDeps = {
  getNativeSidebarOverlayBridge,
  isFocusModeTabsOverlayEnabled,
  windowFromWebContents: (contents: WebContents) => BrowserWindow.fromWebContents(contents),
}

/** What the handlers call outside this file. The app uses the defaults; a test passes its own. */
export type SidebarOverlayDeps = typeof defaultDeps

export function registerSidebarOverlayHandlers(deps: SidebarOverlayDeps = defaultDeps): void {
  const { getNativeSidebarOverlayBridge, isFocusModeTabsOverlayEnabled, windowFromWebContents } = deps
  const bridge = getNativeSidebarOverlayBridge()

  ipcMain.handle(
    SIDEBAR_OVERLAY_SHOW_CHANNEL,
    (event, rawRequest: SidebarOverlayShowRequest): boolean => {
      const sourceWindow = windowFromWebContents(event.sender)
      if (!sourceWindow || sourceWindow.isDestroyed()) return false
      if (!isFocusModeTabsOverlayEnabled()) return false

      const request = sanitizeRequest(rawRequest)
      if (!bridge.isAvailable()) return false
      return bridge.showSidebarOverlay(
        request.promptId,
        sourceWindow.getNativeWindowHandle(),
        request,
        (intent) => {
          if (event.sender.isDestroyed()) return
          const payload: SidebarOverlayIntentEvent = {
            promptId: request.promptId,
            action: intent.action,
            tabId: intent.tabId,
            screenX: intent.screenX,
            screenY: intent.screenY,
            width: intent.width,
            height: intent.height,
            phase: intent.phase,
            targetIndex: intent.targetIndex,
            pointer: intent.pointer,
            tabRect: intent.tabRect,
            stripRect: intent.stripRect,
            releasedOutside: intent.releasedOutside,
            tabBarRect: intent.tabBarRect,
            slots: intent.slots,
          }
          event.sender.send(SIDEBAR_OVERLAY_INTENT_EVENT, payload)
        },
      )
    },
  )

  ipcMain.handle(SIDEBAR_OVERLAY_HIDE_CHANNEL, (_event, promptId: string): boolean => {
    return bridge.isAvailable()
      ? bridge.hideSidebarOverlay(String(promptId ?? ''))
      : false
  })
}
