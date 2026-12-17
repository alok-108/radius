import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import ts from 'typescript'
import { ProfileSpacesController } from '../../src/main/features/profiles/window-manager/profile-spaces-controller'
import * as channels from '../../src/shared/tabs/tab-tearout'

const nodeRequire = createRequire(import.meta.url)
const root = resolve(import.meta.dirname, '../..')

test('native cancellation before preview allocation returns normally without creating a panel', async () => {
  const h = harness()
  const result = await h.call(channels.TEAROUT_PREVIEW_BEGIN_CHANNEL, {
    nativeDragOperationId: 'ended', tab: h.tab,
    pointer: { x: 100, y: 100 }, tabRect: { x: 100, y: 100, width: 200, height: 30 },
  })
  assert.deepEqual(result, { previewSessionId: '', cancelled: true })
  assert.equal(h.panels.length, 0)
  assert.equal(h.created.length, 0)
})

test('native ownership retirement at claim cancels the allocated preview without an IPC failure', async () => {
  const h = harness()
  const pointer = { x: 100, y: 100 }, tabRect = { x: 100, y: 100, width: 200, height: 30 }
  h.setNativeSource({ tabIds: [81], docked: false, pointer, tabRect, tabSnapshotDataUrl: 'data:image/png;base64,AA==' })
  h.rejectNativeClaim()
  const result = await h.call(channels.TEAROUT_PREVIEW_BEGIN_CHANNEL, {
    nativeDragOperationId: 'ended-at-claim', tab: { ...h.tab, tabId: 81 }, pointer, tabRect,
  })
  assert.deepEqual(result, { previewSessionId: '', cancelled: true })
  assert.equal(h.created.length, 0)
  assert.ok(h.panels.some(p => p.method === 'endPreview'))
  assert.ok(!h.panels.some(p => p.method === 'beginLift' || p.method === 'performHapticFeedback'))
})

test('a non-native drag that begins lifting lifts its preview at once; one that begins reordering does not', async () => {
  const pointer = { x: 150, y: 120 }, tabRect = { x: 110, y: 110, width: 200, height: 36 }
  const lifting = harness()
  const { previewSessionId } = await lifting.call(channels.TEAROUT_PREVIEW_BEGIN_CHANNEL, {
    tab: lifting.tab, pointer, tabRect, initialPhase: 'lifting',
  })
  assert.ok(previewSessionId)
  assert.deepEqual(lifting.panels.filter(p => p.method === 'beginLift').map(p => p.args[0]), [previewSessionId])

  const reordering = harness()
  await reordering.begin()
  assert.ok(reordering.panels.some(p => p.method === 'startPreview'))
  assert.ok(!reordering.panels.some(p => p.method === 'beginLift'))
})

test('pane preparation carries one native ID and never snapshots the full split window', async () => {
  const h = harness()
  const pointer = { x: 100, y: 100 }, tabRect = { x: 100, y: 100, width: 200, height: 30 }
  h.setNativeSource({ kind: 'pane', tabIds: [81], docked: true, pointer, tabRect, tabSnapshotDataUrl: 'data:image/png;base64,AA==' })
  const result = await h.call(channels.TEAROUT_PREVIEW_BEGIN_CHANNEL, {
    nativeDragOperationId: 'pane', tab: { ...h.tab, tabId: 81 }, pointer, tabRect,
  })
  assert.deepEqual(result.sourceTabIds, [81])
  const options = h.panels.find(p => p.method === 'startPreview')!.args[2] as any
  assert.equal(options.windowSnapshotDataUrl, undefined)
  assert.equal('splitDropZonesEnabled' in options, false)
  assert.equal(options.sourceAlreadyLifted, true)
  assert.equal(h.call(channels.TEAROUT_PREVIEW_GET_SPLIT_INTENT_CHANNEL, result), null)
  await assert.rejects(h.call(channels.TEAROUT_PREVIEW_COMMIT_CHANNEL, {
    previewSessionId: result.previewSessionId, tab: { ...h.tab, tabId: 81 },
    tabs: [{ ...h.tab, tabId: 81 }, { ...h.tab, tabId: 82 }],
  }), /must match the native drag payload/)
  assert.equal(h.created.length, 0)
  await h.call(channels.TEAROUT_PREVIEW_CANCEL_CHANNEL, result)
})

test('native cancellation during asynchronous window capture allocates nothing', async () => {
  const h = harness()
  const pointer = { x: 100, y: 100 }, tabRect = { x: 100, y: 100, width: 200, height: 30 }
  h.setNativeSource({ tabIds: [81, 82], docked: true, pointer, tabRect, tabSnapshotDataUrl: 'data:image/png;base64,AA==' })
  let resume!: () => void
  h.delayCapture(new Promise<void>(resolve => { resume = resolve }))
  const pending = h.call(channels.TEAROUT_PREVIEW_BEGIN_CHANNEL, {
    nativeDragOperationId: 'short-drag', tab: { ...h.tab, tabId: 81 }, pointer, tabRect,
  })
  h.setNativeSource(null)
  resume()
  assert.deepEqual(await pending, { previewSessionId: '', cancelled: true })
  assert.equal(h.panels.length, 0)
  assert.equal(h.created.length, 0)
})

