import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import '../helpers/electron.ts'
import type { BrowserSurfacePopupDeps } from '../../src/main/features/browser-surfaces/browser-surface-popup.ts'
import type { BrowserShellWindowsDeps } from '../../src/main/lib/browser-shell-windows.ts'

// Dynamic, so the stand-in is in place before the modules load.
const { normalizeAction, normalizeInvocation } = await import('../../src/main/features/browser-extensions/lib/action-normalization.ts')
const { extensionActionPopupBrowserSurface } = await import('../../src/main/features/browser-extensions/extension-actions.ts')
const { BrowserSurfacePopupHost } = await import('../../src/main/features/browser-surfaces/browser-surface-popup.ts')
const {
  getFocusedBrowserShellWindow,
  registerBrowserShellAuxiliaryWindow,
  setIsBrowserShellWindow,
} = await import('../../src/main/lib/browser-shell-windows.ts')

const popupUrl = 'chrome-extension://abcdefghijklmnop/popup.html'

class FakeWindow extends EventEmitter {
  destroyed = false
  bounds = { x: 100, y: 100, width: 1000, height: 800 }
  webContents = Object.assign(new EventEmitter(), {
    isDestroyed: () => this.destroyed,
    close: () => { this.destroyed = true },
  })
  constructor(readonly id: number, private readonly calls: string[] = []) { super() }
  isDestroyed() { return this.destroyed }
  getContentBounds() { return { ...this.bounds } }
  getBounds() { return { ...this.bounds } }
  setBrowserSurfaceOwnerWindowId(ownerWindowId: number) { this.calls.push(`owner ${ownerWindowId}`); return true }
  async loadURL(url: string) { this.calls.push(`load ${url}`) }
  showInactive() { this.calls.push('show') }
  focus() {}
}

test('extension popup surface normalization preserves browser-surface owner ids', async () => {
  const raw = {
    extensionId: 'abcdefghijklmnop', tabId: 7, windowId: 3, popupUrl,
    popupSurface: { type: 'extension-action-popup', url: popupUrl, ownerTabId: 7.9, ownerWindowId: 3 },
  }
  const action = await normalizeAction(raw, new Map())
  assert.equal(action?.popupSurface?.ownerTabId, 7)
  assert.equal(action?.popupSurface?.ownerWindowId, 3)
  const invocation = normalizeInvocation({ ...raw, action: 'popup' })
  assert.equal(invocation?.popupSurface?.ownerTabId, 7)
  assert.equal(invocation?.popupSurface?.ownerWindowId, 3)

  const unowned = await normalizeAction({ ...raw, popupSurface: { type: 'extension-action-popup', ownerTabId: 'seven' } }, new Map())
  assert.equal(unowned?.popupSurface?.url, popupUrl)
  assert.equal('ownerTabId' in unowned!.popupSurface!, false)
  assert.equal('ownerWindowId' in unowned!.popupSurface!, false)

  const notAnExtensionPage = await normalizeAction({ ...raw, popupUrl: 'https://example.test/', popupSurface: undefined }, new Map())
  assert.equal(notAnExtensionPage?.popupSurface, undefined)
})

test('a popup without native surface metadata is owned by the invoking tab and window', () => {
  const fallback = { popupUrl, tabId: 7, windowId: 3 }
  assert.deepEqual(extensionActionPopupBrowserSurface(undefined, fallback), {
    type: 'extension-action-popup', url: popupUrl, ownerTabId: 7, ownerWindowId: 3,
  })
  const native = { type: 'extension-action-popup' as const, url: popupUrl, ownerTabId: 11, ownerWindowId: 5 }
  assert.equal(extensionActionPopupBrowserSurface(native, fallback), native)
})

test('popup host applies the browser-surface owner before loading extension UI', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const calls: string[] = []
  const created: FakeWindow[] = []
  const auxiliary: Array<[unknown, unknown]> = []
  const deps = {
    createWindow: () => { const window = new FakeWindow(created.length + 2, calls); created.push(window); return window },
    getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
  } as unknown as BrowserSurfacePopupDeps
  const host = new BrowserSurfacePopupHost<object, string>({
    registerAuxiliaryWindow: (popup, owner) => { auxiliary.push([popup, owner]) },
  }, deps)
  const owner = new FakeWindow(1)
  const show = async (browserSurface: { type: 'extension-action-popup'; ownerWindowId?: number }) => {
    let settled = false
    const pending = host.show({
      ownerWindow: owner as never, browserSession: {} as never, url: popupUrl, title: 'Extension',
      anchorRect: { x: 750, y: 30, width: 24, height: 24 }, autoSize: false, browserSurface, metadata: {},
      closeReasons: { blur: 'blur', dismissed: 'dismissed', loadFailed: 'failed', ownerWindowClosed: 'owner', replaced: 'replaced' },
    }).finally(() => { settled = true })
    while (!settled) {
      await new Promise<void>(resolve => setImmediate(resolve))
      t.mock.timers.runAll()
    }
    return pending
  }

  assert.deepEqual(await show({ type: 'extension-action-popup', ownerWindowId: 1 }), { success: true })
  assert.deepEqual(calls, ['owner 1', `load ${popupUrl}`, 'show'])
  assert.deepEqual(auxiliary, [[created[0], owner]])

  calls.length = 0
  assert.deepEqual(await show({ type: 'extension-action-popup' }), { success: true })
  assert.deepEqual(calls, [`load ${popupUrl}`, 'show'], 'a surface without an owner window is loaded unowned')
  host.closeWhere(() => true, 'dismissed')
  t.mock.timers.runAll()
})

test('focus in an owned popup resolves to the browser window that owns it', (t) => {
  const owner = new FakeWindow(1), popup = new FakeWindow(2), settings = new FakeWindow(3)
  let focused: FakeWindow | null = popup
  const deps = {
    getFocusedWindow: () => focused,
    windowFromId: (id: number) => [owner, popup, settings].find(window => window.id === id) ?? null,
  } as unknown as BrowserShellWindowsDeps
  setIsBrowserShellWindow(id => id === owner.id)
  t.after(() => setIsBrowserShellWindow(() => false))

  assert.equal(getFocusedBrowserShellWindow(deps), null, 'an unregistered popup is not part of the browser shell')
  registerBrowserShellAuxiliaryWindow(popup as never, owner as never)
  assert.equal(getFocusedBrowserShellWindow(deps), owner)
  focused = settings
  assert.equal(getFocusedBrowserShellWindow(deps), null)
  focused = owner
  assert.equal(getFocusedBrowserShellWindow(deps), owner)
  focused = popup
  popup.emit('closed')
  assert.equal(getFocusedBrowserShellWindow(deps), null, 'a closed popup releases its owner')

  const second = new FakeWindow(4)
  focused = second
  registerBrowserShellAuxiliaryWindow(second as never, owner as never)
  owner.destroyed = true
  assert.equal(getFocusedBrowserShellWindow(deps), null, 'a destroyed owner is never returned')
})
