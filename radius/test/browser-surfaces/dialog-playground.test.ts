import assert from 'node:assert/strict'
import { EventEmitter, getEventListeners } from 'node:events'
import test from 'node:test'

import { invokeFrom, resetElectron } from '../helpers/electron.ts'
import {
  DIALOG_PLAYGROUND_SCENARIOS,
  DIALOG_PLAYGROUND_SHOW_CHANNEL,
  DIALOG_PLAYGROUND_CANCEL_CHANNEL,
  PLAYGROUND_CHOOSER_KINDS,
  PLAYGROUND_SECURITY_KINDS,
  parseDialogPlaygroundRequest,
  sanitizeDialogPlaygroundResult,
} from '../../src/shared/dialogs/playground'
import { PERMISSION_POPOVER_KINDS } from '../../src/shared/permissions/contracts'
import { RADIUS_CORE_SURFACES } from '../../src/shared/radius-core-surfaces'
import { isRadiusCoreHostApiPathAllowedForSurface } from '../../src/renderer/features/radius-core-surfaces/host-api-capabilities'
import { invokeRadiusCoreBrowserShellPath } from '../../src/renderer/features/radius-core-surfaces/host-api-dispatch'
import { installRadiusCoreSurfaceHostApiBridge } from '../../src/renderer/features/radius-core-surfaces/host-api-bridge'
import { withPreviewCancellation } from '../../src/main/features/dialogs/playground-lifecycle'
import type { DialogPlaygroundDeps } from '../../src/main/features/dialogs/dialog-playground.ts'

const { registerDialogPlaygroundHandlers } = await import('../../src/main/features/dialogs/dialog-playground.ts')

test('Radius preview catalog only offers its supported certificate chooser', () => {
  assert.deepEqual(Object.keys(PLAYGROUND_CHOOSER_KINDS), ['client-certificate'])
  for (const kind of ['usb-device', 'hid-device', 'serial-port', 'bluetooth-device']) {
    assert.throws(() => parseDialogPlaygroundRequest({ scenarioId: `chooser-${kind}` }))
  }
  assert.deepEqual(parseDialogPlaygroundRequest({ scenarioId: 'chooser-client-certificate' }),
    { scenarioId: 'chooser-client-certificate', variant: 'default' })
})

test('catalog covers every permission, chooser and security kind with unique validated IDs', () => {
  const ids = new Set(DIALOG_PLAYGROUND_SCENARIOS.map((entry) => entry.id))
  assert.equal(ids.size, DIALOG_PLAYGROUND_SCENARIOS.length)
  for (const kind of PERMISSION_POPOVER_KINDS) assert.ok(ids.has(`permission-${kind}`))
  for (const kind of Object.keys(PLAYGROUND_CHOOSER_KINDS)) assert.ok(ids.has(`chooser-${kind}`))
  for (const kind of Object.keys(PLAYGROUND_SECURITY_KINDS)) assert.ok(ids.has(`security-${kind}`))
  assert.ok(ids.has('security-ssl-strict'))
  for (const entry of DIALOG_PLAYGROUND_SCENARIOS) {
    assert.ok(entry.variants.length)
    for (const variant of entry.variants) assert.deepEqual(parseDialogPlaygroundRequest({ scenarioId: entry.id, variant }), { scenarioId: entry.id, variant })
  }
  for (const value of [null, {}, { scenarioId: 'arbitrary-command' }, { scenarioId: 'auth-http', variant: 'empty' }]) {
    assert.throws(() => parseDialogPlaygroundRequest(value))
  }
  assert.deepEqual(parseDialogPlaygroundRequest({ scenarioId: 'auth-http', ownerBrowserTabId: 999, password: 'secret', url: 'https://untrusted.test' }), { scenarioId: 'auth-http', variant: 'default' })
})

