import assert from 'node:assert/strict'
import test from 'node:test'

import '../helpers/electron.ts'
import type { RestartModalDeps } from '../../src/main/lib/updates/restart-modal.ts'
import type { UpdateProgressWindowDeps } from '../../src/main/lib/updates/update-progress-window.ts'
import type { BrowserShellUpdateState } from '../../src/shared/updates/contracts.ts'
import { UpdateRestartWindowClose } from '../../src/main/windows/update-restart-window-close.ts'

// Runs the real restart warning with a fake native dialog, fake windows and a
// fake system message box, and the real coordinator and progress window.
const { globalRestart, prepareGlobalRestart, restartModalPayload } = await import('../../src/main/lib/updates/restart-modal.ts')
const { syncUpdateProgressWindow } = await import('../../src/main/lib/updates/update-progress-window.ts')

type Warning = Record<string, unknown>

test.afterEach(() => {
  if (globalRestart.active) globalRestart.dismiss()
})

function fixture({ nativeAvailable = true, shown = true, answer = 1 } = {}) {
  const calls = { show: [] as Warning[], update: [] as unknown[][], hide: [] as string[], fallback: [] as Warning[], saves: 0, focus: 0 }
  let callback: ((action: string) => void) | undefined
  const parent = { id: 1, isDestroyed: () => false, isVisible: () => true,
    getNativeWindowHandle: () => new Uint8Array(), focus: () => { calls.focus++ },
    prepareBrowserWindowClose: () => assert.fail('Restart must not wait for Space votes') }
  const native = {
    showWorktreeDeleteDialog: (_id: string, _handle: Uint8Array, payload: string, reply: (action: string) => void) => {
      calls.show.push(JSON.parse(payload)); callback = reply; return shown
    },
    updateWorktreeDialog: (...args: unknown[]) => { calls.update.push(args); return true },
    hideWorktreeDeleteDialog: (id: string) => { calls.hide.push(id); callback?.('dismiss'); return true },
  }
  const deps = {
    BrowserWindow: { getAllWindows: () => [parent], getFocusedWindow: () => parent },
    dialog: { showMessageBox: async (...args: unknown[]) => {
      calls.fallback.push(args.at(-1) as Warning); return { response: answer }
    } },
    loadNativeModule: () => nativeAvailable ? native : null,
  } as unknown as RestartModalDeps
  const start = () => prepareGlobalRestart(async () => { calls.saves++ }, 'v2', deps)
  const click = (decision: 'accept' | 'cancel') =>
    callback!(JSON.stringify({ decision, revision: globalRestart.snapshot()!.revision }))
  return { calls, start, click }
}

/** Whether a download the user asked to watch can open its status window right now. */
function progressWindowOpens(): boolean {
  let opened = 0
  const browserWindow = { isDestroyed: () => false, isVisible: () => true, getBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }) }
  class StatusWindow {
    static getAllWindows() { return [browserWindow] }
    readonly webContents = { setWindowOpenHandler() {}, once() {}, executeJavaScript: async () => {} }
    private destroyed = false
    private closed = () => {}
    constructor() { opened++ }
    once(_event: 'closed', listener: () => void) { this.closed = listener }
    isDestroyed() { return this.destroyed }
    async loadURL() {}
    close() { this.destroyed = true; this.closed() }
  }
  const deps = {
    BrowserWindow: StatusWindow,
    findHostBrowserShellWindow: () => browserWindow,
    nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
    screen: { getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) },
  } as unknown as UpdateProgressWindowDeps
  const state = (status: BrowserShellUpdateState['status']) => ({ status }) as BrowserShellUpdateState
  syncUpdateProgressWindow(state('downloading'), { showProgress: true }, deps)
  syncUpdateProgressWindow(state('idle'), { showProgress: false }, deps)
  return opened === 1
}

