import {
  BrowserWindow,
  screen,
  WebContentsView,
  type BrowserWindowConstructorOptions,
  type Display,
  type Rectangle,
  type Session,
  type WebContents,
} from 'electron'

import type { BrowserShellBrowserSurface } from '@shared/browser-surfaces/contracts'

const DEFAULT_POPUP_WIDTH = 360
const DEFAULT_POPUP_HEIGHT = 420
const MIN_POPUP_WIDTH = 160
const MIN_POPUP_HEIGHT = 120
const MAX_POPUP_WIDTH = 800
const MAX_POPUP_HEIGHT = 700
const POPUP_ANCHOR_GAP = 6
const POPUP_WINDOW_TRANSACTION_DELAY_MS = 50
const POPUP_CONTENT_AUTOSIZE_REMEASURE_DELAYS_MS = [100, 250, 500]

const defaultDeps = {
  createWindow: (options: BrowserWindowConstructorOptions): BrowserWindow => new BrowserWindow(options),
  getDisplayMatching: (bounds: Rectangle): Display => screen.getDisplayMatching(bounds),
}

/** What the popup host reaches in Electron outside this file. The app uses the defaults; a test passes its own. */
export type BrowserSurfacePopupDeps = typeof defaultDeps

export interface BrowserSurfacePopupAnchorRect {
  x: number
  y: number
  width: number
  height: number
}

export type BrowserSurfacePopupPlacement = 'below' | 'left' | 'center'

export interface BrowserSurfacePopupDimensions {
  defaultWidth?: number
  defaultHeight?: number
  minWidth?: number
  minHeight?: number
  maxWidth?: number
  maxHeight?: number
}

export interface BrowserSurfacePopupCloseReasons<Reason extends string> {
  blur: Reason
  dismissed: Reason
  loadFailed: Reason
  ownerWindowClosed: Reason
  replaced: Reason
}

export interface BrowserSurfacePopupEntry<Metadata, Reason extends string> {
  ownerWindow: BrowserWindow
  popupWindow: BrowserWindow
  hostedWebContents?: WebContents
  hostedView?: WebContentsView
  url: string
  metadata: Metadata
  closed: boolean
  destroyHostedWebContentsOnClose: boolean
  cleanup: () => void
  close: (reason: Reason) => void
}

export interface BrowserSurfacePopupHostOptions<Metadata, Reason extends string> {
  registerAuxiliaryWindow?: (
    popupWindow: BrowserWindow,
    ownerWindow: BrowserWindow,
  ) => (() => void) | void
  onClosed?: (entry: BrowserSurfacePopupEntry<Metadata, Reason>, reason: Reason) => void
  onLoadFailed?: (
    entry: BrowserSurfacePopupEntry<Metadata, Reason>,
    details: {
      errorCode: number
      errorDescription: string
      validatedURL: string
    },
  ) => void
}

export interface BrowserSurfacePopupShowOptions<Metadata, Reason extends string> {
  ownerWindow: BrowserWindow
  browserSession: Session
  url: string
  title: string
  anchorRect: BrowserSurfacePopupAnchorRect
  hostedWebContents?: WebContents
  requestedWidth?: number | null
  requestedHeight?: number | null
  autoSize?: boolean
  dimensions?: BrowserSurfacePopupDimensions
  placement?: BrowserSurfacePopupPlacement
  modal?: boolean
  frame?: boolean
  backgroundColor?: string
  paintWhenInitiallyHidden?: boolean
  focusOnShow?: boolean
  closeOnBlur?: boolean
  lockTitle?: boolean
  resizable?: boolean
  destroyHostedWebContentsOnClose?: boolean
  metadata: Metadata
  browserSurface?: BrowserShellBrowserSurface | null
  closeReasons: BrowserSurfacePopupCloseReasons<Reason>
  beforeLoad?: (popupWindow: BrowserWindow) => void
}