for (const samples of [0, 1, 2]) {
  test(`release resolves another sidebar with ${samples} preceding pointer samples`, async () => {
    const h = harness(), target = h.addWindow()
    h.setNativeTarget(target.id, { orientation: 'vertical',
      tabBarRect: { x: 1400, y: 100, width: 220, height: 80 },
      slots: [{ rect: { x: 1400, y: 100, width: 220, height: 34 }, tabIds: [1] }] })
    const tab = { ...h.tab, tabId: 81 }, tabRect = { x: 100, y: 100, width: 200, height: 30 }
    const source = { tabIds: [81], docked: true, pointer: { x: 100, y: 100 }, tabRect,
      tabSnapshotDataUrl: 'data:image/png;base64,AA==' }
    h.setNativeSource(source)
    const { previewSessionId } = await h.call(channels.TEAROUT_PREVIEW_BEGIN_CHANNEL, {
      nativeDragOperationId: 'release-audit', tab, pointer: source.pointer, tabRect,
    })
    const pointer = { x: 1450, y: 120 }
    h.setNativeSource({ ...source, pointer, docked: false })
    for (let i = 0; i < samples; i++) h.call(channels.TEAROUT_PREVIEW_UPDATE_CHANNEL,
      { previewSessionId, pointer, phase: 'lifting' })
    const commit = h.call(channels.TEAROUT_PREVIEW_COMMIT_CHANNEL, { previewSessionId, tab })
    void commit.catch(() => {})
    assert.equal(h.created.length, 0, 'handoff must not consume destination resolution')
    assert.ok(h.targetEvents.some(event => event.action === 'enter'))
    assert.ok(h.targetEvents.some(event => event.action === 'commit'))
    assert.equal(h.panels.filter(p => p.method === 'performHapticFeedback').length, 1)
    h.call(channels.TEAROUT_TARGET_ADOPTED_CHANNEL, { previewSessionId }, target)
    await commit
  })
}