test('preview results project decisions only, never credentials, input values or selected paths', () => {
  assert.deepEqual(sanitizeDialogPlaygroundResult({ action: 'credentials', username: 'secret-user', password: 'secret-password' }), { action: 'credentials' })
  assert.deepEqual(sanitizeDialogPlaygroundResult({ decision: 'accept', value: 'private text' }), { action: 'accept' })
  assert.deepEqual(sanitizeDialogPlaygroundResult({ action: 'select-paths', paths: ['/private/file', '/other/file'] }), { action: 'select-paths', selectedCount: 2 })
  assert.deepEqual(sanitizeDialogPlaygroundResult({ action: 'select-path', path: '/private/folder' }), { action: 'select-path', selectedCount: 1 })
  assert.deepEqual(sanitizeDialogPlaygroundResult({ action: 'select-device', deviceId: 'private-id' }), { action: 'select-device' })
  assert.deepEqual(sanitizeDialogPlaygroundResult({ action: 'open', rememberChoice: true }), { action: 'open', checked: true })
  assert.deepEqual(sanitizeDialogPlaygroundResult({ install: false, openAfterInstall: true }), { action: 'cancel', checked: true })
})

test('preview capability is isolated to the playground, with no operation capabilities', () => {
  for (const { name } of RADIUS_CORE_SURFACES) {
    for (const path of ['dialogPlayground.show', 'dialogPlayground.cancel']) {
      assert.equal(isRadiusCoreHostApiPathAllowedForSurface(name, path, 'request'), name === 'dialog-playground')
    }
  }
  for (const path of ['credentials.fill', 'fs.read', 'tabs.close', 'settings.updatePreferences']) {
    assert.equal(isRadiusCoreHostApiPathAllowedForSurface('dialog-playground', path, 'request'), false)
  }
})

test('host injects its own live owner and rejects requests from other surfaces', async () => {
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const calls: unknown[] = []
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { browserShell: { dialogPlayground: {
    show: async (request: unknown) => { calls.push(request); return { action: 'cancel' } },
    cancel: async (request: unknown) => { calls.push(request); return true },
  } } } })
  try {
    const scope = { chatConversationId: null, surfaceName: 'dialog-playground' as const, browserTabId: 17 }
    await invokeRadiusCoreBrowserShellPath('dialogPlayground.show', [{ scenarioId: 'auth-http', ownerBrowserTabId: 99 }], scope)
    await invokeRadiusCoreBrowserShellPath('dialogPlayground.cancel', [{ ownerBrowserTabId: 99 }], scope)
    assert.deepEqual(calls, [{ scenarioId: 'auth-http', variant: 'default', ownerBrowserTabId: 17 }, { ownerBrowserTabId: 17 }])
    await assert.rejects(invokeRadiusCoreBrowserShellPath('dialogPlayground.show', [], { ...scope, surfaceName: 'chat' }))
    await assert.rejects(invokeRadiusCoreBrowserShellPath('dialogPlayground.show', [], { ...scope, browserTabId: undefined }))
  } finally {
    if (prior) Object.defineProperty(globalThis, 'window', prior)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})

test('native cancellation settles even without a native callback and removes listeners', async () => {
  const controller = new AbortController()
  let hidden = 0
  const pending = withPreviewCancellation(controller.signal, () => { hidden++ }, () => new Promise(() => {}))
  controller.abort()
  assert.deepEqual(await pending, { action: 'cancel' })
  assert.equal(hidden, 1)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  const done = new AbortController()
  assert.equal(await withPreviewCancellation(done.signal, () => { hidden++ }, async () => 'accept'), 'accept')
  done.abort()
  assert.equal(hidden, 1)
  await withPreviewCancellation(controller.signal, () => assert.fail('already aborted'), () => { assert.fail('must not open'); return Promise.resolve('accept') })
  const failed = new AbortController()
  await assert.rejects(withPreviewCancellation(failed.signal, () => {}, async () => { throw new Error('show failed') }))
  assert.equal(getEventListeners(failed.signal, 'abort').length, 0)
})