export interface BrowserSurfacePopupShowResult {
  success: boolean
  error?: string
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function requestedPopupDimension(
  value: unknown,
  minimum: number,
  maximum: number,
): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.round(clamp(value, minimum, maximum))
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

type BrowserWindowWithBrowserSurfaceOwner = BrowserWindow & {
  setBrowserSurfaceOwnerWindowId?: (ownerWindowId: number) => boolean
}

type ExtensionPopupWebContents = WebContents & {
  isExtensionPopup?: () => boolean
  on(event: 'content-size-changed', listener: (event: Electron.Event, size: Electron.Size) => void): WebContents
  off(event: 'content-size-changed', listener: (event: Electron.Event, size: Electron.Size) => void): WebContents
}

function browserSurfaceOwnerWindowId(
  browserSurface: BrowserShellBrowserSurface | null | undefined,
): number | undefined {
  const ownerWindowId = browserSurface?.ownerWindowId
  return typeof ownerWindowId === 'number' &&
    Number.isFinite(ownerWindowId) &&
    ownerWindowId > 0
    ? ownerWindowId
    : undefined
}

function waitForPopupWindowTransaction(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, POPUP_WINDOW_TRANSACTION_DELAY_MS)
  })
}

function closeBrowserSurfacePopupWindowSoon(popupWindow: BrowserWindow): void {
  setTimeout(() => {
    if (popupWindow.isDestroyed()) {
      return
    }
    popupWindow.webContents.close({ waitForBeforeUnload: false })
  }, 0)
}

async function measurePopupContentSize(webContents: WebContents): Promise<{
  width: number
  height: number
} | null> {
  if (webContents.isDestroyed()) return null

  try {
    const result = await webContents.executeJavaScript(`
      (() => {
        const ignoredTags = new Set(['SCRIPT', 'STYLE', 'LINK', 'META', 'TITLE', 'TEMPLATE']);
        const body = document.body;
        const doc = document.documentElement;
        let sawContent = false;
        let minLeft = 0;
        let minTop = 0;
        let maxRight = 0;
        let maxBottom = 0;
        let clipLeft = -Infinity;
        let clipTop = -Infinity;
        let clipRight = Infinity;
        let clipBottom = Infinity;

        const addRootClip = (element) => {
          if (!element) return;
          const style = window.getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          if (rect.width > 0 && ['hidden', 'clip'].includes(style.overflowX)) {
            clipLeft = Math.max(clipLeft, rect.left);
            clipRight = Math.min(clipRight, rect.right);
          }
          if (rect.height > 0 && ['hidden', 'clip'].includes(style.overflowY)) {
            clipTop = Math.max(clipTop, rect.top);
            clipBottom = Math.min(clipBottom, rect.bottom);
          }
        };
        addRootClip(doc);
        addRootClip(body);

        const includeRect = (rect) => {
          if (!rect || (!rect.width && !rect.height)) return;
          const left = Math.max(rect.left, clipLeft);
          const top = Math.max(rect.top, clipTop);
          const right = Math.min(rect.right, clipRight);
          const bottom = Math.min(rect.bottom, clipBottom);
          if (right <= left || bottom <= top) return;
          sawContent = true;
          minLeft = Math.min(minLeft, left);
          minTop = Math.min(minTop, top);
          maxRight = Math.max(maxRight, right);
          maxBottom = Math.max(maxBottom, bottom);
        };

        if (body) {
          for (const element of body.querySelectorAll('*')) {
            if (ignoredTags.has(element.tagName)) continue;
            const style = window.getComputedStyle(element);
            if (
              style.display === 'none' ||
              style.visibility === 'hidden' ||
              style.visibility === 'collapse'
            ) continue;
            for (const rect of element.getClientRects()) {
              includeRect(rect);
            }
          }
        }

        if (sawContent) {
          return {
            width: Math.ceil(maxRight - Math.min(0, minLeft)),
            height: Math.ceil(maxBottom - Math.min(0, minTop)),
          };
        }

        return {
          width: Math.ceil(Math.max(
            body?.scrollWidth || 0,
            body?.offsetWidth || 0,
            doc?.scrollWidth || 0,
            doc?.offsetWidth || 0,
          )),
          height: Math.ceil(Math.max(
            body?.scrollHeight || 0,
            body?.offsetHeight || 0,
            doc?.scrollHeight || 0,
            doc?.offsetHeight || 0,
          )),
        };
      })()
    `, true) as unknown

    if (!result || typeof result !== 'object') return null
    const record = result as Record<string, unknown>
    const width = typeof record.width === 'number' && Number.isFinite(record.width)
      ? Math.ceil(record.width)
      : 0
    const height = typeof record.height === 'number' && Number.isFinite(record.height)
      ? Math.ceil(record.height)
      : 0
    if (width <= 0 || height <= 0) return null
    return { width, height }
  } catch {
    return null
  }
}