// Run the actual main-process handlers; fake only Electron and the native panel.
function harness(spaceCount = 1) {
  const handlers = new Map<string, Function>()
  const timers = new Map<Function, number>()
  let now = 0
  const windows = new Map<number, FakeWindow>()
  const hosts = new Map<number, FakeWindow>()
  const created: FakeWindow[] = []
  const panels: Array<{ method: string; args: unknown[] }> = []
  const nativeTargets = new Map<number, unknown>()
  const targetEvents: Array<{ action: string }> = []
  let targetAccepts = true
  let nativeSource: unknown = null
  let nextId = 1
  let theme: { accentColor: string; dark: boolean } | undefined
  let creationError: Error | undefined
  let pendingAtBootstrap: boolean | undefined
  let capture = async () => ({ isEmpty: () => true })
  class FakeWindow extends EventEmitter {
    id = nextId++
    destroyed = false
    visible = true
    url = 'file:///fixture/renderer/index.html'
    bounds = { x: 100, y: 100, width: 1200, height: 800 }
    sent: Array<{ channel: string; payload: unknown }> = []
    nativeTabIds: number[] = []
    getBrowserTabs() { return this.nativeTabIds.map((id) => ({ id })) }
    webContents = Object.assign(new EventEmitter(), {
      capturePage: () => capture(),
      send: (channel: string, payload: unknown) => this.sent.push({ channel, payload }),
      isDestroyed: () => this.destroyed,
      getURL: () => this.url,
    })
    constructor() { super(); windows.set(this.id, this) }
    static fromId(id: number) { return windows.get(id) ?? null }
    static fromWebContents(sender: unknown) {
      return [...windows.values()].find((window) => window.webContents === sender) ?? null
    }
    getBounds() { return { ...this.bounds } }
    getNativeWindowHandle() { return Buffer.from([this.id]) }
    isDestroyed() { return this.destroyed }
    isMinimized() { return false }
    isVisible() { return this.visible }
    showInactive() { this.visible = true }
    show() { this.visible = true }
    close() {
      if (this.destroyed) return
      this.destroyed = true
      windows.delete(this.id)
      main.cleanupTabTearOutState(this.id)
      this.emit('closed')
    }
  }
  let rejectNativeClaim = false
  const bridge = new Proxy({}, {
    get: (_target, method: string) => (...args: unknown[]) => {
      panels.push({ method, args })
      return method === 'getSplitDropZoneIntent' ? 'right' : true
    },
  })
  const modules = new Map<string, any>()
  function load(path: string): any {
    if (modules.has(path)) return modules.get(path)
    const source = readFileSync(path, 'utf8')
    const code = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText
    const module = { exports: {} }
    const require = (name: string) => {
      if (name === 'electron') return {
        BrowserWindow: FakeWindow,
        ipcMain: {
          handle: (channel: string, handler: Function) => handlers.set(channel, handler),
          on: (channel: string, handler: Function) => handlers.set(channel, handler),
        },
        screen: { getCursorScreenPoint: () => ({ x: 150, y: 120 }) },
      }
      if (name.endsWith('/native-tab-tearout-preview-bridge')) return { createNativeTabTearOutPreviewBridge: () => bridge }
      if (name.endsWith('/profile-space-presentation')) return {
        profileSpaceHost: (window: FakeWindow) => hosts.get(window.id) ?? window,
        activeProfileSpaceWindow: (window: FakeWindow) => window,
      }
      if (name.endsWith('/native-browser-shell')) return {
        getNativeBrowserShellTheme: () => theme,
        getNativeBrowserShellTearOutTargetLayout: (id: number) => nativeTargets.get(id),
        nativeBrowserShellTearOutSource: (_window: number, _operation: string, _tab: number, action: string) =>
          action === 'claim' && rejectNativeClaim ? null : nativeSource,
        updateNativeBrowserShellTearOutTarget: (_id: number, event: { action: string }) => {
          targetEvents.push(event); return targetAccepts
        },
      }
      if (name.endsWith('/native-sidebar-overlay-bridge')) return {
        getNativeSidebarOverlayBridge: () => ({ setSuppressedForNativeTarget() {} }),
      }
      if (name.endsWith('/tab-tearout-snapshot')) return { captureTearOutContentSnapshot: async () => undefined }
      if (name.endsWith('/native-appearance')) return { getNativeAppearanceForWindow: () => 'dark' }
      if (name.endsWith('/tab-tearout-debug-store')) return { getTabTearOutDebugConfig: () => ({}) }
      if (name.startsWith('@main/')) return load(resolve(root, 'src/main', name.slice(6) + '.ts'))
      if (name.startsWith('@shared/')) return load(resolve(root, 'src/shared', name.slice(8) + '.ts'))
      if (name.startsWith('.')) return load(resolve(dirname(path), name + '.ts'))
      return nodeRequire(name)
    }
    new Function('require', 'module', 'exports', 'setTimeout', 'clearTimeout', code)(
      require, module, module.exports,
      (callback: Function, delay = 0) => { timers.set(callback, now + delay); return callback },
      (callback: Function) => timers.delete(callback),
    )
    modules.set(path, module.exports)
    return module.exports
  }
  const main = load(resolve(root, 'src/main/features/tabs/tab-tearout.ts'))
  const source = new FakeWindow()
  const call = (channel: string, request: unknown = {}, window = source) => {
    const event = { sender: window.webContents, returnValue: undefined }
    const result = handlers.get(channel)!(event, request)
    return channel === channels.TEAROUT_HAS_PENDING_CHANNEL ? event.returnValue : result
  }
  const spaceIds = new Map<FakeWindow, string>()
  const companions: FakeWindow[] = []
  const spaces = new ProfileSpacesController<FakeWindow>({
    spaceId: window => spaceIds.get(window) ?? 'space-0',
    hasSpace: () => true,
    create: () => { throw new Error('Unexpected selection') },
    ready: async () => {}, present: async () => {}, selected: () => {},
    collection: {
      canPrepare: window => !main.hasPendingTabTearOut(window.id),
      ids: () => Array.from({ length: spaceCount }, (_, i) => `space-${i}`),
      create: id => { const window = new FakeWindow(); spaceIds.set(window, id); companions.push(window); return window },
      discard: window => window.close(), changed: () => {},
    },
  })
  main.registerTabTearOutHandlers((options: any) => {
    if (creationError) throw creationError
    const target = new FakeWindow()
    target.bounds = options.bounds
    target.visible = options.show
    target.url = 'about:blank'
    created.push(target)
    options.beforeLoad?.(target)
    pendingAtBootstrap = call(channels.TEAROUT_HAS_PENDING_CHANNEL, {}, target)
    void spaces.prepareSurface(target).catch(() => {})
    return target
  }, () => 'production-profile-copy', () => [...windows.values()], (target: FakeWindow) => { void spaces.prepareSurface(target).catch(() => {}) })
  const tab = { id: 81, active: true, title: 'Existing chat', url: 'radius://chat/?id=fixture', favicons: [] }
  const begin = () => call(channels.TEAROUT_PREVIEW_BEGIN_CHANNEL, {
    tab, pointer: { x: 150, y: 120 }, tabRect: { x: 110, y: 110, width: 200, height: 36 },
    initialPhase: 'reordering',
  })
  return {
    source, created, panels, timers, tab, call, begin, spaces, companions,
    setNativeSource: (value: unknown) => { nativeSource = value },
    rejectNativeClaim: () => { rejectNativeClaim = true },
    targetEvents,
    setNativeTarget: (id: number, layout: unknown) => nativeTargets.set(id, layout),
    setTargetAccepts: (accepts: boolean) => { targetAccepts = accepts },
    queueAdoption: main.queuePendingTabAdoption,
    setTheme: (value: { accentColor: string; dark: boolean }) => { theme = value },
    addWindow: () => new FakeWindow(),
    setHost: (host: FakeWindow) => { hosts.set(source.id, host); source.visible = false },
    pendingAtBootstrap: () => pendingAtBootstrap,
    documentReady: (window = created[0]) => {
      window.url = 'file:///fixture/renderer/index.html'
      window.webContents.emit('dom-ready')
    },
    advanceTime: (ms: number) => {
      now += ms
      for (const [callback, deadline] of [...timers]) {
        if (deadline <= now) { timers.delete(callback); callback() }
      }
    },
    expireTimers: () => {
      for (const callback of [...timers.keys()]) { timers.delete(callback); callback() }
    },
    failCreation: (error: Error) => { creationError = error },
    delayCapture: (promise: Promise<void>) => { capture = async () => { await promise; return { isEmpty: () => true } } },
  }
}

test('tearout preview uses the moved visible Space host while the source retains tab ownership', async () => {
  const h = harness()
  const host = h.addWindow()
  h.setHost(host)
  h.setTheme({ accentColor: '#a26cd4', dark: false })
  host.bounds = { x: 700, y: 350, width: 1400, height: 900 }
  const { previewSessionId } = await h.begin()
  const start = h.panels.find(entry => entry.method === 'startPreview')!
  assert.equal((start.args[2] as { sourceAlreadyLifted: boolean }).sourceAlreadyLifted, false)
  assert.deepEqual(start.args[1], host.getNativeWindowHandle())
  assert.equal((start.args[2] as { accentColor: string }).accentColor, '#a26cd4')
  assert.equal((start.args[2] as { appearance: string }).appearance, 'light')
  assert.equal(h.call(channels.TEAROUT_PREVIEW_GET_SPLIT_INTENT_CHANNEL, { previewSessionId }), null)
  assert.equal(h.call(channels.TEAROUT_PREVIEW_GET_SPLIT_INTENT_CHANNEL, { previewSessionId }, host), null)
  h.call(channels.TEAROUT_PREVIEW_COMMIT_CHANNEL, { previewSessionId })
  assert.equal(h.created[0].bounds.width, host.bounds.width)
  assert.equal(h.created[0].bounds.height, host.bounds.height)
  assert.equal(h.source.destroyed, false)
})

