import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'

import '../helpers/electron.ts'
import type { UpdateProgressWindowDeps } from '../../src/main/lib/updates/update-progress-window.ts'
import type { BrowserShellUpdateState } from '../../src/shared/updates/contracts.ts'

// Runs the real progress window code against fake browser windows, a fake
// screen and a fake image loader, and asserts on the window it opens.
const { setUpdateProgressWindowSuppressed, syncUpdateProgressWindow } =
  await import('../../src/main/lib/updates/update-progress-window.ts')

const state = (patch: Partial<BrowserShellUpdateState> = {}) => ({ status: 'downloading', ...patch }) as BrowserShellUpdateState

test.afterEach(() => {
  setUpdateProgressWindowSuppressed(false)
  syncUpdateProgressWindow(state({ status: 'idle' }))
})

function browserWindow(bounds = { x: 100, y: 50, width: 1200, height: 800 }) {
  return { visible: true, isDestroyed: () => false, isVisible() { return this.visible }, getBounds: () => bounds }
}

/** The image the status page shows, read from the data: URL the window loaded. */
function statusPageImageSource(url: string): string | undefined {
  const prefix = 'data:text/html;charset=utf-8,'
  assert.ok(url.startsWith(prefix), 'The page is loaded inline, not from the network')
  return /<img[^>]*\ssrc="([^"]*)"/.exec(decodeURIComponent(url.slice(prefix.length)))?.[1]
}

function harness() {
  const opened: StatusWindow[] = []
  const iconPaths: string[] = []
  const world = {
    host: browserWindow() as ReturnType<typeof browserWindow> | null,
    others: [] as Array<ReturnType<typeof browserWindow>>,
    icon: null as { isEmpty(): boolean; resize(): { toDataURL(): string } } | null,
  }
  class StatusWindow extends EventEmitter {
    static getAllWindows() { return world.others }
    readonly scripts: string[] = []
    readonly webContents = Object.assign(new EventEmitter(), {
      setWindowOpenHandler() {},
      executeJavaScript: async (script: string) => { this.scripts.push(script) },
    })
    readonly calls: string[] = []
    parent: unknown
    loaded = ''
    private destroyed = false
    private visible = false
    constructor(readonly options: Record<string, unknown>) {
      super()
      this.parent = options.parent
      opened.push(this)
    }
    isDestroyed() { return this.destroyed }
    isVisible() { return this.visible }
    getParentWindow() { return this.parent }
    setParentWindow(parent: unknown) { this.parent = parent; this.calls.push('setParentWindow') }
    setBounds() { this.calls.push('setBounds') }
    showInactive() { this.visible = true; this.calls.push('showInactive') }
    async loadURL(url: string) { this.loaded = url }
    close() { this.destroyed = true; this.emit('closed') }
    /** The page finished loading, as Electron reports it. */
    finishLoad() { this.webContents.emit('did-finish-load') }
    /** What the page was last told to show. */
    shown(): Record<string, unknown> {
      const script = this.scripts.at(-1)
      assert.ok(script, 'The page was never updated')
      return JSON.parse(script.slice(script.indexOf('(') + 1, script.lastIndexOf(')')))
    }
  }
  const deps = {
    BrowserWindow: StatusWindow,
    findHostBrowserShellWindow: () => world.host,
    nativeImage: { createFromPath: (path: string) => { iconPaths.push(path); return world.icon ?? { isEmpty: () => true } } },
    screen: {
      getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
    },
  } as unknown as UpdateProgressWindowDeps
  const sync = (next: BrowserShellUpdateState, showProgress?: boolean) =>
    showProgress === undefined ? syncUpdateProgressWindow(next, undefined, deps) : syncUpdateProgressWindow(next, { showProgress }, deps)
  return { world, opened, iconPaths, sync }
}

test('update progress stays out of sight unless this download or install was asked to show it', () => {
  const h = harness()
  h.sync(state())
  h.sync(state({ status: 'installing' }), false)
  assert.equal(h.opened.length, 0, 'A background download opens nothing')
  for (const status of ['idle', 'checking', 'update-available', 'ready-to-install', 'error'] as const) h.sync(state({ status }), true)
  assert.equal(h.opened.length, 0, 'Only downloading and installing have progress to show')
  h.sync(state(), true)
  assert.equal(h.opened.length, 1)
  h.sync(state({ status: 'installing' }), true)
  assert.equal(h.opened.length, 1, 'Installing reuses the download window')
  h.sync(state({ status: 'ready-to-install' }), true)
  assert.equal(h.opened[0].isDestroyed(), true, 'The window closes once there is no progress left')
})