export function getBrowserSurfacePopupBounds(
  ownerWindow: BrowserWindow,
  anchorRect: BrowserSurfacePopupAnchorRect,
  width: number,
  height: number,
  placement: BrowserSurfacePopupPlacement = 'below',
  deps: BrowserSurfacePopupDeps = defaultDeps,
): Rectangle {
  const contentBounds = ownerWindow.getContentBounds()
  const display = deps.getDisplayMatching(contentBounds)
  const workArea = display.workArea
  if (placement === 'center') {
    const desiredX = contentBounds.x + Math.round((contentBounds.width - width) / 2)
    const desiredY = contentBounds.y + Math.round((contentBounds.height - height) / 2)
    return {
      x: Math.round(clamp(desiredX, workArea.x, workArea.x + workArea.width - width)),
      y: Math.round(clamp(desiredY, workArea.y, workArea.y + workArea.height - height)),
      width,
      height,
    }
  }

  const desiredX = placement === 'left'
    ? contentBounds.x + anchorRect.x
    : contentBounds.x + anchorRect.x + anchorRect.width - width
  const desiredY = contentBounds.y + anchorRect.y + anchorRect.height + POPUP_ANCHOR_GAP
  const fallbackY = contentBounds.y + anchorRect.y - height - POPUP_ANCHOR_GAP

  const x = Math.round(clamp(desiredX, workArea.x, workArea.x + workArea.width - width))
  const yFitsBelow = desiredY + height <= workArea.y + workArea.height
  const unclampedY = yFitsBelow ? desiredY : fallbackY
  const y = Math.round(clamp(unclampedY, workArea.y, workArea.y + workArea.height - height))

  return { x, y, width, height }
}

export class BrowserSurfacePopupHost<Metadata, Reason extends string> {
  private readonly entries = new Map<number, BrowserSurfacePopupEntry<Metadata, Reason>>()

  constructor(
    private readonly options: BrowserSurfacePopupHostOptions<Metadata, Reason> = {},
    private readonly deps: BrowserSurfacePopupDeps = defaultDeps,
  ) {}

  closeForOwner(
    ownerWindow: BrowserWindow | null,
    reason: Reason,
    predicate?: (entry: BrowserSurfacePopupEntry<Metadata, Reason>) => boolean,
  ): boolean {
    if (!ownerWindow || ownerWindow.isDestroyed()) return false
    const entry = this.entries.get(ownerWindow.id)
    if (!entry) return false
    if (predicate && !predicate(entry)) return false
    this.closeEntry(entry, reason)
    return true
  }

  closeWhere(
    predicate: (entry: BrowserSurfacePopupEntry<Metadata, Reason>) => boolean,
    reason: Reason,
  ): void {
    for (const entry of Array.from(this.entries.values())) {
      if (predicate(entry)) {
        this.closeEntry(entry, reason)
      }
    }
  }

  findForOwner(
    ownerWindow: BrowserWindow | null,
    predicate?: (entry: BrowserSurfacePopupEntry<Metadata, Reason>) => boolean,
  ): BrowserSurfacePopupEntry<Metadata, Reason> | null {
    if (!ownerWindow || ownerWindow.isDestroyed()) return null
    const entry = this.entries.get(ownerWindow.id)
    if (!entry) return null
    if (predicate && !predicate(entry)) return null
    return entry
  }