test('reorder, lift and cancellation allocate no BrowserWindow or legacy split target', async () => {
  const h = harness()
  const { previewSessionId } = await h.begin()
  assert.equal(h.created.length, 0, 'begin must not restore a hidden copy of the persistent profile')
  h.call(channels.TEAROUT_PREVIEW_UPDATE_CHANNEL, { previewSessionId, phase: 'reordering', pointer: { x: 200, y: 120 } })
  h.call(channels.TEAROUT_PREVIEW_BEGIN_LIFT_CHANNEL, { previewSessionId })
  h.call(channels.TEAROUT_PREVIEW_UPDATE_CHANNEL, { previewSessionId, pointer: { x: 500, y: 300 } })
  assert.equal(h.call(channels.TEAROUT_PREVIEW_GET_SPLIT_INTENT_CHANNEL, { previewSessionId }), null)
  h.call(channels.TEAROUT_PREVIEW_CANCEL_CHANNEL, { previewSessionId })
  assert.equal(h.created.length, 0)
  assert.equal(h.source.destroyed, false)
  assert.ok(h.panels.some((entry) => entry.method === 'startPreview'))
  assert.ok(h.panels.some((entry) => entry.method === 'cancelPreview'))
  assert.ok(h.panels.every((entry) => entry.method !== 'getSplitDropZoneIntent'),
    'never poll an older addon that could still return a split magnet')
})

test('a new-window drop allocates once at release and exposes adoption before bootstrap', async () => {
  const h = harness()
  const { previewSessionId } = await h.begin()
  h.call(channels.TEAROUT_PREVIEW_UPDATE_CHANNEL, { previewSessionId, pointer: { x: 500, y: 300 } })
  h.call(channels.TEAROUT_PREVIEW_COMMIT_CHANNEL, { previewSessionId, closeSourceWindow: true, transferToken: 'transfer' })
  assert.equal(h.created.length, 1)
  const target = h.created[0]
  assert.deepEqual(target.bounds, { x: 460, y: 290, width: 1200, height: 800 })
  assert.equal(h.pendingAtBootstrap(), true)
  assert.equal(h.source.destroyed, false, 'source survives until the adoption ACK')
  assert.equal(target.visible, false)
  h.call(channels.TEAROUT_PREVIEW_COMMIT_CHANNEL, { previewSessionId })
  assert.equal(h.created.length, 1)
  const pending = h.call(channels.TEAROUT_CONSUME_PENDING_CHANNEL, {}, target)
  assert.equal(pending.tab.id, 81)
  assert.equal(pending.transferToken, 'transfer')
  assert.deepEqual(h.call(channels.TEAROUT_CONSUME_PENDING_CHANNEL, {}, target), pending,
    'retain the transfer receipt until its authenticated native ACK')
  h.call(channels.TEAROUT_TARGET_ADOPTED_CHANNEL, { previewSessionId, transferToken: 'transfer' }, target)
  assert.equal(target.visible, true)
  assert.equal(target.destroyed, false)
  assert.equal(h.source.destroyed, true)
  assert.equal(h.timers.size, 0)
})

test('a drop into an existing split row allocates no window and uses tab-aligned insertion', async () => {
  const h = harness()
  const target = h.addWindow()
  h.call(channels.TEAROUT_TARGET_BAR_LAYOUT_CHANNEL, {
    tabBarRect: { x: 1400, y: 100, width: 600, height: 40 },
    slots: [
      { rect: { x: 1400, y: 100, width: 200, height: 40 }, tabIds: [1, 2] },
      { rect: { x: 1600, y: 100, width: 200, height: 40 }, tabIds: [3] },
    ],
  }, target)
  const { previewSessionId } = await h.begin()
  h.call(channels.TEAROUT_PREVIEW_UPDATE_CHANNEL, { previewSessionId, pointer: { x: 1650, y: 120 } })
  assert.equal(h.call(channels.TEAROUT_PREVIEW_GET_SPLIT_INTENT_CHANNEL, { previewSessionId }), null,
    'a cross-window target takes precedence over a stale source split magnet')
  h.call(channels.TEAROUT_PREVIEW_COMMIT_CHANNEL, { previewSessionId, closeSourceWindow: true })
  const pending = h.call(channels.TEAROUT_CONSUME_PENDING_CHANNEL, {}, target)
  assert.equal(pending.insertionIndex, 2)
  assert.equal(h.created.length, 0)
  assert.equal(h.source.destroyed, false)
  h.call(channels.TEAROUT_TARGET_ADOPTED_CHANNEL, { previewSessionId }, target)
  assert.equal(h.source.destroyed, true)
  assert.equal(target.destroyed, false)
})

