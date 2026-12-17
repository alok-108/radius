import {
  app,
  BrowserWindow,
  ipcMain,
  type WebContents,
  webContents,
} from 'electron'

import {
  BrowserSurfacePopupHost,
  type BrowserSurfacePopupDimensions,
} from '@main/features/browser-surfaces/browser-surface-popup'
import { resolvePrintPreviewOwnerTabId } from './print-preview-owner'
import {
  PRINT_PREVIEW_CLOSE_SURFACE_CHANNEL,
  PRINT_PREVIEW_SHOW_SURFACE_CHANNEL,
  type PrintPreviewBrowserSurface,
  type PrintPreviewCloseSurfaceRequest,
  type PrintPreviewShowSurfaceRequest,
  type PrintPreviewShowSurfaceResponse,
} from '@shared/print/contracts'

type PrintPreviewSurfaceClosedReason =
  | 'blur'
  | 'dismissed'
  | 'load-failed'
  | 'owner-window-closed'
  | 'replaced'

type PrintPreviewSurfaceMetadata = {
  ownerTabId?: number
  previewBrowserTabId?: number
  previewWebContentsId: number
}

type BrowserTabWithWebContents = {
  active?: boolean
  browserSurfaceHosted?: boolean
  id?: number
  openerTabId?: number
  url?: string
  webContents?: WebContents | null
}

type BrowserWindowWithBrowserTabs = BrowserWindow & {
  closeBrowserTab?: (tabId: number) => boolean
  getBrowserTab?: (tabId: number) => BrowserTabWithWebContents | null
  setBrowserTabSurfaceHosted?: (tabId: number, surfaceHosted: boolean) => boolean
}

const PRINT_PREVIEW_SURFACE_URL = 'chrome://print/' as const

const PRINT_PREVIEW_CLOSE_REASONS = {
  blur: 'blur',
  dismissed: 'dismissed',
  loadFailed: 'load-failed',
  ownerWindowClosed: 'owner-window-closed',
  replaced: 'replaced',
} satisfies {
  blur: PrintPreviewSurfaceClosedReason
  dismissed: PrintPreviewSurfaceClosedReason
  loadFailed: PrintPreviewSurfaceClosedReason
  ownerWindowClosed: PrintPreviewSurfaceClosedReason
  replaced: PrintPreviewSurfaceClosedReason
}

const DEFAULT_PRINT_PREVIEW_SURFACE = {
  type: 'print-preview',
  url: PRINT_PREVIEW_SURFACE_URL,
  anchorHint: 'print-button',
  defaultWidth: 1000,
  defaultHeight: 720,
  minWidth: 720,
  minHeight: 520,
  maxWidth: 1280,
  maxHeight: 920,
  focusMode: 'dialog',
  closeOnBlur: false,
  closeOnEscape: true,
} satisfies Omit<PrintPreviewBrowserSurface, 'ownerTabId' | 'ownerWindowId'>

function integerFromUnknown(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.floor(value)
}

function dimensionOrDefault(
  value: unknown,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const number = typeof value === 'number' && Number.isFinite(value) ? value : fallback
  return Math.max(minimum, Math.min(maximum, Math.round(number)))
}