  async show(
    options: BrowserSurfacePopupShowOptions<Metadata, Reason>,
  ): Promise<BrowserSurfacePopupShowResult> {
    const {
      closeReasons,
      dimensions = {},
      ownerWindow,
      requestedHeight,
      requestedWidth,
    } = options

    this.closeForOwner(ownerWindow, closeReasons.replaced)

    const minWidth = dimensions.minWidth ?? MIN_POPUP_WIDTH
    const minHeight = dimensions.minHeight ?? MIN_POPUP_HEIGHT
    const maxWidth = dimensions.maxWidth ?? MAX_POPUP_WIDTH
    const maxHeight = dimensions.maxHeight ?? MAX_POPUP_HEIGHT
    const requestedPopupWidth = requestedPopupDimension(requestedWidth, minWidth, maxWidth)
    const requestedPopupHeight = requestedPopupDimension(requestedHeight, minHeight, maxHeight)
    const width = requestedPopupWidth ??
      dimensions.defaultWidth ??
      DEFAULT_POPUP_WIDTH
    const height = requestedPopupHeight ??
      dimensions.defaultHeight ??
      DEFAULT_POPUP_HEIGHT
    const popupBounds = getBrowserSurfacePopupBounds(
      ownerWindow,
      options.anchorRect,
      width,
      height,
      options.placement,
      this.deps,
    )

    const popupWindowOptions: BrowserWindowConstructorOptions = {
      show: false,
      ...(options.modal ? { parent: ownerWindow, modal: true } : {}),
      ...(options.modal ? {} : { type: 'panel' as const }),
      frame: options.frame ?? false,
      resizable: options.resizable ?? false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      autoHideMenuBar: true,
      title: options.title,
      backgroundColor: options.backgroundColor ?? '#ffffff',
      hasShadow: true,
      // Extension popups initialize layout and animation work while loading.
      // Let that work finish before showing the window instead of deferring it
      // until the first visible frame.
      paintWhenInitiallyHidden: options.paintWhenInitiallyHidden ??
        options.browserSurface?.type === 'extension-action-popup',
      width: popupBounds.width,
      height: popupBounds.height,
      x: popupBounds.x,
      y: popupBounds.y,
      webPreferences: {
        session: options.browserSession,
        // The fork sets the extension view type before creating any renderer
        // context and uses Blink's continuous intrinsic popup sizing.
        ...(options.browserSurface?.type === 'extension-action-popup'
          ? { extensionPopup: true }
          : {}),
        nodeIntegration: false,
        contextIsolation: true,
        webviewTag: false,
      },
    }
    const popupWindow = this.deps.createWindow(popupWindowOptions)
    const ownerWindowId = browserSurfaceOwnerWindowId(options.browserSurface)
    if (ownerWindowId !== undefined) {
      const popupWindowWithOwner = popupWindow as BrowserWindowWithBrowserSurfaceOwner
      try {
        const applied = popupWindowWithOwner.setBrowserSurfaceOwnerWindowId?.(ownerWindowId) === true
        if (!applied) {
          console.warn(
            '[browser-shell] browser surface popup owner window was not applied',
            JSON.stringify({ ownerWindowId, url: options.url }),
          )
        }
      } catch (error) {
        console.warn(
          '[browser-shell] browser surface popup owner window failed',
          JSON.stringify({ ownerWindowId, url: options.url, error: errorMessage(error) }),
        )
      }
    }
    const unregisterAuxiliaryWindow = this.options.registerAuxiliaryWindow?.(
      popupWindow,
      ownerWindow,
    )

    let entry: BrowserSurfacePopupEntry<Metadata, Reason>
    let hostedView: WebContentsView | undefined
    const activeWebContents = options.hostedWebContents ?? popupWindow.webContents
    const extensionPopupWebContents = activeWebContents as ExtensionPopupWebContents
    const nativeExtensionPopup =
      extensionPopupWebContents.isExtensionPopup?.() === true
    let blurCloseTimer: NodeJS.Timeout | undefined
    const autoSizeTimers = new Set<NodeJS.Timeout>()
    let cleanup: () => void = () => {}
    const close = (reason: Reason) => {
      this.closeEntry(entry, reason)
    }
    const onPopupBlur = () => {
      if (blurCloseTimer) clearTimeout(blurCloseTimer)
      blurCloseTimer = setTimeout(() => {
        blurCloseTimer = undefined
        if (entry.closed || popupWindow.isDestroyed() || popupWindow.isFocused()) return
        close(closeReasons.blur)
      }, 100)
    }
    const onPopupClosed = () => close(closeReasons.dismissed)
    const onOwnerClosed = () => close(closeReasons.ownerWindowClosed)
    const onOwnerMoved = () => close(closeReasons.dismissed)
    const onOwnerResized = () => close(closeReasons.dismissed)
    const onPopupResized = () => {
      if (!hostedView || popupWindow.isDestroyed()) return
      const bounds = popupWindow.getContentBounds()
      hostedView.setBounds({ x: 0, y: 0, width: bounds.width, height: bounds.height })
    }
    const onBeforeInput = (inputEvent: Electron.Event, input: Electron.Input) => {
      if (input.key !== 'Escape') return
      inputEvent.preventDefault()
      close(closeReasons.dismissed)
    }
    const onHostedDestroyed = () => close(closeReasons.dismissed)
    const onPageTitleUpdated = (event: Electron.Event) => {
      if (!options.lockTitle || popupWindow.isDestroyed()) return
      event.preventDefault()
      popupWindow.setTitle(options.title)
    }
    const applyContentSize = (contentSize: { width: number, height: number }) => {
      if (
        entry.closed || popupWindow.isDestroyed() || ownerWindow.isDestroyed() ||
        !Number.isFinite(contentSize.width) || !Number.isFinite(contentSize.height) ||
        contentSize.width <= 0 || contentSize.height <= 0
      ) return

      const nextContentWidth = requestedPopupWidth ?? clamp(contentSize.width, minWidth, maxWidth)
      const nextContentHeight = requestedPopupHeight ?? clamp(contentSize.height, minHeight, maxHeight)
      const currentContentBounds = popupWindow.getContentBounds()
      if (
        currentContentBounds.width === nextContentWidth &&
        currentContentBounds.height === nextContentHeight
      ) return

      popupWindow.setContentSize(nextContentWidth, nextContentHeight, false)
      const nextWindowBounds = popupWindow.getBounds()
      popupWindow.setBounds(getBrowserSurfacePopupBounds(
        ownerWindow,
        options.anchorRect,
        nextWindowBounds.width,
        nextWindowBounds.height,
        options.placement,
        this.deps,
      ))
      onPopupResized()
    }
    const onContentSizeChanged = (_event: Electron.Event, size: { width: number, height: number }) => {
      if (options.autoSize && nativeExtensionPopup) applyContentSize(size)
    }
    const applyContentAutoSize = async () => {
      if (
        nativeExtensionPopup ||
        !options.autoSize ||
        entry.closed ||
        popupWindow.isDestroyed() ||
        activeWebContents.isDestroyed()
      ) {
        return
      }

      const contentSize = await measurePopupContentSize(activeWebContents)
      if (
        !contentSize ||
        entry.closed ||
        popupWindow.isDestroyed() ||
        activeWebContents.isDestroyed()
      ) {
        return
      }

      applyContentSize(contentSize)
    }
    const scheduleContentAutoSize = (delayMs: number) => {
      if (!options.autoSize || nativeExtensionPopup) return
      const timer = setTimeout(() => {
        autoSizeTimers.delete(timer)
        void applyContentAutoSize()
      }, delayMs)
      autoSizeTimers.add(timer)
    }
    const onDidFailLoad = (
      _event: Electron.Event,
      errorCode: number,
      errorDescription: string,
      validatedURL: string,
      isMainFrame: boolean,
    ) => {
      if (!isMainFrame) return
      this.options.onLoadFailed?.(entry, { errorCode, errorDescription, validatedURL })
      close(closeReasons.loadFailed)
    }

    entry = {
      ownerWindow,
      popupWindow,
      hostedWebContents: options.hostedWebContents,
      hostedView,
      url: options.url,
      metadata: options.metadata,
      closed: false,
      destroyHostedWebContentsOnClose: options.destroyHostedWebContentsOnClose === true,
      cleanup: () => cleanup(),
      close,
    }
    cleanup = () => {
      if (blurCloseTimer) {
        clearTimeout(blurCloseTimer)
        blurCloseTimer = undefined
      }
      for (const timer of autoSizeTimers) {
        clearTimeout(timer)
      }
      autoSizeTimers.clear()
      popupWindow.off('blur', onPopupBlur)
      popupWindow.off('closed', onPopupClosed)
      popupWindow.off('resize', onPopupResized)
      activeWebContents.off('before-input-event', onBeforeInput)
      activeWebContents.off('did-fail-load', onDidFailLoad)
      activeWebContents.off('page-title-updated', onPageTitleUpdated)
      activeWebContents.off('destroyed', onHostedDestroyed)
      extensionPopupWebContents.off('content-size-changed', onContentSizeChanged)
      ownerWindow.off('closed', onOwnerClosed)
      ownerWindow.off('move', onOwnerMoved)
      ownerWindow.off('resize', onOwnerResized)
      unregisterAuxiliaryWindow?.()
    }
    this.entries.set(ownerWindow.id, entry)

    popupWindow.on('closed', onPopupClosed)
    popupWindow.on('resize', onPopupResized)
    activeWebContents.on('before-input-event', onBeforeInput)
    activeWebContents.on('did-fail-load', onDidFailLoad)
    activeWebContents.on('page-title-updated', onPageTitleUpdated)
    activeWebContents.on('destroyed', onHostedDestroyed)
    extensionPopupWebContents.on('content-size-changed', onContentSizeChanged)
    ownerWindow.once('closed', onOwnerClosed)
    ownerWindow.on('move', onOwnerMoved)
    ownerWindow.on('resize', onOwnerResized)

    try {
      options.beforeLoad?.(popupWindow)
      if (options.hostedWebContents) {
        hostedView = new WebContentsView({ webContents: options.hostedWebContents })
        entry.hostedView = hostedView
        popupWindow.contentView.addChildView(hostedView)
        onPopupResized()
      } else {
        await popupWindow.loadURL(options.url)
      }
      if (entry.closed || popupWindow.isDestroyed()) {
        return { success: false, error: 'Browser surface popup closed before it finished loading.' }
      }
      await applyContentAutoSize()
      if (options.modal) {
        popupWindow.show()
      } else {
        popupWindow.showInactive()
      }
      for (const delayMs of POPUP_CONTENT_AUTOSIZE_REMEASURE_DELAYS_MS) {
        scheduleContentAutoSize(delayMs)
      }
      await waitForPopupWindowTransaction()
      if (entry.closed || popupWindow.isDestroyed()) {
        return { success: false, error: 'Browser surface popup closed before it finished loading.' }
      }
      if (options.focusOnShow !== false) {
        popupWindow.focus()
      }
      if (options.closeOnBlur !== false) {
        popupWindow.on('blur', onPopupBlur)
      }
      return { success: true }
    } catch (error) {
      this.closeEntry(entry, closeReasons.loadFailed)
      return { success: false, error: errorMessage(error) }
    }
  }

  private closeEntry(
    entry: BrowserSurfacePopupEntry<Metadata, Reason>,
    reason: Reason,
  ): void {
    if (entry.closed) return
    entry.closed = true
    this.entries.delete(entry.ownerWindow.id)
    entry.cleanup()
    if (entry.hostedView && !entry.popupWindow.isDestroyed()) {
      try {
        entry.popupWindow.contentView.removeChildView(entry.hostedView)
      } catch {
        // The WebContentsView may already have been detached by WebContents teardown.
      }
    }
    if (
      entry.destroyHostedWebContentsOnClose &&
      entry.hostedWebContents &&
      !entry.hostedWebContents.isDestroyed()
    ) {
      entry.hostedWebContents.close({ waitForBeforeUnload: false })
    }
    if (!entry.popupWindow.isDestroyed()) {
      closeBrowserSurfacePopupWindowSoon(entry.popupWindow)
    }
    this.options.onClosed?.(entry, reason)
  }
}