test('a zero-size tab bar (collapsed sidebar) evicts that window as a drop target', async () => {
  const h = harness()
  const target = h.addWindow()
  const expanded = {
    tabBarRect: { x: 1400, y: 100, width: 600, height: 40 },
    slots: [{ rect: { x: 1400, y: 100, width: 200, height: 40 }, tabIds: [1] }],
  }
  h.call(channels.TEAROUT_TARGET_BAR_LAYOUT_CHANNEL, expanded, target)
  h.call(channels.TEAROUT_TARGET_BAR_LAYOUT_CHANNEL, {
    tabBarRect: { ...expanded.tabBarRect, width: 0 }, slots: [], orientation: 'vertical',
  }, target)
  const { previewSessionId } = await h.begin()
  h.call(channels.TEAROUT_PREVIEW_UPDATE_CHANNEL, { previewSessionId, pointer: { x: 1450, y: 120 } })
  h.call(channels.TEAROUT_PREVIEW_COMMIT_CHANNEL, { previewSessionId })
  assert.equal(h.call(channels.TEAROUT_CONSUME_PENDING_CHANNEL, {}, target), null,
    'the stale expanded layout must not receive the drop')
  assert.equal(h.created.length, 1, 'the drop opens a new window instead')
})

test('a busy native drag owner rejects incoming hover without hiding the floating preview', async () => {
  const h = harness()
  const target = h.addWindow()
  h.setNativeTarget(target.id, {
    orientation: 'vertical', tabBarRect: { x: 1400, y: 100, width: 220, height: 80 },
    slots: [{ rect: { x: 1400, y: 100, width: 220, height: 34 }, tabIds: [1] }],
  })
  const { previewSessionId } = await h.begin()
  const update = () => h.call(channels.TEAROUT_PREVIEW_UPDATE_CHANNEL,
    { previewSessionId, pointer: { x: 1450, y: 120 } })
  const opacity = () => (h.panels.filter(p=>p.method==='updatePreview').at(-1)?.args[1] as any)?.alphaOverride
  h.setTargetAccepts(false)
  update()
  assert.equal(h.targetEvents[0]?.action, 'enter')
  assert.notEqual(opacity(), 0, 'rejection must not hide the existing floating presentation')
  assert.equal(h.call(channels.TEAROUT_PREVIEW_GET_SPLIT_INTENT_CHANNEL, { previewSessionId }), null)
  h.setTargetAccepts(true)
  update()
  assert.equal(opacity(), 0)
  assert.equal(h.call(channels.TEAROUT_PREVIEW_GET_SPLIT_INTENT_CHANNEL, { previewSessionId }), null)
  h.setTargetAccepts(false)
  update()
  assert.equal(opacity(), 1)
  assert.equal(h.targetEvents.at(-1)?.action, 'leave')
  assert.equal(h.created.length, 0)
  await h.call(channels.TEAROUT_PREVIEW_CANCEL_CHANNEL, { previewSessionId })
})

test('retired split targets cannot be read from another window or an ended preview', async () => {
  const h = harness()
  const { previewSessionId } = await h.begin()
  const otherWindow = h.addWindow()
  assert.equal(h.call(channels.TEAROUT_PREVIEW_GET_SPLIT_INTENT_CHANNEL, { previewSessionId }, otherWindow), null)
  h.call(channels.TEAROUT_PREVIEW_CANCEL_CHANNEL, { previewSessionId })
  assert.equal(h.call(channels.TEAROUT_PREVIEW_GET_SPLIT_INTENT_CHANNEL, { previewSessionId }), null)
})

test('a failed window constructor rejects commit and releases the preview for source rollback', async () => {
  const h = harness()
  const { previewSessionId } = await h.begin()
  h.failCreation(new Error('constructor failed'))
  await assert.rejects(h.call(channels.TEAROUT_PREVIEW_COMMIT_CHANNEL, { previewSessionId }), /constructor failed/)
  assert.equal(h.source.destroyed, false)
  assert.equal(h.created.length, 0)
  assert.equal(h.timers.size, 0)
  assert.ok(h.panels.some((entry) => entry.method === 'cancelPreview'))
  await assert.rejects(h.call(channels.TEAROUT_PREVIEW_COMMIT_CHANNEL, { previewSessionId }), /No tear-out preview/)
})

test('source close during capture cannot create an orphan preview or hidden window', async () => {
  const h = harness()
  let release!: () => void
  h.delayCapture(new Promise<void>((resolve) => { release = resolve }))
  const begin = h.begin()
  h.source.close()
  release()
  await assert.rejects(begin, /source window closed/)
  assert.equal(h.created.length, 0)
  assert.equal(h.panels.length, 0)
})

test('an unconsumed timeout rejects the handoff without transferring or recreating source tabs', async () => {
  const h = harness()
  const { previewSessionId } = await h.begin()
  const commit = h.call(channels.TEAROUT_PREVIEW_COMMIT_CHANNEL, { previewSessionId, closeSourceWindow: true })
  h.documentReady()
  h.expireTimers()
  await assert.rejects(commit, /not accepted/)
  assert.equal(h.call(channels.TEAROUT_CONSUME_PENDING_CHANNEL), null)
  assert.equal(h.source.destroyed, false)
  assert.equal(h.created[0].destroyed, true)
})

