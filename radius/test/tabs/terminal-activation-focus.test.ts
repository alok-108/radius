import assert from 'node:assert/strict'
import test from 'node:test'
import {
  activeGuestFocusCellId,
  subscribeNativeViewportFocusReadiness,
  splitInputFocusRequest,
} from '../../src/renderer/features/tabs/lib/terminal-activation-focus.ts'
import { focusTerminalContentView } from '../../src/renderer/features/tabs/lib/terminal-contentview-focus.ts'
import {
  EMPTY_WORKSPACE_SNAPSHOT,
} from '../../src/renderer/features/tabs/workspace/tab-workspace-model.ts'
import type { RendererTabSplitCommit } from '../../src/renderer/features/tabs/runtime/renderer-tab-split-service.ts'
import type { NativeBrowserShellViewportsReady } from '../../src/shared/native-shell/contracts.ts'

const terminalUrl = 'radius://terminal/?scopeId=s&conversationId=c&terminalInstanceId=t'
const snapshot = {
  ...EMPTY_WORKSPACE_SNAPSHOT,
  nativeLayoutRevision: 12,
  activeTabId: 7,
  splits: {
    ...EMPTY_WORKSPACE_SNAPSHOT.splits,
    slots: [{ id: 'split', root: { kind: 'split' as const, id: 'root', axis: 'horizontal' as const,
      children: [{ kind: 'leaf' as const, id: 'old-cell', tabId: 6 },
        { kind: 'leaf' as const, id: 'terminal-cell', tabId: 7 }], sizes: [0.5, 0.5] } }],
    activeSlotId: 'split',
    focusedCellId: 'terminal-cell',
  },
}
const receipt: NativeBrowserShellViewportsReady = {
  shellId: 'shell',
  nativeLayoutRevision: 12,
  activeTabId: 7,
  focusedCellId: 'terminal-cell',
  visibleWebContentsIds: [6, 7],
}
const commit: RendererTabSplitCommit = {
  kind: 'split-tab-with-url',
  presentation: 'full',
  snapshot,
  tabId: 7,
  syncViewport: false,
}
const handle = { id: 7, url: terminalUrl }

test('input cell follows repeated native selection across both split axes without mutating layout', () => {
  for (const axis of ['horizontal', 'vertical'] as const) {
    const root = { ...snapshot.splits.slots[0].root, axis }
    const splits = { ...snapshot.splits, slots: [{ id: 'split', root }], focusedCellId: 'old-cell' }
    for (let turn = 0; turn < 24; turn++) {
      const tabId = turn % 2 ? 6 : 7
      assert.equal(activeGuestFocusCellId(splits, tabId), tabId === 7 ? 'terminal-cell' : 'old-cell')
      assert.equal(splits.focusedCellId, 'old-cell', 'projection must not repair native state')
    }
    assert.equal(activeGuestFocusCellId(splits, null), null)
    assert.equal(activeGuestFocusCellId(splits, 99), null)
  }
})

test('terminal split resolves the active leaf even when layout focus still names the anchor', () => {
  const stale = { ...snapshot, splits: { ...snapshot.splits, focusedCellId: 'old-cell' } }
  const request = splitInputFocusRequest({ ...commit, snapshot: stale }, handle, 7)
  assert.equal(request?.targetCellId, 'terminal-cell')
  let retryCount = 0
  let emit: (event: NativeBrowserShellViewportsReady) => void = () => {}
  const unsubscribe = subscribeNativeViewportFocusReadiness({
    shellId: 'shell',
    subscribe: listener => { emit = listener; return () => {} },
    getSnapshot: () => stale,
    getPending: () => request,
    retry: () => { retryCount += 1 },
  })
  emit(receipt)
  assert.equal(retryCount, 1, 'attachment must resume the new terminal, not wait for stale focus metadata')
  unsubscribe()
})

test('new terminal split schedules the committed native active pane, not its sibling', () => {
  assert.deepEqual(splitInputFocusRequest(commit, handle, 7), {
    reason: 'active-tab-create',
    targetTabId: 7,
    targetCellId: 'terminal-cell',
    targetUrl: terminalUrl,
  })
  assert.equal(splitInputFocusRequest(commit, handle, 6), null, 'a newer selection wins')
  assert.equal(splitInputFocusRequest(commit, { ...handle, isDestroyed: true }, 7), null)
  assert.equal(splitInputFocusRequest(commit, { ...handle, id: 6 }, 7), null)
  assert.equal(splitInputFocusRequest(commit, { ...handle, url: 'about:blank' }, 7), null)
  assert.equal(splitInputFocusRequest(commit, null, 7), null)
  assert.equal(splitInputFocusRequest({
    ...commit, snapshot: { ...snapshot, activeTabId: 6 },
  }, handle, 7), null)
  for (const kind of ['resize-split', 'move-split-tab', 'separate-tab-from-split'] as const) {
    assert.equal(splitInputFocusRequest({ ...commit, kind }, handle, 7), null)
  }
  assert.equal(splitInputFocusRequest({ ...commit, presentation: 'layout-only' }, handle, 7), null)
  for (const url of ['', 'about:blank']) {
    assert.equal(splitInputFocusRequest(
      { ...commit, targetUrl: terminalUrl }, { ...handle, url }, 7,
    )?.targetUrl, terminalUrl, 'a cold guest uses the created destination before URL observation')
  }
  assert.equal(splitInputFocusRequest(
    { ...commit, targetUrl: terminalUrl }, { ...handle, url: 'https://example.test/' }, 7,
  ), null, 'do not apply terminal focus after a different navigation')
})

