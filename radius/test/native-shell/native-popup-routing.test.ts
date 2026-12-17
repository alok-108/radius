import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test, { afterEach, type TestContext } from 'node:test'
import '../helpers/electron.ts'
import type { NativePopupRoutingDeps } from '../../src/main/browser-runtime/native-popup-routing.ts'

// Dynamic, so the stand-in is in place before the module loads.
const { registerNativePopupWindowRouting } = await import('../../src/main/browser-runtime/native-popup-routing.ts')

type Contents = EventEmitter & { id: number }
type Open = (request: unknown) => { opened: boolean; error?: string }
const routing = registerNativePopupWindowRouting as unknown as (window: unknown, open: Open, deps: NativePopupRoutingDeps) => () => void

// Routing installs its observers once per process, so every test shares them
// and releases the windows it registered.
let existing: Contents[] = []
let announce: (contents: Contents) => void = () => {}
const disposers: Array<() => void> = []
const deps = {
  getAllWebContents: () => existing,
  onWebContentsCreated: (listener: (contents: Contents) => void) => { announce = listener },
} as unknown as NativePopupRoutingDeps

afterEach(() => { for (const dispose of disposers.splice(0)) dispose() })

function fixture(t: TestContext) {
  const source: Contents = Object.assign(new EventEmitter(), { id: 7 })
  existing = [source]
  announce(source)
  const errors: unknown[] = []
  t.mock.method(console, 'error', (...args: unknown[]) => { errors.push(args) })
  const makeWindow = (ids: number[]) => Object.assign(new EventEmitter(), {
    ids, isDestroyed: () => false, getBrowserTab(id: number) { return this.ids.includes(id) ? { id } : null },
  })
  const register = (window: unknown, open: Open) => {
    const dispose = routing(window, open, deps)
    disposers.push(dispose)
    return dispose
  }
  return { created: (contents: Contents) => announce(contents), source, errors, makeWindow, register }
}

test('new-window routes synchronously with the exact target id and native features', t => {
  const f = fixture(t), owner = f.makeWindow([7]), requests: unknown[] = []
  f.register(owner, (request: unknown) => { requests.push(request); return { opened: true } })
  f.source.emit('new-window', {}, 'https://native.test/popup', 'user-gesture', 9,
    { disposition: 'new-window', windowFeatures: { width: 320 } })
  assert.deepEqual(JSON.parse(JSON.stringify(requests)), [{ webContentsId: 9, sourceTabId: 7,
    url: 'https://native.test/popup', presentation: 'browser-window', windowFeatures: { width: 320 } }])
  assert.deepEqual(f.errors, [])
})

test('native source transfers and disposal determine routing, not stale UI handles', t => {
  const f = fixture(t), first = f.makeWindow([7]), second = f.makeWindow([]), routed: string[] = []
  f.register(first, () => { routed.push('first'); return { opened: true } })
  const dispose = f.register(second, () => { routed.push('second'); return { opened: true } })
  first.ids = []; second.ids = [7]
  const emit = () => f.source.emit('new-window', {}, 'https://native.test/', 'user-gesture', 10, { disposition: 'new-window' })
  emit()
  assert.deepEqual(routed, ['second'])
  dispose(); emit()
  assert.deepEqual(routed, ['second'])
})

test('feature popups retain compact presentation and native window features', t => {
  const f = fixture(t), requests: unknown[] = []
  f.register(f.makeWindow([7]), (request: unknown) => { requests.push(request); return { opened: true } })
  f.source.emit('new-window', {}, 'https://native.test/auth', 'user-gesture', 12,
    { disposition: 'popup', windowFeatures: { width: 420, height: 600 } })
  assert.deepEqual(JSON.parse(JSON.stringify(requests)), [{ webContentsId: 12, sourceTabId: 7,
    url: 'https://native.test/auth', presentation: 'page-popup', windowFeatures: { width: 420, height: 600 } }])
})

test('tabs and unsupported legacy details are not silently rerouted', t => {
  const f = fixture(t)
  f.register(f.makeWindow([7]), () => assert.fail('Unexpected browser window'))
  for (const disposition of ['foreground-tab', 'background-tab', 'other', undefined]) {
    f.source.emit('new-window', {}, 'https://native.test/', 'user-gesture', 10, disposition ? { disposition } : undefined)
  }
  f.source.emit('new-window', {}, '', '', -1, { disposition: 'new-window' })
  assert.deepEqual(f.errors, [])
})

test('late-created guests are observed and adoption failure never creates a URL replacement', t => {
  const f = fixture(t), late: Contents = Object.assign(new EventEmitter(), { id: 15 })
  let attempts = 0
  f.register(f.makeWindow([15]), () => { attempts++; return { opened: false, error: 'profile-mismatch' } })
  f.created(late)
  late.emit('new-window', {}, 'https://native.test/', '', 18, { disposition: 'new-window' })
  assert.equal(attempts, 1)
  assert.equal(f.errors.length, 1)
})