test('a slow destination that consumed its transfer survives the timeout and can ACK later', async () => {
  const h = harness()
  const { previewSessionId } = await h.begin()
  h.call(channels.TEAROUT_PREVIEW_COMMIT_CHANNEL, { previewSessionId, closeSourceWindow: true })
  const target = h.created[0]
  h.documentReady()
  h.call(channels.TEAROUT_CONSUME_PENDING_CHANNEL, {}, target)
  h.expireTimers()
  assert.equal(target.destroyed, false, 'a timer must not destroy already transferred native tabs')
  assert.equal(h.source.destroyed, false)
  assert.equal(h.call(channels.TEAROUT_CONSUME_PENDING_CHANNEL), null, 'do not duplicate a consumed transfer')
  h.call(channels.TEAROUT_TARGET_ADOPTED_CHANNEL, { previewSessionId }, target)
  assert.equal(target.visible, true)
  assert.equal(target.destroyed, false)
  assert.equal(h.source.destroyed, true)
  assert.equal(h.timers.size, 0)
  assert.equal(target.webContents.eventNames().length, 0)
  assert.equal(target.listenerCount('closed'), 0)
})

test('a late drag cancellation cannot close a destination that already claimed the transfer', async () => {
  const h = harness()
  const { previewSessionId } = await h.begin()
  h.call(channels.TEAROUT_PREVIEW_COMMIT_CHANNEL, { previewSessionId, closeSourceWindow: true })
  const target = h.created[0]
  h.call(channels.TEAROUT_CONSUME_PENDING_CHANNEL, {}, target)
  h.call(channels.TEAROUT_PREVIEW_CANCEL_CHANNEL, { previewSessionId })
  assert.equal(target.destroyed, false)
  assert.equal(h.source.destroyed, false)
  h.call(channels.TEAROUT_TARGET_ADOPTED_CHANNEL, { previewSessionId }, target)
  assert.equal(target.visible, true)
  assert.equal(h.source.destroyed, true)
})

test('a cold group destination bounds startup separately from receiver acknowledgement', async () => {
  const h = harness()
  const { previewSessionId } = await h.begin()
  const group = { id: 'project-group', nativeGroupId: 7, tabs: [{ webContentsId: 81 }, { webContentsId: 82 }] }
  h.call(channels.TEAROUT_PREVIEW_COMMIT_CHANNEL, { previewSessionId, group, closeSourceWindow: true })
  const target = h.created[0]
  assert.equal(h.timers.size, 1)
  target.webContents.emit('dom-ready') // Constructor's about:blank is not shell readiness.
  h.advanceTime(6_000)
  h.call(channels.TEAROUT_PREVIEW_CANCEL_CHANNEL, { previewSessionId })
  assert.equal(h.timers.size, 1)
  assert.equal(target.destroyed, false)
  assert.equal(h.call(channels.TEAROUT_HAS_PENDING_CHANNEL, {}, target), true)
  assert.equal(h.call(channels.TEAROUT_CONSUME_PENDING_CHANNEL), null)

  h.documentReady()
  assert.equal(h.timers.size, 1)
  h.advanceTime(4_999)
  assert.equal(target.destroyed, false)
  const pending = h.call(channels.TEAROUT_CONSUME_PENDING_CHANNEL, {}, target)
  assert.deepEqual(pending.group, group)
  assert.equal(h.timers.size, 1, 'a claim is not a transfer ACK')
  h.advanceTime(30_000)
  h.call(channels.TEAROUT_TARGET_ADOPTED_CHANNEL, { previewSessionId }, target)
  assert.equal(target.visible, true)
  assert.equal(h.source.destroyed, true)
  assert.equal(target.webContents.eventNames().length, 0)
  assert.equal(target.listenerCount('closed'), 0)
})

for (const failure of ['main-frame load', 'renderer gone', 'window closed'] as const) {
  test(`an unconsumed destination ${failure} rejects the handoff without waiting for document readiness`, async () => {
    const h = harness()
    const { previewSessionId } = await h.begin()
    const commit = h.call(channels.TEAROUT_PREVIEW_COMMIT_CHANNEL, { previewSessionId, closeSourceWindow: true })
    const target = h.created[0]
    if (failure === 'main-frame load') target.webContents.emit('did-fail-load', {}, -105, 'failed', target.url, true)
    else if (failure === 'renderer gone') target.webContents.emit('render-process-gone', {}, { reason: 'crashed' })
    else target.close()
    await assert.rejects(commit, /not accepted/)
    assert.equal(h.call(channels.TEAROUT_CONSUME_PENDING_CHANNEL), null, 'source retained its handles')
    assert.equal(h.source.destroyed, false)
    assert.equal(target.destroyed, true)
    assert.equal(h.timers.size, 0)
    assert.equal(target.webContents.eventNames().length, 0)
    assert.equal(target.listenerCount('closed'), 0)
    h.documentReady(target)
    h.advanceTime(10_000)
    assert.equal(h.call(channels.TEAROUT_CONSUME_PENDING_CHANNEL), null)
  })
}

test('subframe failure or a superseded load does not cancel the destination shell', async () => {
  const h = harness()
  const { previewSessionId } = await h.begin()
  const commit = h.call(channels.TEAROUT_PREVIEW_COMMIT_CHANNEL, { previewSessionId })
  const target = h.created[0]
  target.webContents.emit('did-fail-load', {}, -105, 'failed', target.url, false)
  target.webContents.emit('did-fail-load', {}, -3, 'aborted', target.url, true)
  assert.equal(target.destroyed, false)
  h.documentReady()
  h.advanceTime(30_000)
  assert.equal(target.destroyed, true, 'a ready but unconsumed shell still expires')
  assert.equal(h.call(channels.TEAROUT_CONSUME_PENDING_CHANNEL), null)
  assert.equal(target.webContents.eventNames().length, 0)
  await assert.rejects(commit, /not accepted/)
})

