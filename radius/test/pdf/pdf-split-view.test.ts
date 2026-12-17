import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import '../helpers/electron.ts'
import * as policy from '../../src/main/features/pdf/pdf-split-view-policy'
import type * as PdfSplitView from '../../src/main/features/pdf/pdf-split-view.ts'

// The module keeps its split state for the life of the process, so each test
// loads its own copy and runs it against its own page.
let copies = 0
async function pdfSplitView(page: EventEmitter & { id: number }) {
  const deps = {
    app: new EventEmitter(), queueMicrotask,
    webContents: { fromId: (id: number) => id === page.id ? page : null, getAllWebContents: () => [page] },
  } as unknown as PdfSplitView.PdfSplitViewDeps
  const module: typeof PdfSplitView = await import(`../../src/main/features/pdf/pdf-split-view.ts?copy=${++copies}`)
  return {
    initializePdfSplitView: (fit: boolean) => module.initializePdfSplitView(fit, deps),
    syncPdfSplitView: (shellId: string, slots: Parameters<typeof module.syncPdfSplitView>[1]) => module.syncPdfSplitView(shellId, slots, deps),
  }
}

test('split membership includes nested splits but not ordinary tabs', () => {
  assert.deepEqual([...policy.splitPdfTabIds([
    { root: { kind: 'leaf', tabId: 1 } },
    { root: { kind: 'split', children: [{ kind: 'leaf', tabId: 2 },
      { kind: 'split', children: [{ kind: 'leaf', tabId: 3 }, { kind: 'leaf', tabId: 4 }] }] } },
  ])], [2, 3, 4])
})

test('only bundled PDF viewer frames receive host policy', () => {
  assert(policy.isPdfViewerFrame('chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html'))
  for (const url of ['https://example.com/a.pdf', 'chrome-extension://other/index.html', 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/other.html']) assert(!policy.isPdfViewerFrame(url))
})

test('live setting changes, new PDF loads, repeated geometry, and unsplit are scoped', async () => {
  const calls: boolean[] = []
  const frame = { url: 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html',
    executeJavaScript: async (script: string) => { calls.push(script.includes('setSplitViewFitWidth(true)')); return true } }
  const other = { url: 'https://example.com', executeJavaScript: () => { throw new Error('must never inject into web pages') } }
  const page = Object.assign(new EventEmitter(), { id: 2, isDestroyed: () => false, mainFrame: { framesInSubtree: [other, frame] } })
  const api = await pdfSplitView(page)
  const slots = [{ root: { kind: 'split' as const, children: [{ kind: 'leaf' as const, tabId: 2 }, { kind: 'leaf' as const, tabId: 3 }] } }]
  const flush = () => new Promise(resolve => setImmediate(resolve))
  api.initializePdfSplitView(true)
  api.syncPdfSplitView('shell', slots); await flush()
  assert.deepEqual(calls, [true])
  api.syncPdfSplitView('shell', slots); await flush()
  assert.deepEqual(calls, [true], 'divider geometry does not resend unchanged policy')
  api.initializePdfSplitView(false); await flush()
  api.initializePdfSplitView(true); await flush()
  assert.deepEqual(calls, [true, false, true])
  page.emit('did-frame-finish-load'); await flush()
  assert.deepEqual(calls, [true, false, true, true], 'reload gets current preference')
  api.syncPdfSplitView('shell', null); await flush()
  assert.equal(calls.at(-1), false)
})

test('disposed or crashed mainFrame during did-stop-loading or sync does not throw', async () => {
  const disposedError = new Error('Render frame was disposed before WebFrameMain could be accessed')
  const page = Object.assign(new EventEmitter(), {
    id: 7,
    isDestroyed: () => false,
    isCrashed: () => false,
  })
  Object.defineProperty(page, 'mainFrame', { get() { throw disposedError } })
  const api = await pdfSplitView(page)
  const flush = () => new Promise(resolve => setImmediate(resolve))
  api.initializePdfSplitView(true)
  // Reproduces RADIUS-C1: renderer crashes and emits did-stop-loading with disposed mainFrame.
  assert.doesNotThrow(() => page.emit('did-stop-loading'))
  assert.doesNotThrow(() => page.emit('did-frame-finish-load'))
  api.syncPdfSplitView('shell', [{ root: { kind: 'split' as const, children: [{ kind: 'leaf' as const, tabId: 7 }, { kind: 'leaf' as const, tabId: 8 }] } }])
  await flush()
})