test('new chat split owns composer focus before and after its first observed URL', () => {
  for (const targetUrl of ['radius://chat/', 'radius://newtab/', 'radius://chat/?id=conversation']) {
    for (const url of ['', 'about:blank', targetUrl]) {
      const request = splitInputFocusRequest(
        { ...commit, targetUrl }, { ...handle, url }, 7,
      )
      assert.ok(request, `chat handoff missing for ${targetUrl}, observed ${url}`)
      assert.equal(request.targetTabId, 7)
      assert.equal(request.targetCellId, 'terminal-cell')
      assert.equal(request.targetUrl, targetUrl)
    }
  }
})

test('chat split focus does not follow stale, background, resized, or navigated panes', () => {
  const chatCommit = { ...commit, targetUrl: 'radius://chat/' }
  const chat = { ...handle, url: 'radius://chat/' }
  assert.equal(splitInputFocusRequest(chatCommit, chat, 6), null)
  assert.equal(splitInputFocusRequest({ ...chatCommit, snapshot: { ...snapshot, activeTabId: 6 } }, chat, 7), null)
  assert.equal(splitInputFocusRequest(chatCommit, { ...chat, isDestroyed: true }, 7), null)
  assert.equal(splitInputFocusRequest(chatCommit, { ...chat, url: 'https://example.test/' }, 7), null)
  for (const kind of ['resize-split', 'move-split-tab', 'separate-tab-from-split'] as const) {
    assert.equal(splitInputFocusRequest({ ...chatCommit, kind }, chat, 7), null)
  }
})

test('split and tab-switch input handoffs retry on native attachment without a second click', () => {
  for (const reason of ['split', 'switch']) {
    let bound = false
    let messageCount = 0
    let listener: ((event: NativeBrowserShellViewportsReady) => void) | null = null
    let pending: { targetTabId: number; targetCellId: string } | null = {
      targetTabId: 7, targetCellId: 'terminal-cell',
    }
    const target = {
      focusContentViewGuest: () => bound,
      sendToInternalPage: () => { messageCount += 1 },
    }
    const retry = () => {
      if (focusTerminalContentView(target, terminalUrl)) pending = null
    }
    retry()
    assert.ok(pending, reason + ': unbound pane keeps the input intent')
    const unsubscribe = subscribeNativeViewportFocusReadiness({
      shellId: 'shell',
      subscribe: (callback) => { listener = callback; return () => { listener = null } },
      getSnapshot: () => snapshot,
      getPending: () => pending,
      retry,
    })
    const emit = (event: NativeBrowserShellViewportsReady) => listener?.(event)
    for (const stale of [
      { ...receipt, shellId: 'other-window' },
      { ...receipt, nativeLayoutRevision: 11 },
      { ...receipt, activeTabId: 6 },
      { ...receipt, focusedCellId: 'old-cell' },
      { ...receipt, visibleWebContentsIds: [6] },
    ]) emit(stale)
    assert.equal(messageCount, 0)
    bound = true
    emit(receipt)
    assert.equal(messageCount, 1, reason + ': native attachment completes keyboard handoff')
    assert.equal(pending, null)
    emit(receipt)
    assert.equal(messageCount, 1, 'resize/readiness must not mint another focus intent')
    unsubscribe()
    assert.equal(listener, null)
  }
})

test('delayed viewport attachment cannot reclaim focus from a newer selection or omnibox', () => {
  for (const destination of ['page', 'address-bar', 'browser-chrome'] as const) {
    let pending: { targetTabId: number; targetCellId: string } | null = {
      targetTabId: 7, targetCellId: 'terminal-cell',
    }
    let listener: ((event: NativeBrowserShellViewportsReady) => void) | null = null
    let focusCount = 0
    let current = snapshot
    subscribeNativeViewportFocusReadiness({
      shellId: 'shell',
      subscribe: (callback) => { listener = callback; return () => {} },
      getSnapshot: () => current,
      getPending: () => pending,
      retry: () => { focusCount += 1 },
    })
    if (destination === 'page') current = { ...snapshot, activeTabId: 6 }
    else pending = null
    const emit = (event: NativeBrowserShellViewportsReady) => listener?.(event)
    emit(receipt)
    assert.equal(focusCount, 0, destination)
  }
})