test('a consumed transfer is not rolled back by a later host renderer failure', async () => {
  const h = harness()
  const { previewSessionId } = await h.begin()
  h.call(channels.TEAROUT_PREVIEW_COMMIT_CHANNEL, { previewSessionId, closeSourceWindow: true })
  const target = h.created[0]
  h.call(channels.TEAROUT_CONSUME_PENDING_CHANNEL, {}, target)
  target.webContents.emit('render-process-gone', {}, { reason: 'crashed' })
  assert.equal(target.destroyed, false)
  assert.equal(h.call(channels.TEAROUT_CONSUME_PENDING_CHANNEL), null)
  assert.ok(target.webContents.eventNames().length > 0, 'continue watching until the actual ACK')
  h.call(channels.TEAROUT_TARGET_ADOPTED_CHANNEL, { previewSessionId }, target)
  assert.equal(target.visible, true)
  assert.equal(h.source.destroyed, true)
})

test('closing the source during destination loading releases its listeners and pending state', async () => {
  const h = harness()
  const { previewSessionId } = await h.begin()
  const commit = h.call(channels.TEAROUT_PREVIEW_COMMIT_CHANNEL, { previewSessionId })
  const target = h.created[0]
  h.source.close()
  assert.equal(target.destroyed, true)
  assert.equal(h.timers.size, 0)
  assert.equal(target.webContents.eventNames().length, 0)
  assert.equal(target.listenerCount('closed'), 0)
  assert.equal(h.call(channels.TEAROUT_CONSUME_PENDING_CHANNEL, {}, target), null)
  await assert.rejects(commit, /not accepted/)
})

test('closing an existing destination rejects the handoff and leaves the source alive', async () => {
  const h = harness()
  const target = h.addWindow()
  h.call(channels.TEAROUT_TARGET_BAR_LAYOUT_CHANNEL, {
    tabBarRect: { x: 1400, y: 100, width: 600, height: 40 },
    slots: [{ rect: { x: 1400, y: 100, width: 200, height: 40 }, tabIds: [1] }],
  }, target)
  const { previewSessionId } = await h.begin()
  h.call(channels.TEAROUT_PREVIEW_UPDATE_CHANNEL, { previewSessionId, pointer: { x: 1650, y: 120 } })
  const commit = h.call(channels.TEAROUT_PREVIEW_COMMIT_CHANNEL, { previewSessionId, closeSourceWindow: true })
  assert.equal(h.timers.size, 1, 'an existing shell is already ready')
  target.close()
  await assert.rejects(commit, /not accepted/)
  assert.equal(h.call(channels.TEAROUT_CONSUME_PENDING_CHANNEL), null)
  assert.equal(h.source.destroyed, false)
  assert.equal(h.timers.size, 0)
  assert.equal(target.webContents.eventNames().length, 0)
})

test('claiming a rejected native transfer does not strand the source or leak a hidden window', async () => {
  const h = harness()
  h.source.nativeTabIds = [81]
  const { previewSessionId } = await h.begin()
  const receipt = { previewSessionId, transferToken: 'failed-transfer' }
  const commit = h.call(channels.TEAROUT_PREVIEW_COMMIT_CHANNEL, {
    ...receipt, closeSourceWindow: true,
    tab: { ...h.tab, tabId: 81, webContentsId: 81 },
  })
  const target = h.created[0]
  h.call(channels.TEAROUT_CONSUME_PENDING_CHANNEL, {}, target)
  assert.equal(h.call(channels.TEAROUT_TARGET_FAILED_CHANNEL, receipt, h.source), false)
  assert.equal(h.call(channels.TEAROUT_TARGET_FAILED_CHANNEL,
    { ...receipt, transferToken: 'stale' }, target), false)
  assert.equal(h.call(channels.TEAROUT_TARGET_FAILED_CHANNEL, receipt, target), true)
  await assert.rejects(commit, /not accepted/)
  assert.deepEqual(h.source.nativeTabIds, [81])
  assert.equal(h.source.destroyed, false)
  assert.equal(target.destroyed, true)
  assert.equal(h.call(channels.TEAROUT_HAS_PENDING_CHANNEL, {}, target), false)
  assert.equal(h.timers.size, 0)
})

test('commit resolves on the destination ACK, not window allocation, and preserves new source tabs', async () => {
  const h = harness()
  const { previewSessionId } = await h.begin()
  const receipt = { previewSessionId, transferToken: 'accepted-transfer' }
  let completed = false
  const commit = h.call(channels.TEAROUT_PREVIEW_COMMIT_CHANNEL, { ...receipt, closeSourceWindow: true })
    .then(() => { completed = true })
  await Promise.resolve()
  assert.equal(completed, false)
  const target = h.created[0]
  assert.equal(h.call(channels.TEAROUT_TARGET_FAILED_CHANNEL, receipt, target), false,
    'a presentation error cannot roll back tabs no longer owned by the source')
  h.source.nativeTabIds = [99] // Cmd+T while the destination was loading.
  h.call(channels.TEAROUT_TARGET_ADOPTED_CHANNEL, receipt, target)
  await commit
  assert.equal(completed, true)
  assert.equal(h.source.destroyed, false)
  assert.equal(target.visible, true)
})

test('a claimed but untransferred handoff times out safely against actual native ownership', async () => {
  const h = harness()
  h.source.nativeTabIds = [81]
  const { previewSessionId } = await h.begin()
  const commit = h.call(channels.TEAROUT_PREVIEW_COMMIT_CHANNEL, {
    previewSessionId, closeSourceWindow: true,
    tab: { ...h.tab, tabId: 81, webContentsId: 81 },
  })
  const target = h.created[0]
  h.documentReady()
  h.call(channels.TEAROUT_CONSUME_PENDING_CHANNEL, {}, target)
  h.expireTimers()
  await assert.rejects(commit, /not accepted/)
  assert.deepEqual(h.source.nativeTabIds, [81])
  assert.equal(h.source.destroyed, false)
  assert.equal(target.destroyed, true)
})


