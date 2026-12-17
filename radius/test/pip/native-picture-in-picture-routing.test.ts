import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test, { type TestContext } from 'node:test'

import '../helpers/electron.ts'

const { registerNativePictureInPictureRouting } = await import('../../src/main/browser-runtime/native-picture-in-picture-routing.ts')
type RoutingDeps = import('../../src/main/browser-runtime/native-picture-in-picture-routing.ts').NativePictureInPictureRoutingDeps
type RoutedWindow = Parameters<typeof registerNativePictureInPictureRouting>[0]
type Capture = Parameters<typeof registerNativePictureInPictureRouting>[1]

const tick = () => new Promise(resolve => setImmediate(resolve))
const makeContents = (id: number) => Object.assign(new EventEmitter(), { id, destroyed: false,
  isDestroyed() { return this.destroyed } })
const makeWindow = (ids: number[]) => Object.assign(new EventEmitter(), { ids, destroyed: false,
  isDestroyed() { return this.destroyed },
  hasBrowserTab(id: number) { return this.ids.includes(id) },
  getBrowserTabModelSnapshot() { throw Error('PiP must not serialize a full snapshot') } })

// Routing installs itself once per process, on the first registration: it
// observes the pages that exist then and every page the app creates later.
const app = new EventEmitter()
const existing = makeContents(7)
const deps = { app, webContents: { getAllWebContents: () => [existing] } } as unknown as RoutingDeps
const register = (window: ReturnType<typeof makeWindow>, capture: unknown) =>
  registerNativePictureInPictureRouting(window as unknown as RoutedWindow, capture as Capture, deps)
register(makeWindow([]), () => null)()

let nextId = 100
function fixture(t: TestContext, options: { existingPage?: boolean } = {}) {
  const contents = options.existingPage ? existing : makeContents(nextId++)
  if (!options.existingPage) app.emit('web-contents-created', {}, contents)
  const errors = t.mock.method(console, 'error', () => {}).mock.calls
  const details = { type: 'document', role: 'back-to-tab', webContentsId: contents.id }
  return { contents, details, errors, id: contents.id }
}

test('native event resolves the transferred owner and never uses stale renderer ownership', async (t) => {
  const f = fixture(t, { existingPage: true }), a = makeWindow([7]), b = makeWindow([]), revealed: string[] = []
  register(a, () => ({ isCurrent: () => true, reveal: async () => { revealed.push('A') } }))
  register(b, () => ({ isCurrent: () => true, reveal: async () => { revealed.push('B') } }))
  a.ids = []; b.ids = [7]
  f.contents.emit('picture-in-picture-button-click', {}, f.details); await tick()
  assert.deepEqual(revealed, ['B']); assert.deepEqual(f.errors, [])
})

for (const invalidation of ['transfer', 'close', 'destroy-contents', 'unregister', 'replace-registration']) {
  test(`pending preparation is cancelled on ${invalidation}`, async (t) => {
    const f = fixture(t), owner = makeWindow([f.id]); let signal!: AbortSignal, reveal = 0, release!: () => void
    const wait = new Promise<void>(resolve => { release = resolve })
    const dispose = register(owner, () => ({ isCurrent: () => true,
      reveal: async (next: AbortSignal, current: () => boolean) => { signal = next; await wait; if (current()) reveal++ } }))
    f.contents.emit('picture-in-picture-button-click', {}, f.details); await tick()
    if (invalidation === 'transfer') { owner.ids = []; owner.emit('browser-tab-model-changed') }
    if (invalidation === 'close') { owner.destroyed = true; owner.emit('closed') }
    if (invalidation === 'destroy-contents') { f.contents.destroyed = true; f.contents.emit('destroyed') }
    if (invalidation === 'unregister') dispose()
    if (invalidation === 'replace-registration') register(owner, () => null)
    assert.equal(signal.aborted, true)
    release(); await tick(); assert.equal(reveal, 0)
    assert.equal(owner.listenerCount('browser-tab-model-changed'), 0)
    assert.deepEqual(f.errors, [])
  })
}

test('late-created native guests are observed once and Close never switches Spaces', async () => {
  const late = makeContents(19), owner = makeWindow([19]); let reveals = 0
  const details = { type: 'document', role: 'back-to-tab', webContentsId: 19 }
  register(owner, () => ({ isCurrent: () => true, reveal: async () => { reveals++ } }))
  app.emit('web-contents-created', {}, late); app.emit('web-contents-created', {}, late)
  assert.equal(late.listenerCount('picture-in-picture-button-click'), 1)
  late.emit('picture-in-picture-button-click', {}, { ...details, role: 'close' }); await tick()
  assert.equal(reveals, 0)
  late.emit('picture-in-picture-button-click', {}, details); await tick()
  assert.equal(reveals, 1)
  late.destroyed = true; late.emit('destroyed')
  assert.equal(late.listenerCount('picture-in-picture-button-click'), 0)
})

test('unregistered or unauthorized owners are not revealed', async (t) => {
  const f = fixture(t), owner = makeWindow([f.id]); let captures = 0
  const dispose = register(owner, () => { captures++; return null })
  f.contents.emit('picture-in-picture-button-click', {}, f.details); await tick()
  assert.equal(captures, 1)
  dispose(); f.contents.emit('picture-in-picture-button-click', {}, f.details); await tick()
  assert.equal(captures, 1); assert.deepEqual(f.errors, [])
})