// Run main orchestration with fake presenters. No Electron window, OS dialog,
// credential API, filesystem picker or real native addon is touched by tests.
function mainHarness() {
  const owner = Object.assign(new EventEmitter(), { id: 121, browserTabId: 21, url: 'radius://dialog-playground/', getURL: () => 'radius://dialog-playground/', isDestroyed: () => false })
  const sibling = Object.assign(new EventEmitter(), { id: 122, browserTabId: 22, url: 'radius://dialog-playground/', getURL: () => 'radius://dialog-playground/', isDestroyed: () => false })
  const sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false })
  const parent = Object.assign(new EventEmitter(), {
    id: 1, webContents: sender, isDestroyed: () => false,
    getBrowserTab: (id: number): { id: number; url: string; webContents: typeof owner } | null => {
      const tab = id === owner.browserTabId ? owner : id === sibling.browserTabId ? sibling : null
      return tab ? { id, url: tab.url, webContents: tab } : null
    },
    getNativeWindowHandle: () => Buffer.alloc(8), getContentSize: () => [1000, 700],
  })
  const event = { sender, senderFrame: sender.mainFrame }
  let pending = false
  const calls: string[] = []
  const response = { action: 'credentials', username: 'must-not-leak', password: 'must-not-leak' }
  const present = (name: string) => (...args: unknown[]) => {
    calls.push(name)
    const signal = args.find((arg) => arg instanceof AbortSignal) as AbortSignal | undefined
    if (!pending) return Promise.resolve(response)
    return signal ? withPreviewCancellation(signal, () => {}, () => new Promise(() => {})) : new Promise(() => {})
  }
  const bridge = {
    isAvailable: () => true, isExtensionInstallAvailable: () => true,
    showWorktreeCreateDialogWithShowFailure: present('worktree-create'), showWorktreeDeleteDialogWithShowFailure: present('worktree-delete'),
    showExtensionInstallDialog: present('extension'), showChooserDialog: present('chooser'), showPasswordSavePrompt: present('password'), showPermissionPopover: present('permission'),
    hideWorktreeCreateDialog: () => true, hideWorktreeDeleteDialog: () => true, hideExtensionInstallDialog: () => true,
    hideChooserDialog: () => true, hidePasswordSavePrompt: () => true, hidePermissionPopover: () => true,
  }
  const presenters = [
    'showAuthDialog', 'presentDownloadWarning', 'showExternalProtocolDialog', 'showProtocolHandlerPickerDialog',
    'showRepostFormDialog', 'showChooserFallbackDialog', 'showFileDialog', 'confirmInstallPwa', 'confirmOpenPwaAppWindow',
    'showSecurityInterstitialDialog',
  ]
  resetElectron()
  registerDialogPlaygroundHandlers({
    BrowserWindow: { fromWebContents: () => parent },
    getNativeWorktreeDeleteDialogBridge: () => bridge,
    getNativePasswordSavePromptBridge: () => bridge,
    getNativeChooserDialogBridge: () => bridge,
    getNativePermissionPopoverBridge: () => bridge,
    ...Object.fromEntries(presenters.map((name) => [name, present(name)])),
  } as unknown as DialogPlaygroundDeps)
  const show = (scenarioId: string, ownerBrowserTabId = owner.browserTabId, variant = 'default') => invokeFrom(event, DIALOG_PLAYGROUND_SHOW_CHANNEL, { scenarioId, ownerBrowserTabId, variant })
  const cancel = (ownerBrowserTabId = owner.browserTabId) => invokeFrom(event, DIALOG_PLAYGROUND_CANCEL_CHANNEL, { ownerBrowserTabId })
  return { show, cancel, owner, sibling, sender, event, parent, calls, setPending: (value: boolean) => { pending = value } }
}

test('every variant resolves a native tab to its distinct WebContents ID and redacts its result', async () => {
  const harness = mainHarness()
  let count = 0
  for (const entry of DIALOG_PLAYGROUND_SCENARIOS) for (const variant of entry.variants) {
    assert.deepEqual(await harness.show(entry.id, undefined, variant), { action: 'credentials' })
    count++
    assert.equal(harness.owner.listenerCount('did-start-navigation'), 0)
  }
  assert.equal(harness.calls.length, count)
})

test('main rejects forged/foreign owners and subframes before presenting anything', async () => {
  const harness = mainHarness()
  await assert.rejects(harness.show('auth-http', 999))
  await assert.rejects(harness.show('auth-http', harness.owner.id))
  harness.owner.url = 'https://untrusted.test/'
  await assert.rejects(harness.show('auth-http'))
  harness.owner.url = 'radius://dialog-playground/'
  const getBrowserTab = harness.parent.getBrowserTab
  harness.parent.getBrowserTab = () => null
  await assert.rejects(harness.show('auth-http'))
  harness.parent.getBrowserTab = getBrowserTab
  harness.event.senderFrame = {}
  await assert.rejects(harness.show('auth-http'), /browser host/)
  assert.equal(harness.calls.length, 0)
  harness.event.senderFrame = harness.sender.mainFrame
  assert.deepEqual(await harness.show('auth-http'), { action: 'credentials' })
})

