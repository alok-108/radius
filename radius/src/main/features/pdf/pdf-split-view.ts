import { app, webContents, type WebContents, type WebFrameMain } from 'electron'
import { isPdfViewerFrame, pdfSplitViewScript, splitPdfTabIds } from './pdf-split-view-policy'

const splits = new Map<string, Set<number>>()
const knownTabs = new Set<number>()
const applied = new WeakMap<WebFrameMain, boolean>()
const watched = new WeakSet<WebContents>()
const pending = new Set<number>()
let enabled = true
let initialized = false

const defaultDeps = { app, webContents, queueMicrotask }

/** Electron's registries and the microtask queue. The app uses the defaults; a test passes its own. */
export type PdfSplitViewDeps = typeof defaultDeps

function isDisposedFrameError(error: unknown): boolean {
  return error instanceof Error &&
    error.message === 'Render frame was disposed before WebFrameMain could be accessed'
}

function liveFrames(page: WebContents): WebFrameMain[] {
  // WebContents can outlive its RenderFrameHost. In particular, a loading
  // notification can arrive while the old document is being torn down.
  try {
    // Electron can include null entries for child frames during teardown.
    return page.mainFrame.framesInSubtree.filter(frame => frame != null)
  } catch (error) {
    if (!isDisposedFrameError(error)) throw error
    return []
  }
}

function schedule(id: number, deps: PdfSplitViewDeps): void {
  const { webContents, queueMicrotask } = deps
  if (!initialized || pending.has(id)) return
  pending.add(id)
  queueMicrotask(() => {
    pending.delete(id)
    const page = webContents.fromId(id)
    if (!page || page.isDestroyed()) { knownTabs.delete(id); return }
    const fit = enabled && [...splits.values()].some(ids => ids.has(id))
    for (const frame of liveFrames(page)) {
      try {
        if (!isPdfViewerFrame(frame.url) || applied.get(frame) === fit) continue
        // Serialize changes per frame: a stale request must not win a toggle or
        // unsplit race. JS tasks execute in dispatch order; recheck after reply.
        applied.set(frame, fit)
        void frame.executeJavaScript(pdfSplitViewScript(fit)).then(ok => {
          if (!ok && applied.get(frame) === fit) applied.delete(frame)
        }).catch(() => { if (applied.get(frame) === fit) applied.delete(frame) })
      } catch (error) {
        // Accessors and dispatch can throw synchronously for a disposed child,
        // before executeJavaScript returns a Promise. Other frames still work.
        applied.delete(frame)
        if (!isDisposedFrameError(error)) throw error
      }
    }
  })
}

function watch(page: WebContents, deps: PdfSplitViewDeps): void {
  if (watched.has(page)) return
  watched.add(page)
  const refresh = () => {
    if (page.isDestroyed()) return
    // A new document in a reused frame needs the current policy again.
    for (const frame of liveFrames(page)) applied.delete(frame)
    if (knownTabs.has(page.id)) schedule(page.id, deps)
  }
  page.on('did-frame-finish-load', refresh)
  page.on('did-stop-loading', refresh)
  page.once('destroyed', () => { knownTabs.delete(page.id) })
}

export function initializePdfSplitView(fit: boolean, deps: PdfSplitViewDeps = defaultDeps): void {
  const { app, webContents } = deps
  enabled = fit
  if (!initialized) {
    initialized = true
    app.on('web-contents-created', (_event, page) => watch(page, deps))
    for (const page of webContents.getAllWebContents()) watch(page, deps)
  }
  for (const id of knownTabs) schedule(id, deps)
}

export function syncPdfSplitView(shellId: string, slots: Parameters<typeof splitPdfTabIds>[0] | null,
  deps: PdfSplitViewDeps = defaultDeps): void {
  const previous = splits.get(shellId) ?? new Set<number>()
  const next = slots ? splitPdfTabIds(slots) : new Set<number>()
  if (slots) splits.set(shellId, next)
  else splits.delete(shellId)
  for (const id of new Set([...previous, ...next])) {
    knownTabs.add(id)
    if (previous.has(id) !== next.has(id)) schedule(id, deps)
  }
}