function normalizePrintPreviewSurface(
  rawSurface: unknown,
  ownerWindowId: number,
  ownerTabId?: number,
): PrintPreviewBrowserSurface {
  const record = rawSurface && typeof rawSurface === 'object'
    ? rawSurface as Record<string, unknown>
    : {}
  const minWidth = dimensionOrDefault(
    record.minWidth,
    DEFAULT_PRINT_PREVIEW_SURFACE.minWidth,
    DEFAULT_PRINT_PREVIEW_SURFACE.minWidth,
    DEFAULT_PRINT_PREVIEW_SURFACE.maxWidth,
  )
  const minHeight = dimensionOrDefault(
    record.minHeight,
    DEFAULT_PRINT_PREVIEW_SURFACE.minHeight,
    DEFAULT_PRINT_PREVIEW_SURFACE.minHeight,
    DEFAULT_PRINT_PREVIEW_SURFACE.maxHeight,
  )
  const maxWidth = dimensionOrDefault(
    record.maxWidth,
    DEFAULT_PRINT_PREVIEW_SURFACE.maxWidth,
    minWidth,
    DEFAULT_PRINT_PREVIEW_SURFACE.maxWidth,
  )
  const maxHeight = dimensionOrDefault(
    record.maxHeight,
    DEFAULT_PRINT_PREVIEW_SURFACE.maxHeight,
    minHeight,
    DEFAULT_PRINT_PREVIEW_SURFACE.maxHeight,
  )

  return {
    type: 'print-preview',
    url: PRINT_PREVIEW_SURFACE_URL,
    anchorHint: 'print-button',
    ownerWindowId,
    ...(ownerTabId !== undefined ? { ownerTabId } : {}),
    defaultWidth: dimensionOrDefault(
      record.defaultWidth,
      DEFAULT_PRINT_PREVIEW_SURFACE.defaultWidth,
      minWidth,
      maxWidth,
    ),
    defaultHeight: dimensionOrDefault(
      record.defaultHeight,
      DEFAULT_PRINT_PREVIEW_SURFACE.defaultHeight,
      minHeight,
      maxHeight,
    ),
    minWidth,
    minHeight,
    maxWidth,
    maxHeight,
    focusMode: 'dialog',
    closeOnBlur: false,
    closeOnEscape: true,
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function getBrowserTabWebContents(
  ownerWindow: BrowserWindow,
  browserTabId?: number,
): WebContents | null {
  if (!browserTabId || browserTabId < 1) return null
  const tab = (ownerWindow as BrowserWindowWithBrowserTabs).getBrowserTab?.(browserTabId)
  const tabWebContents = tab?.webContents
  if (!tabWebContents || tabWebContents.isDestroyed()) return null
  return tabWebContents
}

const PRINT_PREVIEW_APP_REMOVAL_WATCHER_SCRIPT = `(() => {
  const key = '__browserShellPrintPreviewAppRemovalWatcher';
  if (window[key]) return window[key];
  window[key] = new Promise((resolve) => {
    const hasPrintPreviewApp = () => Boolean(document.querySelector('print-preview-app'));
    let sawPrintPreviewApp = hasPrintPreviewApp();
    const observer = new MutationObserver(() => {
      if (!sawPrintPreviewApp) {
        sawPrintPreviewApp = hasPrintPreviewApp();
        return;
      }
      if (hasPrintPreviewApp()) return;
      observer.disconnect();
      resolve('removed');
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
  });
  return window[key];
})()`

const defaultDeps = { BrowserSurfacePopupHost, BrowserWindow }

/** What the handlers call outside this file. The app uses the defaults; a test passes its own. */
export type PrintPreviewSurfaceDeps = typeof defaultDeps

export function registerPrintPreviewSurfaceHandlers(deps: PrintPreviewSurfaceDeps = defaultDeps): void {
  const { BrowserSurfacePopupHost, BrowserWindow } = deps
  const hostedPreviewWebContentsIds = new Set<number>()
  const popupHost = new BrowserSurfacePopupHost<
    PrintPreviewSurfaceMetadata,
    PrintPreviewSurfaceClosedReason
  >({
    onClosed: (entry) => {
      hostedPreviewWebContentsIds.delete(entry.metadata.previewWebContentsId)
      const previewBrowserTabId = entry.metadata.previewBrowserTabId
      if (previewBrowserTabId === undefined || entry.ownerWindow.isDestroyed()) return
      const closed = (entry.ownerWindow as BrowserWindowWithBrowserTabs)
        .closeBrowserTab?.(previewBrowserTabId) === true
      if (!closed) {
        console.warn(
          '[browser-shell] print preview BrowserSurface could not close native tab',
          JSON.stringify({
            previewBrowserTabId,
            previewWebContentsId: entry.metadata.previewWebContentsId,
          }),
        )
      }
    },
    onLoadFailed: (entry, details) => {
      console.warn(
        '[browser-shell] print preview BrowserSurface failed to load',
        JSON.stringify({
          previewWebContentsId: entry.metadata.previewWebContentsId,
          errorCode: details.errorCode,
          errorDescription: details.errorDescription,
          validatedURL: details.validatedURL,
        }),
      )
    },
  })

  const closePrintPreviewSurfaceForTab = (
    ownerWindow: BrowserWindow,
    previewWebContentsId?: number,
    previewBrowserTabId?: number,
  ): boolean => {
    return popupHost.closeForOwner(
      ownerWindow,
      'dismissed',
      (entry) => (
        (previewWebContentsId === undefined && previewBrowserTabId === undefined) ||
        entry.metadata.previewWebContentsId === previewWebContentsId ||
        entry.metadata.previewBrowserTabId === previewBrowserTabId
      ),
    )
  }

  const watchPrintPreviewAppRemoval = (
    ownerWindow: BrowserWindow,
    previewWebContents: WebContents,
    previewBrowserTabId?: number,
  ): void => {
    const previewWebContentsId = previewWebContents.id
    void previewWebContents.executeJavaScript(
      PRINT_PREVIEW_APP_REMOVAL_WATCHER_SCRIPT,
      true,
    ).then((result) => {
      if (result !== 'removed' || ownerWindow.isDestroyed()) return
      closePrintPreviewSurfaceForTab(
        ownerWindow,
        previewWebContentsId,
        previewBrowserTabId,
      )
    }).catch(() => {
      // The hosted preview may already be destroyed when the surface closes.
    })
  }

  const showPrintPreviewSurfaceForTab = async (
    ownerWindow: BrowserWindow,
    previewWebContents: WebContents,
    previewBrowserTabId?: number,
    ownerTabId?: number,
    rawSurface?: unknown,
    nativePreviewCreated = false,
  ): Promise<PrintPreviewShowSurfaceResponse> => {
    const previewWebContentsId = previewWebContents.id
    if (hostedPreviewWebContentsIds.has(previewWebContentsId)) {
      return {
        success: true,
        browserSurface: normalizePrintPreviewSurface(rawSurface, ownerWindow.id, ownerTabId),
      }
    }
    if (previewWebContents.isDestroyed()) {
      return { success: false, error: 'Print preview WebContents is not available.' }
    }
    if (!nativePreviewCreated && !previewWebContents.getURL().startsWith('chrome://print')) {
      return { success: false, error: 'WebContents is not a print preview surface.' }
    }

    hostedPreviewWebContentsIds.add(previewWebContentsId)
    const browserSurface = normalizePrintPreviewSurface(
      rawSurface,
      ownerWindow.id,
      ownerTabId,
    )
    const dimensions: BrowserSurfacePopupDimensions = browserSurface

    let surfaceHosted = false
    try {
      if (previewBrowserTabId !== undefined) {
        // Claim the preview before creating its popup view. The browser tab
        // viewport can otherwise bind during popupHost.show() and move the
        // shared native view back into the owner window.
        surfaceHosted = (ownerWindow as BrowserWindowWithBrowserTabs)
          .setBrowserTabSurfaceHosted?.(previewBrowserTabId, true) === true
        if (!surfaceHosted) {
          console.warn(
            '[browser-shell] print preview BrowserSurface could not hide native tab',
            JSON.stringify({ previewBrowserTabId, previewWebContentsId }),
          )
        }
      }
      const result = await popupHost.show({
        ownerWindow,
        browserSession: previewWebContents.session,
        url: browserSurface.url,
        title: 'Print',
        anchorRect: { x: 0, y: 0, width: ownerWindow.getContentBounds().width, height: 0 },
        hostedWebContents: previewWebContents,
        dimensions,
        placement: 'center',
        modal: true,
        frame: true,
        resizable: true,
        destroyHostedWebContentsOnClose: true,
        metadata: {
          ...(ownerTabId !== undefined ? { ownerTabId } : {}),
          ...(previewBrowserTabId !== undefined ? { previewBrowserTabId } : {}),
          previewWebContentsId,
        },
        closeReasons: PRINT_PREVIEW_CLOSE_REASONS,
      })
      if (!result.success) {
        hostedPreviewWebContentsIds.delete(previewWebContentsId)
        if (surfaceHosted && previewBrowserTabId !== undefined && !previewWebContents.isDestroyed()) {
          if (nativePreviewCreated) {
            (ownerWindow as BrowserWindowWithBrowserTabs).closeBrowserTab?.(previewBrowserTabId)
          } else {
            (ownerWindow as BrowserWindowWithBrowserTabs)
              .setBrowserTabSurfaceHosted?.(previewBrowserTabId, false)
          }
        }
      }
      if (result.success) {
        watchPrintPreviewAppRemoval(ownerWindow, previewWebContents, previewBrowserTabId)
      }
      return {
        success: result.success,
        browserSurface,
        ...(result.error ? { error: result.error } : {}),
      }
    } catch (error) {
      hostedPreviewWebContentsIds.delete(previewWebContentsId)
      if (surfaceHosted && previewBrowserTabId !== undefined && !previewWebContents.isDestroyed()) {
        if (nativePreviewCreated) {
          (ownerWindow as BrowserWindowWithBrowserTabs).closeBrowserTab?.(previewBrowserTabId)
        } else {
          (ownerWindow as BrowserWindowWithBrowserTabs)
            .setBrowserTabSurfaceHosted?.(previewBrowserTabId, false)
        }
      }
      console.error('[browser-shell] print preview BrowserSurface failed', error)
      return { success: false, browserSurface, error: errorMessage(error) }
    }
  }

  const maybeHostNativePrintPreviewTab = (
    ownerWindow: BrowserWindow,
    rawTab: BrowserTabWithWebContents | null | undefined,
  ): void => {
    if (!rawTab || ownerWindow.isDestroyed()) return
    const previewBrowserTabId = integerFromUnknown(rawTab.id)
    const previewWebContents = rawTab.webContents ??
      (previewBrowserTabId !== undefined ? webContents.fromId(previewBrowserTabId) : null)
    if (!previewWebContents || previewWebContents.isDestroyed()) return
    const previewUrl = rawTab.url || previewWebContents.getURL()
    if (!previewUrl.startsWith('chrome://print')) return

    const tabs = (ownerWindow as BrowserWindowWithBrowserTabs).getBrowserTabs?.() ?? []
    const ownerTabId = resolvePrintPreviewOwnerTabId({
      openerTabId: rawTab.openerTabId,
      previewBrowserTabId,
      previewWebContentsId: previewWebContents.id,
      tabs: tabs.map((tab) => ({
        active: tab.active,
        destroyed: !tab.webContents || tab.webContents.isDestroyed(),
        id: tab.id,
        url: tab.url || tab.webContents?.getURL(),
        webContentsId: tab.webContents?.id,
      })),
    })

    void showPrintPreviewSurfaceForTab(
      ownerWindow,
      previewWebContents,
      previewBrowserTabId,
      ownerTabId,
    )
  }

  const observedWindows = new WeakSet<BrowserWindow>()
  const observeWindowPrintPreviewTabs = (ownerWindow: BrowserWindow): void => {
    if (observedWindows.has(ownerWindow)) return
    observedWindows.add(ownerWindow)
    const ownerWebContents = ownerWindow.webContents
    const onTabEvent = (_event: Electron.Event, tab: BrowserTabWithWebContents) => {
      maybeHostNativePrintPreviewTab(ownerWindow, tab)
    }
    const onPreviewCreated = (
      event: Electron.Event,
      previewBrowserTabId: number,
      previewWebContents: WebContents,
      ownerTabId: number,
    ) => {
      // The fork offers the preview before navigation and tab publication.
      // Claim it synchronously so the page stays active throughout printing.
      event.preventDefault()
      void showPrintPreviewSurfaceForTab(
        ownerWindow, previewWebContents, previewBrowserTabId, ownerTabId,
        undefined, true,
      )
    }
    ownerWebContents.on('print-preview-created', onPreviewCreated)
    ownerWindow.on('browser-tab-created', onTabEvent)
    ownerWindow.on('browser-tab-navigated', onTabEvent)
    ownerWindow.on('browser-tab-updated', onTabEvent)
    ownerWindow.once('closed', () => {
      ownerWebContents.off('print-preview-created', onPreviewCreated)
      ownerWindow.off('browser-tab-created', onTabEvent)
      ownerWindow.off('browser-tab-navigated', onTabEvent)
      ownerWindow.off('browser-tab-updated', onTabEvent)
    })
    for (const tab of (ownerWindow as BrowserWindowWithBrowserTabs).getBrowserTabs?.() ?? []) {
      maybeHostNativePrintPreviewTab(ownerWindow, tab)
    }
  }

  for (const ownerWindow of BrowserWindow.getAllWindows()) {
    observeWindowPrintPreviewTabs(ownerWindow)
  }
  app.on('browser-window-created', (_event, ownerWindow) => {
    observeWindowPrintPreviewTabs(ownerWindow)
  })

  ipcMain.handle(
    PRINT_PREVIEW_SHOW_SURFACE_CHANNEL,
    async (
      event,
      request: PrintPreviewShowSurfaceRequest,
    ): Promise<PrintPreviewShowSurfaceResponse> => {
      const ownerWindow = BrowserWindow.fromWebContents(event.sender)
      if (!ownerWindow || ownerWindow.isDestroyed()) {
        return { success: false, error: 'No owner window for print preview surface.' }
      }

      const previewWebContentsId = integerFromUnknown(request?.previewWebContentsId)
      if (!previewWebContentsId || previewWebContentsId < 1) {
        return { success: false, error: 'Missing print preview WebContents id.' }
      }

      const previewBrowserTabId = integerFromUnknown(request?.previewBrowserTabId)
      const previewWebContents =
        getBrowserTabWebContents(ownerWindow, previewBrowserTabId) ??
        webContents.fromId(previewWebContentsId)
      if (!previewWebContents || previewWebContents.isDestroyed()) {
        return { success: false, error: 'Print preview WebContents is not available.' }
      }
      if (!previewWebContents.getURL().startsWith('chrome://print')) {
        return { success: false, error: 'WebContents is not a print preview surface.' }
      }

      const ownerTabId = integerFromUnknown(request?.ownerTabId)
      return showPrintPreviewSurfaceForTab(
        ownerWindow,
        previewWebContents,
        previewBrowserTabId,
        ownerTabId,
        request?.browserSurface,
      )
    },
  )

  ipcMain.handle(
    PRINT_PREVIEW_CLOSE_SURFACE_CHANNEL,
    (event, request: PrintPreviewCloseSurfaceRequest = {}): boolean => {
      const ownerWindow = BrowserWindow.fromWebContents(event.sender)
      const previewWebContentsId = integerFromUnknown(request?.previewWebContentsId)
      const previewBrowserTabId = integerFromUnknown(request?.previewBrowserTabId)
      const closed = closePrintPreviewSurfaceForTab(
        ownerWindow,
        previewWebContentsId,
        previewBrowserTabId,
      )
      return closed
    },
  )
}