test('owner authorization uses the native tab URL before its remote WebContents URL hydrates', async () => {
  const harness = mainHarness()
  harness.owner.getURL = () => ''
  harness.setPending(true)
  const pending = harness.show('password-update')
  assert.equal(await harness.cancel(), true)
  assert.deepEqual(await pending, { action: 'cancel' })
  assert.deepEqual(harness.calls, ['password'])
})

test('playground host uses live native identity instead of a stale cached tab ID', async () => {
  type HostContents = Parameters<typeof installRadiusCoreSurfaceHostApiBridge>[0]
  type PlatformOptions = Parameters<NonNullable<NonNullable<HostContents['platformApis']>['install']>>[0]
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const calls: unknown[] = []
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { browserShell: { dialogPlayground: {
    show: async (request: unknown) => { calls.push(request); return { action: 'cancel' } },
    cancel: async (request: unknown) => { calls.push(request); return true },
  } } } })
  let options: PlatformOptions | undefined
  let liveTabId = 21
  let destroyed = false
  const wc = {
    id: 7, browserTabId: 7, url: 'radius://dialog-playground/',
    getBrowserIdentity: () => {
      if (destroyed) throw new Error('Handle destroyed')
      return { browserTabId: liveTabId, browserWindowId: 1 }
    },
    platformApis: { install: (installed: PlatformOptions) => { options = installed; return () => {} } },
  }
  const cleanup = installRadiusCoreSurfaceHostApiBridge(wc as HostContents)
  try {
    assert.ok(options?.resolveContext && options.invoke)
    const context = await options.resolveContext({ webContents: wc as HostContents, page: null })
    assert.ok(context)
    await options.invoke('dialogPlayground.show', [{ scenarioId: 'password-save', ownerBrowserTabId: 999 }], context)
    // Refresh identity on every request, including cancellation after transfer.
    liveTabId = 22
    await options.invoke('dialogPlayground.cancel', [], context)
    assert.deepEqual(calls, [
      { scenarioId: 'password-save', variant: 'default', ownerBrowserTabId: 21 },
      { ownerBrowserTabId: 22 },
    ])
    destroyed = true
    await assert.rejects(Promise.resolve().then(() => options!.invoke!('dialogPlayground.show', [{ scenarioId: 'password-save' }], context)))
    assert.equal(calls.length, 2, 'a failed live identity lookup must not fall back to the cached owner')
  } finally {
    cleanup()
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})

test('one pending preview per window; another split pane cannot cancel its owner', async () => {
  const harness = mainHarness()
  harness.setPending(true)
  const first = harness.show('worktree-delete')
  await assert.rejects(harness.show('auth-http', harness.sibling.browserTabId), /current playground preview/)
  assert.equal(await harness.cancel(harness.sibling.browserTabId), false)
  assert.equal(await harness.cancel(), true)
  assert.deepEqual(await first, { action: 'cancel' })
  harness.setPending(false)
  assert.deepEqual(await harness.show('auth-http', harness.sibling.browserTabId), { action: 'credentials' })
})

test('owner navigation, destruction, crash and window close cancel previews and remove listeners', async () => {
  for (const trigger of ['navigation', 'destroyed', 'render-process-gone', 'closed', 'moved', 'native-navigation']) {
    const harness = mainHarness()
    harness.setPending(true)
    const pending = harness.show('auth-http')
    if (trigger === 'navigation') harness.owner.emit('did-start-navigation', {}, 'about:blank', false, true)
    else if (trigger === 'native-navigation') {
      harness.owner.url = 'https://untrusted.test/'
      harness.parent.emit('browser-tabs-changed')
    }
    else if (trigger === 'moved') {
      harness.parent.getBrowserTab = () => null
      harness.parent.emit('browser-tabs-changed')
    }
    else if (trigger === 'closed') harness.parent.emit('closed')
    else harness.owner.emit(trigger)
    assert.deepEqual(await pending, { action: 'cancel' })
    assert.equal(harness.owner.listenerCount('destroyed'), 0)
    assert.equal(harness.owner.listenerCount('did-start-navigation'), 0)
    assert.equal(harness.parent.listenerCount('closed'), 0)
    assert.equal(harness.parent.listenerCount('browser-tabs-changed'), 0)
  }
})