test('one concise restart warning covers interruptions and restore exceptions without implying tab deletion', async () => {
  const f = fixture()
  const pending = f.start()
  const first = JSON.stringify(f.calls.show[0])
  assert.equal(f.calls.show[0].title, 'Restart Radius to update?')
  assert.equal(f.calls.show[0].detail, 'Restarting will stop running tasks. Your saved workspace will reopen. Unsaved changes may be lost, and private tabs won’t be restored.')
  assert.equal(f.calls.show[0].primaryLabel, 'Restart Radius')
  assert.equal(f.calls.show[0].cancelLabel, 'Cancel')
  assert.equal(f.calls.show[0].defaultAction, 'primary')
  assert.equal(f.calls.show[0].acceptsReturnKey, true)
  assert.equal(await f.start(), false)
  assert.equal(f.calls.show.length, 1)
  assert.equal(f.calls.focus, 1, 'A second request brings the open warning forward')
  f.click('accept')
  assert.equal(await pending, true)
  assert.equal(f.calls.saves, 1)
  assert.equal(f.calls.hide.length, 1)
  assert.equal(f.calls.update.length, 0)
  assert.equal(f.calls.fallback.length, 0)
  assert.equal(JSON.stringify(f.calls.show[0]), first)
  assert.equal(progressWindowOpens(), false, 'No replacement progress window during handoff')
})

test('Cancel dismisses the only warning without saving or showing a result modal', async () => {
  const f = fixture()
  const pending = f.start()
  f.click('cancel')
  assert.equal(await pending, false)
  assert.equal(f.calls.saves, 0)
  assert.equal(f.calls.show.length, 1)
  assert.equal(f.calls.hide.length, 1)
  assert.equal(f.calls.update.length, 0)
  assert.equal(progressWindowOpens(), true, 'Update progress may be shown again')
})

for (const nativeAvailable of [false, true]) test(`native attach fallback uses the same sole warning (${nativeAvailable})`, async () => {
  const f = fixture({ nativeAvailable, shown: false, answer: 0 })
  assert.equal(await f.start(), true)
  assert.equal(f.calls.fallback.length, 1)
  const warning = f.calls.fallback[0]
  assert.equal(warning.defaultId, 0)
  assert.equal(warning.cancelId, 1)
  const payload = restartModalPayload(globalRestart.snapshot()!)
  assert.equal(warning.message, payload.title)
  assert.equal(warning.detail, payload.detail)
  assert.deepEqual(warning.buttons, [payload.primaryLabel, payload.cancelLabel])
  assert.equal(f.calls.saves, 1)
  assert.equal(f.calls.update.length, 0)
})

test('declining the fallback warning neither saves nor restarts', async () => {
  const f = fixture({ nativeAvailable: false, answer: 1 })
  assert.equal(await f.start(), false)
  assert.equal(f.calls.fallback.length, 1)
  assert.equal(f.calls.saves, 0)
  assert.equal(globalRestart.active, false)
})

test('force closing bypasses close vetoes and completes for unresponsive Spaces', async () => {
  const destroyed: number[] = []
  const windows = [1, 2, 3].map(id => ({
    isDestroyed: () => destroyed.includes(id),
    close: () => assert.fail('Ordinary close may hang or show another warning'),
    destroy: () => { destroyed.push(id) },
  }))
  const closer = new UpdateRestartWindowClose(() => windows)
  assert.equal(await closer.closeAll({ force: true }), true)
  assert.deepEqual(destroyed, [3, 2, 1])
})

test('forced teardown includes a window created by a closed callback', async () => {
  let destroyed = false, replacementDestroyed = false
  const windows = [{ isDestroyed: () => destroyed, close() {}, destroy() {
    destroyed = true
    windows.push({ isDestroyed: () => replacementDestroyed, close() {}, destroy() { replacementDestroyed = true } })
  } }]
  const closer = new UpdateRestartWindowClose(() => windows)
  assert.equal(await closer.closeAll({ force: true }), true)
  assert.equal(replacementDestroyed, true)
})

test('broken destruction is bounded and releases the close guard for SDK failure recovery', async () => {
  let calls = 0
  const closer = new UpdateRestartWindowClose(() => [{ isDestroyed: () => false, close() {}, destroy() { calls++ } }])
  await assert.rejects(closer.closeAll({ force: true }), /kept reopening/)
  assert.equal(calls, 16)
  assert.equal(closer.allClosed(), false)
})