test('the status window is an ordinary titled window attached to the browser window, shown without taking focus', () => {
  const h = harness()
  h.sync(state(), true)
  const [window] = h.opened
  const { options } = window
  assert.equal(options.parent, h.world.host)
  assert.equal(options.modal, false)
  assert.equal(options.frame, true)
  assert.equal(options.focusable, true)
  assert.equal(options.title, 'Radius Updater')
  assert.equal(options.show, false)
  assert.equal(options.alwaysOnTop, undefined)
  assert.equal(options.transparent, undefined)
  assert.equal(options.vibrancy, undefined)
  assert.deepEqual(
    { x: options.x, y: options.y, width: options.width, height: options.height },
    { x: 490, y: 190, width: 420, height: 132 },
    'Centered over the browser window, a little below its top',
  )
  assert.deepEqual(window.calls, [], 'Nothing is shown before the page has loaded')
  window.finishLoad()
  assert.deepEqual(window.calls, ['showInactive'])
})

test('with no visible browser window, no status window opens until one appears', () => {
  const h = harness()
  const hidden = browserWindow()
  hidden.visible = false
  h.world.host = hidden
  h.sync(state(), true)
  h.world.host = null
  h.sync(state(), true)
  assert.equal(h.opened.length, 0)
  const fallback = browserWindow()
  h.world.others = [fallback]
  h.sync(state(), true)
  assert.equal(h.opened.length, 1)
  assert.equal(h.opened[0].options.parent, fallback)
})

test('later progress follows the browser window but leaves the status window where the user put it', () => {
  const h = harness()
  h.sync(state({ progress: 10 }), true)
  const [window] = h.opened
  window.finishLoad()
  h.sync(state({ progress: 20 }), true)
  assert.deepEqual(window.calls, ['showInactive'], 'A tick over the same browser window changes nothing about the window')
  const other = browserWindow({ x: 900, y: 400, width: 800, height: 600 })
  h.world.host = other
  h.sync(state({ progress: 30 }), true)
  assert.equal(h.opened.length, 1)
  assert.equal(window.getParentWindow(), other)
  assert.deepEqual(window.calls, ['showInactive', 'setParentWindow'])
})

test('the page is told the progress as a whole percentage, and that an install has no measurable progress', () => {
  const h = harness()
  h.sync(state({ progress: 42.4, version: '1.2.3' }), true)
  const [window] = h.opened
  assert.equal(window.scripts.length, 0, 'The page is not scripted before it has loaded')
  window.finishLoad()
  assert.deepEqual(
    [window.shown().title, window.shown().detail, window.shown().percent, window.shown().indeterminate],
    ['Downloading update...', 'Version 1.2.3', '42%', false],
  )
  h.sync(state({ progress: 250 }), true)
  assert.equal(window.shown().percent, '100%')
  h.sync(state({ progress: undefined }), true)
  assert.deepEqual([window.shown().percent, window.shown().indeterminate], ['', true])
  h.sync(state({ status: 'installing', progress: 100 }), true)
  assert.deepEqual(
    [window.shown().title, window.shown().detail, window.shown().indeterminate],
    ['Installing update...', 'Radius will restart when the update is ready.', true],
  )
})

test('the status window carries the Radius app icon from the app resources', () => {
  const h = harness()
  h.world.icon = { isEmpty: () => false, resize: () => ({ toDataURL: () => 'data:image/png;base64,UkFESVVT' }) }
  h.sync(state(), true)
  const [window] = h.opened
  assert.equal(window.options.icon, h.world.icon)
  assert.deepEqual([...new Set(h.iconPaths.map(path => path.slice(process.cwd().length)))], ['/resources/build/icons/radius-prod.png'])
  assert.equal(statusPageImageSource(window.loaded), 'data:image/png;base64,UkFESVVT')
})

test('a restart in progress closes the status window and keeps it closed', () => {
  const h = harness()
  h.sync(state(), true)
  setUpdateProgressWindowSuppressed(true)
  assert.equal(h.opened[0].isDestroyed(), true)
  h.sync(state(), true)
  assert.equal(h.opened.length, 1)
  setUpdateProgressWindowSuppressed(false)
  h.sync(state(), true)
  assert.equal(h.opened.length, 2)
})