test('a six-second renderer startup accepts its tab without eagerly starting the other six Spaces', async () => {
  const h = harness(7)
  h.source.nativeTabIds = [81]
  const { previewSessionId } = await h.begin()
  const commit = h.call(channels.TEAROUT_PREVIEW_COMMIT_CHANNEL, { previewSessionId, closeSourceWindow: true })
  void commit.catch(() => {})
  const target = h.created[0]
  h.documentReady()
  // Exercise refresh and native-page-ready callers as well as construction.
  await h.spaces.prepareSurface(target)
  assert.equal(h.companions.length, 0, 'unrelated Space startup must not compete with tab acceptance')
  h.advanceTime(6_000)
  assert.equal(target.destroyed, false, 'document readiness is not receiver readiness')
  const pending = h.call(channels.TEAROUT_CONSUME_PENDING_CHANNEL, {}, target)
  assert(pending)
  h.source.nativeTabIds = []
  target.nativeTabIds = [81]
  h.call(channels.TEAROUT_TARGET_ADOPTED_CHANNEL, pending, target)
  await commit
  await h.spaces.prepareSurface(target)
  assert.equal(target.visible, true)
  assert.equal(h.companions.length, 0, 'accepted handoffs do not instantiate the catalog')
  await h.spaces.prepareSpace(target, 'space-6')
  assert.equal(h.companions.length, 1, 'only a requested Space is constructed')
  assert.equal(h.timers.size, 0)
  assert.equal(target.listenerCount('closed'), 0)
})

test('a failed cold receiver closes only its destination without starting other Spaces', async () => {
  const h = harness(7)
  h.source.nativeTabIds = [81]
  const { previewSessionId } = await h.begin()
  const commit = h.call(channels.TEAROUT_PREVIEW_COMMIT_CHANNEL, { previewSessionId, closeSourceWindow: true })
  const rejected = assert.rejects(commit, /not accepted/)
  const target = h.created[0]
  await h.spaces.prepareSurface(target)
  h.documentReady()
  h.advanceTime(30_000)
  await rejected
  assert.equal(h.companions.length, 0)
  assert.equal(target.destroyed, true)
  assert.deepEqual(h.source.nativeTabIds, [81])
  assert.equal(h.timers.size, 0)
  assert.equal(target.listenerCount('closed'), 0)
})

test('receiver claims get five seconds once and cannot extend the deadline by polling', async () => {
  const h = harness()
  h.source.nativeTabIds = [81]
  const { previewSessionId } = await h.begin()
  const commit = h.call(channels.TEAROUT_PREVIEW_COMMIT_CHANNEL, {
    previewSessionId, tab: { ...h.tab, webContentsId: 81 }, closeSourceWindow: true,
  })
  const rejected = assert.rejects(commit, /not accepted/)
  const target = h.created[0]
  h.documentReady()
  h.advanceTime(6_000)
  assert.equal(target.destroyed, false)
  h.call(channels.TEAROUT_CONSUME_PENDING_CHANNEL, {}, target)
  h.advanceTime(4_999)
  h.call(channels.TEAROUT_CONSUME_PENDING_CHANNEL, {}, target)
  assert.equal(target.destroyed, false)
  h.advanceTime(1)
  await rejected
  assert.equal(target.destroyed, true)
  assert.deepEqual(h.source.nativeTabIds, [81])
})

test('forty failed cold starts leave no handoff listeners, timers, companions, or lost source tabs', async () => {
  const h = harness(7)
  h.source.nativeTabIds = [81]
  for (let i = 0; i < 40; i++) {
    const { previewSessionId } = await h.begin()
    const commit = h.call(channels.TEAROUT_PREVIEW_COMMIT_CHANNEL, {
      previewSessionId, tab: { ...h.tab, webContentsId: 81 }, closeSourceWindow: true,
    })
    const rejected = assert.rejects(commit, /not accepted/)
    const target = h.created.at(-1)!
    await h.spaces.prepareSurface(target)
    // No dom-ready: even a document that never loads has a startup bound.
    h.advanceTime(30_000)
    await rejected
    assert.equal(target.destroyed, true)
    assert.equal(target.listenerCount('closed'), 0)
    assert.equal(target.webContents.eventNames().length, 0)
    assert.equal(h.timers.size, 0)
    assert.equal(h.companions.length, 0)
    assert.deepEqual(h.source.nativeTabIds, [81])
  }
})


test('external handoffs release the same Space preparation barrier after acceptance', async () => {
  const h = harness(7)
  const target = h.addWindow()
  h.queueAdoption(target, { tab: { ...h.tab, webContentsId: 81 } })
  await h.spaces.prepareSurface(target)
  assert.equal(h.companions.length, 0)
  const pending = h.call(channels.TEAROUT_CONSUME_PENDING_CHANNEL, {}, target)
  h.call(channels.TEAROUT_TARGET_ADOPTED_CHANNEL, pending, target)
  await h.spaces.prepareSurface(target)
  assert.equal(h.companions.length, 0, 'accepted handoffs do not instantiate the catalog')
  await h.spaces.prepareSpace(target, 'space-6')
  assert.equal(h.companions.length, 1)
})
