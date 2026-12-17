import { app, webContents, type BrowserWindow, type WebContents } from 'electron'
import type { EventEmitter } from 'node:events'
import { onWindowClosed } from './window-lifetime'
import type { BrowserShellOpenPagePopupWindowRequest, BrowserShellOpenPagePopupWindowResponse } from '@shared/tabs/page-popup'

type NativeWindow = BrowserWindow & { getBrowserTab(id: number): unknown }
type OpenDestination = (request: BrowserShellOpenPagePopupWindowRequest) => BrowserShellOpenPagePopupWindowResponse
type NativeDetails = { disposition: string; windowFeatures?: BrowserShellOpenPagePopupWindowRequest['windowFeatures'] }
const windows = new Map<NativeWindow, OpenDestination>()
const observed = new WeakSet<WebContents>()
let installed = false

const defaultDeps = {
  getAllWebContents: (): WebContents[] => webContents.getAllWebContents(),
  onWebContentsCreated: (listener: (contents: WebContents) => void): void => {
    app.on('web-contents-created', (_event, contents) => listener(contents))
  },
}

/** What routing observes outside this file. The app uses the defaults; a test passes its own. */
export type NativePopupRoutingDeps = typeof defaultDeps

function observe(contents: WebContents): void {
  if (observed.has(contents)) return
  observed.add(contents)
  const events: EventEmitter = contents
  events.on('new-window', (_event: unknown, url: string, _gesture: string, id: number, details?: NativeDetails) => {
    if (!Number.isSafeInteger(id) || id <= 0 || !details
      || (details.disposition !== 'new-window' && details.disposition !== 'popup')) return
    // Resolve current native ownership at delivery, not the window in which a
    // renderer handle first appeared. Transfers preserve the same guest id.
    for (const [window, open] of windows) {
      if (window.isDestroyed() || !window.getBrowserTab(contents.id)) continue
      try {
        const result = open({ webContentsId: id, sourceTabId: contents.id, url,
          presentation: details.disposition === 'popup' ? 'page-popup' : 'browser-window',
          windowFeatures: details.windowFeatures })
        if (!result.opened) console.error('[browser-runtime] Native popup adoption failed', result.error)
      } catch (error) {
        console.error('[browser-runtime] Native popup adoption failed', error)
      }
      // This callback must promote synchronously. The fork suppresses the
      // legacy renderer handoff only when native promotion actually succeeded.
      return
    }
  })
}

/** Install after native agent observation so ownership is copied before adoption. */
export function registerNativePopupWindowRouting(
  window: NativeWindow,
  open: OpenDestination,
  deps: NativePopupRoutingDeps = defaultDeps,
): () => void {
  if (!installed) {
    installed = true
    deps.onWebContentsCreated(observe)
    for (const contents of deps.getAllWebContents()) observe(contents)
  }
  windows.set(window, open)
  let offClosed = () => {}
  const dispose = () => {
    windows.delete(window)
    offClosed()
  }
  offClosed = onWindowClosed(window, dispose)
  return dispose
}
