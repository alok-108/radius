import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import { RendererOmniboxSessionLifecycleService } from '@renderer/features/navigation/services/renderer-omnibox-session-lifecycle'
import {
  getBrowserFocusIntent,
  isCurrentBrowserFocusIntent,
  recordBrowserGuestFocus,
  requestBrowserFocus,
} from '@renderer/features/navigation/lib/browser-focus-intent'
import {
  resolveActiveGuestFocusMode,
  shouldFocusActiveGuest,
  shouldFocusCloseSuccessor,
} from '@renderer/features/tabs/lib/active-guest-focus'
import { subscribeNativeViewportFocusReadiness } from '@renderer/features/tabs/lib/terminal-activation-focus'
import { switchTargetNeedsMaterialize } from '@renderer/features/tabs/runtime/switch-tab-materialize'
import type { NativeBrowserShellViewportsReady } from '@shared/native-shell/contracts'

const source = readFileSync(new URL('../../src/renderer/features/tabs/hooks/use-contentview-runtime.ts', import.meta.url), 'utf8')

function callbackSource(name: string, nextMarker: string): string {
  const start = source.indexOf(`  const ${name} = React.useCallback(`)
  const end = source.indexOf(nextMarker, start)
  assert.ok(start >= 0 && end > start)
  return ts.transpileModule(source.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText
}

function prepareRuntime() {
  const pending = { current: null as unknown }
  const attempts: unknown[] = []
  let finishNavigation: () => void = () => {}
  const navigation = new Promise<void>((resolve) => { finishNavigation = resolve })
  const listeners = new Map<string, (event: unknown) => void>()
  class Element {
    constructor(readonly tagName: string) {}
    closest(selector: string) {
      return selector === 'contentview' && this.tagName === 'CONTENTVIEW' ? this : null
    }
  }
  const activeContentView = Object.assign(new Element('CONTENTVIEW'), { getBoundWebContentsId: () => 42 })
  const document = {
    body: new Element('BODY'),
    documentElement: new Element('HTML'),
    addEventListener: (name: string, listener: (event: unknown) => void) => listeners.set(name, listener),
    removeEventListener: (name: string) => listeners.delete(name),
  }
  const context = vm.createContext({
    React: { useCallback: (callback: unknown) => callback, useEffect: (effect: () => void) => effect() },
    Element,
    document,
    requestBrowserFocus,
    getBrowserFocusIntent,
    isCurrentBrowserFocusIntent,
    resolveActiveGuestFocusMode,
    shouldFocusActiveGuest,
    activeGuestFocusCellId: () => null,
    activeTabId: 42,
    activeTabIdRef: { current: 42 },
    tabSlotsRef: { current: { focusedCellId: 'active' } },
    activeGuestFocusRequestIdRef: { current: 0 },
    pendingActiveGuestFocusRequestRef: pending,
    provisionalActiveGuestFocusRequestRef: { current: null },
    activeContentViewRegistry: { getActive: () => activeContentView, setActiveCellId() {} },
    tryFocusActiveContentView: (request: unknown) => { attempts.push(request) },
    recordBenchmarkEvent() {},
    getTargetWebContents: () => ({ id: 42, executeJavaScript: () => navigation, loadURL() {} }),
    resolveTargetUrl: (value: string) => value,
    resolveInternalPageAlias: (value: string) => value,
    withCurrentNewtabPresentation: (value: string) => value,
    toUserFacingInternalPageUrl: (value: string) => value,
    currentNewtabPresentationSeedRef: { current: null },
    clearAutoLastTabReplacement() {},
    setBrowser() {},
    browserPresentation: { publish() {} },
    initialUrl: 'radius://chat',
  })
  vm.runInContext(callbackSource('scheduleActiveContentViewFocus', '\n  React.useEffect('), context)
  vm.runInContext(callbackSource('loadAddress', '\n  const replaceAddressInPlace'), context)
  const pointerEffectStart = source.indexOf('  React.useEffect(() => {\n    const onPointerDown =')
  const pointerEffectEnd = source.indexOf('\n  const focusActiveTabSurface', pointerEffectStart)
  assert.ok(pointerEffectStart >= 0 && pointerEffectEnd > pointerEffectStart)
  const cleanup = vm.runInContext(ts.transpileModule(source.slice(pointerEffectStart, pointerEffectEnd), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText, context) as () => void
  const dispatch = (type: string, tagName: string, boundWebContentsId?: number) => {
    const target = tagName === 'BODY' ? document.body
      : tagName === 'HTML' ? document.documentElement
        : tagName === 'CONTENTVIEW' ? activeContentView
          : Object.assign(new Element(tagName === 'OTHER_CONTENTVIEW' ? 'CONTENTVIEW' : tagName), {
              getBoundWebContentsId: () => boundWebContentsId,
            })
    listeners.get(type)?.({ target })
  }
  return { context, pending, attempts, finishNavigation, dispatch, cleanup, listeners }
}


function prepareGuestHandoff() {
  const intent = requestBrowserFocus(42, 'chat-composer')
  const request = { intent, requestId: 1, focusMode: 'chat-composer', reason: 'explicit-active-tab-focus', targetTabId: 42, targetCellId: null, targetUrl: 'radius://chat' }
  const pending = { current: request as unknown }
  const deliveries: unknown[] = []
  let ready = false
  const element = { getBoundWebContentsId: () => 42 }
  const context = vm.createContext({
    React: { useCallback: (callback: unknown) => callback },
    request,
    isCurrentBrowserFocusIntent,
    activeGuestFocusRequestIdRef: { current: 1 },
    pendingActiveGuestFocusRequestRef: pending,
    provisionalActiveGuestFocusRequestRef: { current: null },
    activeGuestFocusAttemptRequestIdRef: { current: null },
    activeTabIdRef: { current: 42 },
    tabSlotsRef: { current: { focusedCellId: 'active' } },
    activeContentViewRegistry: { getActive: () => element },
    rendererOmniboxSessionLifecycleService: { isPageFocusBlocked: () => false },
    rendererOmniboxActivationService: { getPendingRequest: () => null },
    asTerminalFocusTarget: (target: unknown) => target,
    focusTerminalContentView: () => false,
    focusNativeContentView: () => {
      if (!ready) return false
      recordBrowserGuestFocus(42)
      return true
    },
    managerRef: { current: { list: () => [{ id: 42 }] } },
    publishBrowserFocusIntent: (_target: unknown, focusIntent: unknown) => deliveries.push(focusIntent),
    fanOutInternalPageMessage: () => deliveries.push(getBrowserFocusIntent()),
    recordBenchmarkDuration() {},
    recordBenchmarkEvent() {},
    window: { performance: { now: () => 0 } },
  })
  vm.runInContext(callbackSource('tryFocusActiveContentView', '\n  const scheduleActiveContentViewFocus'), context)
  vm.runInContext(callbackSource('resumeActiveContentViewFocusAfterViewportReady', '\n  // AppKit-owned viewports'), context)
  return { context, pending, request, deliveries, makeReady: () => { ready = true }, attempt: () => vm.runInContext('tryFocusActiveContentView(request)', context) }
}

test('an early successful tab focus is confirmed once after viewport rebinding with the original intent', async () => {
  const h = prepareGuestHandoff()
  h.request.reason = 'indexed-slot-switch'
  h.makeReady()
  const intent = getBrowserFocusIntent()
  assert.equal(await h.attempt(), true)
  assert.equal(h.pending.current, null)
  assert.equal(h.context.provisionalActiveGuestFocusRequestRef.current, h.request)
  assert.equal(h.deliveries.length, 1)
  vm.runInContext('resumeActiveContentViewFocusAfterViewportReady(request)', h.context)
  assert.equal(h.deliveries.length, 2, 'rebind must restore the input without another key or click')
  assert.equal(h.context.provisionalActiveGuestFocusRequestRef.current, null)
  assert.equal(h.pending.current, null)
  assert.equal(getBrowserFocusIntent(), intent)
  vm.runInContext('resumeActiveContentViewFocusAfterViewportReady(request)', h.context)
  assert.equal(h.deliveries.length, 2, 'the receipt is consumed once')
})

test('viewport confirmation cannot reclaim a newer focus owner or a superseded request', async () => {
  for (const target of ['address-bar', 'browser-chrome', 'other-page', 'superseded'] as const) {
    const h = prepareGuestHandoff()
    h.makeReady()
    await h.attempt()
    if (target === 'superseded') h.context.activeGuestFocusRequestIdRef.current++
    else requestBrowserFocus(target === 'other-page' ? 99 : 42, target === 'other-page' ? 'page' : target)
    vm.runInContext('resumeActiveContentViewFocusAfterViewportReady(request)', h.context)
    assert.equal(h.deliveries.length, 1, target)
  }
})

test('the native viewport subscription confirms provisional focus only for the accepted window, revision, and cell', async () => {
  const h = prepareGuestHandoff()
  h.makeReady()
  await h.attempt()
  let receive: (receipt: NativeBrowserShellViewportsReady) => void = () => {}
  Object.assign(h.context, {
    React: { useCallback: (fn: unknown) => fn, useEffect: (fn: () => unknown) => fn() },
    getRendererNativeBrowserShellId: () => 'window-one',
    subscribeNativeViewportFocusReadiness,
    workspaceModel: { getLatest: () => ({
      nativeLayoutRevision: 12, activeTabId: 42,
      splits: { activeSlotId: 'slot', focusedCellId: 'cell', slots: [
        { id: 'slot', root: { kind: 'leaf', id: 'cell', tabId: 42 } },
      ] },
    }) },
  })
  h.context.window.browserShell = {
    onNativeBrowserShellViewportsReady: (listener: typeof receive) => { receive = listener; return () => {} },
  }
  const start = source.indexOf('  React.useEffect(() => {\n    if (!window.browserShell.onNativeBrowserShellViewportsReady)')
  const end = source.indexOf('\n  React.useEffect(() => subscribeBrowserFocusIntent', start)
  assert(start >= 0 && end > start)
  vm.runInContext(ts.transpileModule(source.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText, h.context)
  const receipt: NativeBrowserShellViewportsReady = { shellId: 'window-one',
    nativeLayoutRevision: 12, activeTabId: 42, focusedCellId: 'cell', visibleWebContentsIds: [42] }
  for (const stale of [
    { ...receipt, shellId: 'window-two' }, { ...receipt, nativeLayoutRevision: 11 },
    { ...receipt, activeTabId: 99 }, { ...receipt, focusedCellId: 'old-cell' },
    { ...receipt, visibleWebContentsIds: [] },
  ]) receive(stale)
  assert.equal(h.deliveries.length, 1)
  receive(receipt)
  assert.equal(h.deliveries.length, 2)
  receive(receipt)
  assert.equal(h.deliveries.length, 2)
})

test('accepted omnibox navigation folds the native destination before handing off focus', () => {
  const h = prepareRuntime()
  const oldIntent = requestBrowserFocus(42, 'address-bar')
  const snapshot = { ids: [42, 99], activeTabId: 99 }
  const calls: string[] = []
  h.context.getWebContentsNamespace = () => ({ getCurrentWindowSnapshot: () => snapshot })
  h.context.activeTabIdFromNativeSnapshot = (state: typeof snapshot) => state.activeTabId
  h.context.reconcileNativeWindowHandles = () => {
    calls.push('fold')
    h.context.activeTabIdRef.current = 99
  }
  h.context.manager = { list: () => [{ id: 42 }, { id: 99, url: 'https://example.test/' }] }
  h.context.submitIntent = oldIntent
  vm.runInContext(callbackSource('focusAcceptedOmniboxNavigation', '\n  foldCommittedNativeSnapshotRef.current ='), h.context)
  vm.runInContext('focusAcceptedOmniboxNavigation(submitIntent)', h.context)
  assert.deepEqual(calls, ['fold'])
  assert.equal((h.attempts[0] as { targetTabId: number }).targetTabId, 99)
  assert.equal(getBrowserFocusIntent()?.targetTabId, 99)
  assert.equal(getBrowserFocusIntent()?.target, 'page')
  vm.runInContext('focusAcceptedOmniboxNavigation(submitIntent)', h.context)
  assert.equal(h.attempts.length, 1, 'completion is fenced after the first handoff')
  h.cleanup()
})

test('accepted omnibox navigation preserves focus chosen while the native snapshot is folded', () => {
  const h = prepareRuntime()
  h.context.submitIntent = requestBrowserFocus(42, 'address-bar')
  h.context.getWebContentsNamespace = () => ({ getCurrentWindowSnapshot: () => ({ ids: [42] }) })
  h.context.activeTabIdFromNativeSnapshot = () => 42
  h.context.reconcileNativeWindowHandles = () => { requestBrowserFocus(42, 'address-bar') }
  h.context.manager = { list: () => [{ id: 42, url: 'https://example.test/' }] }
  vm.runInContext(callbackSource('focusAcceptedOmniboxNavigation', '\n  foldCommittedNativeSnapshotRef.current ='), h.context)
  vm.runInContext('focusAcceptedOmniboxNavigation(submitIntent)', h.context)
  assert.equal(h.attempts.length, 0)
  h.cleanup()
})

test('navigation handoff waits for omnibox closure even when the guest is already bound', async () => {
  const handoff = prepareGuestHandoff()
  handoff.makeReady()
  handoff.context.rendererOmniboxSessionLifecycleService.isPageFocusBlocked = () => true
  assert.equal(await handoff.attempt(), false)
  assert.equal(handoff.pending.current, handoff.request)
  assert.equal(handoff.deliveries.length, 0)
  handoff.context.rendererOmniboxSessionLifecycleService.isPageFocusBlocked = () => false
  assert.equal(await handoff.attempt(), true)
  assert.equal(handoff.deliveries.length, 1)
})

test('tab and split-close handoffs restore the previous input while explicit composer shortcuts stay explicit', async () => {
  for (const reason of ['tab-switch', 'active-tab-close', 'indexed-slot-switch', 'adjacent-slot-switch', 'page-focus-restore', 'explicit-active-tab-focus']) {
    const handoff = prepareGuestHandoff()
    handoff.makeReady()
    handoff.request.reason = reason
    const messages: Array<{ channel: string; restore: boolean }> = []
    handoff.context.fanOutInternalPageMessage = (_target: unknown, channel: string, payload: { restore: boolean }) => {
      messages.push({ channel, restore: payload.restore })
    }
    assert.equal(await handoff.attempt(), true)
    assert.deepEqual(messages, [{ channel: 'newtab:focus-input', restore: reason !== 'explicit-active-tab-focus' }])
  }
})

for (const reason of ['tab-switch', 'active-tab-navigation']) {
  test(`${reason} focuses the native holder even when the compatibility element still belongs to the old tab`, async () => {
    const handoff = prepareGuestHandoff()
    handoff.makeReady()
    const staleElement = { getBoundWebContentsId: () => 99 }
    handoff.context.activeContentViewRegistry = { getActive: () => staleElement }
    handoff.request.reason = reason
    assert.equal(await handoff.attempt(), true)
    assert.equal(handoff.pending.current, null)
    assert.equal(handoff.deliveries.length, 1)
  })
}

test('a not-yet-ready native holder cannot fall back to a stale compatibility element', async () => {
  const handoff = prepareGuestHandoff()
  const staleElement = { getBoundWebContentsId: () => 99 }
  let staleAttempts = 0
  handoff.context.activeContentViewRegistry = { getActive: () => staleElement }
  handoff.context.focusNativeContentView = (target: unknown) => {
    if (target === staleElement) { staleAttempts++; return true }
    return false
  }
  assert.equal(await handoff.attempt(), false)
  assert.equal(staleAttempts, 0)
  assert.equal(handoff.pending.current, handoff.request)
})

test('a newer focus choice cancels a pending handoff despite a ready native holder', async () => {
  for (const [id, target] of [[42, 'address-bar'], [99, 'page']] as const) {
    const handoff = prepareGuestHandoff()
    handoff.makeReady()
    requestBrowserFocus(id, target)
    assert.equal(await handoff.attempt(), true)
    assert.equal(handoff.pending.current, null)
    assert.equal(handoff.deliveries.length, 0)
  }
})

test('reselecting an already projected native tab still requests keyboard ownership', async () => {
  const focus: unknown[] = []
  const handle = { id: 42, url: 'https://example.test/' }
  const context = vm.createContext({
    React: { useCallback: (callback: unknown) => callback },
    window: { performance: { now: () => 0 } },
    isMainOwnedWindow: () => false,
    manager: { list: () => [handle] },
    activeTabIdRef: { current: 42 }, tabSlotsRef: { current: { focusedCellId: 'cell-42' } },
    readAcceptedNativeProjection: () => ({ statesById: new Map() }),
    switchTargetNeedsMaterialize,
    ensureTabEventClientBinding() {}, recordBenchmarkEvent() {}, recordBenchmarkDuration() {},
    logTabSelectionDebug() {}, scheduleActiveContentViewFocus: (request: unknown) => focus.push(request),
    workspaceModel: { getLatest: () => ({}) }, browserPresentation: {}, isLatestWorkspaceTabPinned() {},
    scheduleActiveTabNavigationHistoryRefresh() {}, reconcileNativeWindowHandles() {}, reconcileActivatedSlotHandles: () => true, activeContentViewRegistry: {},
    foldWorkspaceSplits() {}, stageActiveTabCursor() {}, noteAcceptedNativeLayoutRevision() {},
    noteAcceptedNativeTabRevision() {}, tabContentRuntimeOwner: {},
  })
  vm.runInContext(callbackSource('switchTab', '\n  const commitTabSlotActivation'), context)
  await vm.runInContext('switchTab(42)', context)
  assert.equal(focus.length, 1, 'Activation projection is not proof of keyboard focus')
  assert.equal((focus[0] as { targetTabId: number }).targetTabId, 42)
})

for (const nativeOpen of [false, true]) {
  test(`${nativeOpen ? 'native selection' : 'renderer navigation'} restores page focus through popup closure and delayed native attachment`, async () => {
    const handoff = prepareGuestHandoff()
    handoff.pending.current = null
    const queued: Array<() => void> = []
    const lifecycle = new RendererOmniboxSessionLifecycleService({
      hideOverlay: async () => true,
      reportError() {},
      schedule: (callback) => queued.push(callback),
    })
    let directFocus = 0
    Object.assign(handoff.context, {
      React: { useCallback: (callback: unknown) => callback, useEffect: (effect: () => unknown) => effect() },
      rendererOmniboxSessionLifecycleService: lifecycle,
      getBrowserFocusIntent,
      requestBrowserFocus,
      resolveActiveGuestFocusMode,
      shouldFocusActiveGuest,
      activeGuestFocusCellId: () => null,
      activeContentViewRegistry: { getActive: () => null },
      managerRef: { current: { list: () => [{ id: 42, url: 'https://example.com/' }] } },
    })
    vm.runInContext(callbackSource('scheduleActiveContentViewFocus', '\n  React.useEffect('), handoff.context)
    const start = source.indexOf('  React.useEffect(() => {\n    const unsubscribeClosed =')
    const end = source.indexOf('\n  const resumeActiveContentViewFocusAfterViewportReady', start)
    assert.ok(start >= 0 && end > start)
    const cleanup = vm.runInContext(ts.transpileModule(source.slice(start, end), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText, handoff.context) as () => void
    const prompt = lifecycle.begin({
      token: {}, tabId: 42, webContentsId: 42,
      blurAddressInput() {}, getContentViewElement: () => null,
      notifyFocusChanged() {}, onCleanup() {},
      focusPage: () => { directFocus += 1; return true },
    })
    if (!nativeOpen) {
      vm.runInContext("scheduleActiveContentViewFocus({ reason: 'active-tab-navigation', targetTabId: 42, targetUrl: 'https://example.com/' })", handoff.context)
      assert.ok(handoff.pending.current)
    }
    lifecycle.finish(prompt.promptId)
    for (const callback of queued) callback()
    const pending = handoff.pending.current
    const intent = getBrowserFocusIntent()
    assert.ok(pending, 'unattached guest retains a current pending handoff')
    assert.equal(directFocus, 0, 'restoration must not bypass native readiness')
    handoff.makeReady()
    await vm.runInContext('tryFocusActiveContentView(pendingActiveGuestFocusRequestRef.current)', handoff.context)
    assert.equal(handoff.pending.current, null)
    assert.equal(getBrowserFocusIntent(), intent)
    cleanup()
  })
}

test('a committed active close schedules the authoritative successor, including after prior projection', () => {
  for (const previouslyProjected of [false, true]) {
    const calls: unknown[] = []
    const successor = { id: 43, url: 'https://example.com/' }
    const layout = { focusedCellId: 'successor' }
    requestBrowserFocus(42, 'page')
    const context = vm.createContext({
      React: { useCallback: (callback: unknown) => callback },
      getBrowserFocusIntent,
      shouldFocusCloseSuccessor,
      activeTabIdRef: { current: previouslyProjected ? 43 : 42 },
      tabSlotsRef: { current: layout },
      managerRef: { current: { list: () => [successor] } },
      acceptNativeCloseProjection: () => ({ statesById: {} }),
      tabSlotsStateEqual: () => true,
      browserPresentation: { getLatest: () => ({ tabs: [] }), stage() {}, publishLatest() {} },
      browserStateWithProjectedTabs: () => ({}),
      projectClosedTabs: () => [],
      unstable_batchedUpdates: (fn: () => void) => fn(),
      activeContentViewRegistry: { setActiveCellId() {} },
      stageActiveTabCursor() {},
      foldWorkspaceSplits() {},
      noteAcceptedNativeTabRevision() {},
      noteAcceptedNativeLayoutRevision() {},
      logTabSelectionDebug() {},
      scheduleActiveContentViewFocus: (request: unknown) => calls.push(request),
      result: { closedTabIds: [42], acceptedRevision: 2, acceptedLayoutRevision: 2 },
      options: { workspaceSnapshot: { orderedTabIds: [43], activeTabId: 43, splits: layout } },
    })
    vm.runInContext(callbackSource('adoptNativeCloseSnapshot', '\n  const scheduleGroupedTabFocus =') + '\nadoptNativeCloseSnapshot(result, options)', context)
    assert.equal(calls.length, 1)
    assert.equal((calls[0] as { targetTabId: number }).targetTabId, 43)
    assert.equal((calls[0] as { reason: string }).reason, 'active-tab-close')
  }
})

test('a native snapshot arriving before the close acknowledgement restores the surviving terminal', () => {
  for (const newerTarget of [null, 'address-bar', 'survivor'] as const) {
    const calls: Array<{ targetTabId: number; reason: string }> = []
    const terminal = { id: 43, url: 'radius://terminal/?scopeId=s&terminalInstanceId=old' }
    const layout = { slots: [], focusedCellId: 'survivor' }
    requestBrowserFocus(42, 'page')
    if (newerTarget === 'survivor') requestBrowserFocus(43, 'page')
    else if (newerTarget) requestBrowserFocus(42, newerTarget)
    const context = vm.createContext({
      React: { useCallback: (callback: unknown) => callback, startTransition: (fn: () => void) => fn() },
      enabled: true, webContentsReady: true,
      window: { performance: { now: () => 0 } },
      getBrowserFocusIntent, shouldFocusCloseSuccessor,
      activeTabIdRef: { current: 42 }, tabGroupsRef: { current: [] }, tabSlotsRef: { current: layout },
      manager: { list: () => [terminal] }, managerRef: { current: { list: () => [terminal] } },
      nativeTabWindowState: {
        reconcileHandles: () => ({
          status: 'reconciled', beforeIds: [42, 43], nativeIds: [43], nextActiveTabId: 43,
          activeChanged: true, layoutChanged: true, changed: true, orderChanged: true,
          projectedGroups: [], reconciledLayout: layout, layoutRevision: 2,
        }),
        foldAcceptedSnapshot() {},
      },
      getWebContentsNamespace: () => ({}),
      rendererTabContentRuntimeService: { getTearOutInFlightTabIds: () => new Set() },
      activeContentViewRegistry: { setActiveCellId() {} },
      stageActiveTabCursor() {}, foldWorkspaceSplits() {}, foldWorkspaceGroups() {},
      refreshTabPresentation() {}, noteAcceptedNativeLayoutRevision() {},
      logTabSelectionDebug() {}, recordBenchmarkEvent() {}, recordBenchmarkDuration() {},
      scheduleActiveContentViewFocus: (request: { targetTabId: number; reason: string }) => {
        calls.push(request)
        requestBrowserFocus(request.targetTabId, 'page')
      },
    })
    vm.runInContext(callbackSource('reconcileNativeWindowHandles', '\n  foldCommittedNativeSnapshotRef.current =') +
      '\nreconcileNativeWindowHandles([43], { ids: [43], revision: 2, layoutRevision: 2, states: [], activeTabId: 43, validation: { valid: true } })', context)
    assert.equal(calls.length, newerTarget === null ? 1 : 0,
      'Transfer the closed terminal\'s input intent, but never override a newer focus owner')
    if (calls.length) {
      assert.equal(calls[0].targetTabId, 43)
      assert.equal(calls[0].reason, 'active-tab-close')
    }
    vm.runInContext('reconcileNativeWindowHandles([43], { ids: [43], revision: 2, layoutRevision: 2, states: [], activeTabId: 43, validation: { valid: true } })', context)
    assert.equal(calls.length, newerTarget === null ? 1 : 0, 'Snapshot echoes do not replay the handoff')
  }
})

function finishPageLoad(runtime: ReturnType<typeof prepareRuntime>) {
  const start = source.indexOf('      if (observedUrlChanged || loadFinished) {')
  const end = source.indexOf('\n      // Presentation deduplication', start)
  assert.ok(start >= 0 && end > start)
  Object.assign(runtime.context, {
    observedUrlChanged: false,
    loadFinished: true,
    currentActiveTabId: 42,
    observedUrl: 'https://example.com/',
    createdChatFocusAwaitingObservedUrlRef: { current: new Set<number>() },
  })
  vm.runInContext(ts.transpileModule(source.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText, runtime.context)
}

test('a load completion already mirrored into chrome still performs its keyboard handoff', () => {
  const runtime = prepareRuntime()
  requestBrowserFocus(42, 'page')
  let observe!: (state: object) => void
  Object.assign(runtime.context, {
    getActiveWebContents: () => ({ id: 42, observeState: (listener: typeof observe) => { observe = listener; return () => {} } }),
    buildNewtabCommands: () => ({ observeStateUrl: () => false }),
    manager: {}, logTabSelectionDebug() {}, refreshTabPresentation() {},
    observedActiveTabUrlByIdRef: { current: new Map([[42, 'https://example.com/']]) },
    createdChatFocusAwaitingObservedUrlRef: { current: new Set() },
    previousLoadingRef: { current: true }, previousActiveTabIdRef: { current: 42 },
    browserPresentation: { getLatest: () => ({ ready: true, loading: false, loadProgress: 1,
      canGoBack: false, canGoForward: false, devToolsOpened: false, title: 'Typing page',
      currentUrl: 'https://example.com/', tabs: [] }), publish: () => { throw Error('No chrome change expected') } },
  })
  const start = source.indexOf('  React.useEffect(() => {\n    const activeWebContents = getActiveWebContents()')
  const end = source.indexOf('\n  const loadAddress', start)
  vm.runInContext(ts.transpileModule(source.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, runtime.context)
  observe({ url: 'https://example.com/', title: 'Typing page', loading: false, loadProgress: 1 })
  assert.equal(runtime.attempts.length, 1)
  assert.equal(runtime.context.previousLoadingRef.current, false)
  observe({ url: 'https://example.com/', title: 'Typing page', loading: false, loadProgress: 1 })
  assert.equal(runtime.attempts.length, 1, 'duplicate state does not replay focus')
  runtime.cleanup()
})

test('load completion retries pending native attachment with the original request', () => {
  const runtime = prepareRuntime()
  vm.runInContext("scheduleActiveContentViewFocus({ reason: 'active-tab-navigation', targetTabId: 42, targetUrl: 'https://example.com/' })", runtime.context)
  const pending = runtime.pending.current
  const intent = getBrowserFocusIntent()
  finishPageLoad(runtime)
  assert.equal(runtime.attempts.length, 2)
  assert.equal(runtime.attempts[1], pending)
  assert.equal(getBrowserFocusIntent(), intent)
})

test('a newly attached document recovers completed focus without creating another intent', () => {
  const runtime = prepareRuntime()
  const intent = requestBrowserFocus(42, 'page')
  finishPageLoad(runtime)
  assert.equal(runtime.attempts.length, 1)
  assert.equal(getBrowserFocusIntent(), intent)
})

test('late load completion cannot steal newer search, chrome or another tab focus', () => {
  for (const [tabId, target] of [[42, 'address-bar'], [42, 'browser-chrome'], [99, 'page']] as const) {
    const runtime = prepareRuntime()
    const intent = requestBrowserFocus(tabId, target)
    finishPageLoad(runtime)
    assert.equal(runtime.attempts.length, 0)
    assert.equal(getBrowserFocusIntent(), intent)
  }
})
