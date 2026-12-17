import assert from 'node:assert/strict'
import test from 'node:test'
import { observedTabState } from './fixtures/observed-tab-state'
import {
  NativeWindowSession,
  type NativeWindowIdentity,
  type NativeWindowSessionPort,
} from '../../src/renderer/browser-runtime/native-window-session'
import { RendererNativeTabWindowEventService } from '../../src/renderer/features/tabs/runtime/renderer-native-tab-window-event-service'

function fixture() {
  let identity: NativeWindowIdentity = {
    revision: 5, layoutRevision: 2, ids: [1, 2], activeTabId: 1, pinnedTabIds: [1],
  }
  const identityListeners = new Set<() => void>()
  const snapshotListeners = new Set<Parameters<NativeWindowSessionPort['onCurrentWindowSnapshotChanged']>[0]>()
  const changeListeners = new Set<Parameters<NativeWindowSessionPort['onCurrentWindowChanged']>[0]>()
  const errors: unknown[] = []
  const transactions: BrowserShellElectronWebContentsTabTransaction[] = []
  const opens: BrowserShellElectronWebContentsCreateActiveTabOptions[] = []
  const closes: unknown[] = []
  const result = { acceptedRevision: 6 } as BrowserShellElectronWebContentsTabTransactionResult
  const openResult = { tabId: 3, acceptedRevision: 6 } as ElectronWebContentsCreateActiveTabResult & BrowserShellElectronWebContentsCreateActiveTabResult
  const closeResult = {
    acceptedRevision: 5, acceptedLayoutRevision: 2,
    closedTabIds: [], blockedTabIds: [1], results: { 1: { closed: false } },
  }
  const native: NativeWindowSessionPort = {
    tabStripStore: {
      subscribe(listener) {
        identityListeners.add(listener)
        return () => { identityListeners.delete(listener) }
      },
      getSnapshot: () => identity,
    },
    onCurrentWindowSnapshotChanged(listener) {
      snapshotListeners.add(listener)
      listener({
        revision: identity.revision, layoutRevision: identity.layoutRevision,
        ids: [...identity.ids], activeTabId: identity.activeTabId,
        membershipComplete: true, handles: [], groups: [],
        states: identity.ids.map((id) => observedTabState({ id, pinned: identity.pinnedTabIds.includes(id) })),
        layout: { slots: [], activeSlotId: null, focusedCellId: null },
        validation: { valid: true, issues: [] },
      })
      return () => { snapshotListeners.delete(listener) }
    },
    onCurrentWindowChanged(listener) {
      changeListeners.add(listener)
      return () => { changeListeners.delete(listener) }
    },
    async applyTabTransactionAsync(transaction) { transactions.push(transaction); return result },
    async createActiveTab(options = {}) { opens.push(options); return openResult },
    async closeTabs(ids, options) { closes.push({ ids, options }); return closeResult },
  }
  const session = new NativeWindowSession(native, (error) => errors.push(error))
  return {
    session, native, errors, transactions, result, opens, openResult, closes, closeResult,
    identityListeners, snapshotListeners, changeListeners,
    change(patch: Partial<NativeWindowIdentity>) {
      identity = { ...identity, ...patch }
      for (const listener of identityListeners) listener()
    },
  }
}

test('main session projection never attaches the synchronous legacy observation stream or dispatches handle mutations', async () => {
  const f = fixture()
  let snapshot: BrowserShellElectronWebContentsCurrentWindowSnapshot
  f.native.onCurrentWindowSnapshotChanged(value => { snapshot = value })
  f.snapshotListeners.clear()
  let notify: (() => void) | undefined
  let detached = false
  const session = new NativeWindowSession(f.native, undefined, {
    getSnapshot: () => snapshot,
    subscribe(listener) { notify = listener; return () => { detached = true } },
  })
  session.start()
  await assert.rejects(session.openTab({ url: 'about:blank' }), /must use the main session/)
  await assert.rejects(session.activateTab(1), /must use the main session/)
  await assert.rejects(session.closeTabs([1]), /must use the main session/)
  await assert.rejects(session.execute({ operations: [{ type: 'activateTab', tab: 1 }] }), /must use the main session/)
  assert.deepEqual([...f.transactions, ...f.opens, ...f.closes], [])
  assert.equal(f.snapshotListeners.size, 0)
  assert.equal(f.identityListeners.size, 0)
  assert.equal(f.changeListeners.size, 0)
  const received: number[] = []
  const off = session.subscribeNativeSnapshots(value => received.push(value.revision))
  snapshot = { ...snapshot!, revision: 6, activeTabId: 2 }
  notify!()
  assert.deepEqual(received, [5, 6])
  off()
  assert.equal(detached, false)
  assert.equal(session.getSnapshot().native.activeTabId, 2)
  session.dispose()
  assert.equal(detached, true)
})

test('optional content services survive UI subscription disposal and retain one document owner across remounts', () => {
  const f = fixture()
  f.session.start()
  const owner = f.session.applicationServicesOwner
  const released: string[] = []
  const unsubscribe = f.session.subscribe(() => {})
  f.session.retainApplicationServices('content', () => { released.push('old binding') })
  unsubscribe()
  assert.equal(released.length, 0)
  assert.equal(f.session.applicationServicesOwner, owner)
  f.session.retainApplicationServices('content', () => { released.push('current binding') })
  f.change({ activeTabId: 2 })
  assert.equal(f.session.getSnapshot().native.activeTabId, 2)
  assert.deepEqual(released, [])
  f.session.dispose(); f.session.dispose()
  assert.deepEqual(released, ['current binding'])
  assert.throws(() => f.session.retainApplicationServices('late', () => {}), /disposed/)
})

test('session starts once, reads cached native identity, and survives adapter detach', () => {
  const f = fixture()
  assert.throws(f.session.getSnapshot, /new/)
  f.session.start()
  f.session.start()
  assert.equal(f.identityListeners.size, 1)
  assert.equal(f.snapshotListeners.size, 1)
  assert.equal(f.changeListeners.size, 1)
  const seen: number[] = []
  const off = f.session.subscribe((snapshot) => seen.push(snapshot.revision))
  const first = f.session.getSnapshot()
  assert.equal(f.session.getSnapshot(), first)
  f.change({})
  assert.equal(f.session.getSnapshot(), first, 'duplicate native notifications do not publish')
  assert.deepEqual(seen, [1])
  off()
  f.change({ revision: 6, activeTabId: 2 })
  assert.equal(f.identityListeners.size, 1, 'UI detach does not stop the native session')
  f.session.subscribe((snapshot) => seen.push(snapshot.revision))
  assert.deepEqual(seen, [1, 2], 'reattaching receives the latest cached state')
  assert.ok(Object.isFrozen(first.native.ids))
  assert.ok(Object.isFrozen(first.native))
  assert.ok(Object.isFrozen(first))
})

test('subscribe-before-read captures native changes during initial connection', () => {
  const f = fixture()
  const subscribe = f.native.tabStripStore.subscribe
  f.native.tabStripStore.subscribe = (listener) => {
    const off = subscribe(listener)
    f.change({ revision: 6, activeTabId: 2 })
    return off
  }
  f.session.start()
  assert.equal(f.session.getSnapshot().native.revision, 6)
  assert.equal(f.session.getSnapshot().native.activeTabId, 2)
  assert.equal(f.session.getSnapshot().revision, 1)
})

test('delivery revisions are distinct from native revisions and reject stale identity', () => {
  const f = fixture()
  f.session.start()
  const seen: number[] = []
  f.session.subscribe((snapshot) => seen.push(snapshot.revision))
  f.change({ revision: 4 })
  f.change({ revision: 6, layoutRevision: 1 })
  assert.deepEqual(seen, [1])
  f.change({ revision: 6, layoutRevision: 3 })
  f.change({ layoutRevision: 4 })
  assert.deepEqual(seen, [1, 2, 3])
  assert.equal(f.session.getSnapshot().native.revision, 6)
  assert.equal(f.session.getSnapshot().native.layoutRevision, 4)
})

test('reentrant observers, including observers added mid-delivery, receive ordered snapshots', () => {
  const f = fixture()
  f.session.start()
  const a: number[] = []
  const b: number[] = []
  const c: number[] = []
  f.session.subscribe((snapshot) => {
    a.push(snapshot.revision)
    if (snapshot.revision === 2) {
      f.change({ revision: 7 })
      f.session.subscribe((value) => c.push(value.revision))
    }
  })
  f.session.subscribe((snapshot) => b.push(snapshot.revision))
  f.change({ revision: 6 })
  f.change({ revision: 8 })
  assert.deepEqual(a, [1, 2, 3, 4])
  assert.deepEqual(b, [1, 2, 3, 4])
  assert.deepEqual(c, [3, 4])
})

test('observer failures and duplicate callback subscriptions are isolated', () => {
  const f = fixture()
  f.session.start()
  const failure = new Error('adapter failed')
  f.session.subscribe(() => { throw failure })
  const seen: number[] = []
  const listener = (snapshot: { revision: number }) => { seen.push(snapshot.revision) }
  const offFirst = f.session.subscribe(listener)
  f.session.subscribe(listener)
  offFirst()
  f.change({ revision: 6 })
  assert.deepEqual(seen, [1, 1, 2])
  assert.deepEqual(f.errors, [failure, failure])
})

test('native commands preserve atomic operations, conflicts, and beforeunload results', async () => {
  const f = fixture()
  await assert.rejects(f.session.activateTab(1), /new/)
  f.session.start()
  const options = { url: 'https://example.test', expectedRevision: 5, placement: { after: 1 } }
  assert.equal(await f.session.openTab(options), f.openResult)
  assert.deepEqual(f.opens, [options])
  assert.equal(await f.session.activateTab(2, 6), f.result)
  const transaction: BrowserShellElectronWebContentsTabTransaction = {
    expectedRevision: 7,
    operations: [
      { type: 'groupTabs', tabs: [1, 2] },
      { type: 'activateTab', tab: 1 },
    ],
  }
  await f.session.execute(transaction)
  assert.deepEqual(f.transactions, [
    { expectedRevision: 6, operations: [{ type: 'activateTab', tab: 2 }] },
    transaction,
  ])
  const closeOptions = { expectedRevision: 5, waitForBeforeUnload: true }
  assert.equal(await f.session.closeTabs([1], closeOptions), f.closeResult)
  assert.deepEqual(f.closes, [{ ids: [1], options: closeOptions }])
  assert.equal(f.session.getSnapshot().native.activeTabId, 1, 'command results do not invent state')
  const conflict = new Error('native revision conflict')
  f.native.applyTabTransactionAsync = async () => { throw conflict }
  await assert.rejects(f.session.activateTab(2, 4), (error) => error === conflict)
  assert.equal(f.transactions.length, 2, 'conflicts are not retried')
})

test('dispose rejects new work, removes all upstream subscriptions, and fences queued callbacks', async () => {
  const f = fixture()
  f.session.start()
  const staleCallback = [...f.identityListeners][0]
  const seen: number[] = []
  f.session.subscribe((value) => {
    seen.push(value.revision)
    if (value.revision === 2) f.session.dispose()
  })
  f.session.subscribe((value) => seen.push(value.revision * 10))
  f.change({ revision: 6 })
  f.session.dispose()
  staleCallback()
  assert.deepEqual(seen, [1, 10, 2])
  assert.equal(f.identityListeners.size + f.snapshotListeners.size + f.changeListeners.size, 0)
  assert.throws(() => f.session.start(), /disposed/)
  assert.throws(f.session.getSnapshot, /disposed/)
  assert.throws(() => f.session.subscribe(() => {}), /disposed/)
  await assert.rejects(f.session.closeTabs([1]), /disposed/)
  await assert.rejects(f.session.openTab({}), /disposed/)
})

test('failed startup rolls back already-installed listeners', () => {
  const f = fixture()
  f.native.onCurrentWindowChanged = () => { throw new Error('native unavailable') }
  assert.throws(() => f.session.start(), /native unavailable/)
  assert.equal(f.identityListeners.size + f.snapshotListeners.size, 0)
  assert.throws(() => f.session.start(), /disposed/)
})

test('missing or incomplete initial native snapshots roll back registration without leaking listeners', () => {
  for (const incomplete of [false, true]) {
    const f = fixture()
    let removed = false
    f.native.onCurrentWindowSnapshotChanged = (listener) => {
      if (incomplete) listener({ membershipComplete: false } as BrowserShellElectronWebContentsCurrentWindowSnapshot)
      return () => { removed = true }
    }
    assert.throws(() => f.session.start(), /initial native window snapshot/)
    assert.equal(removed, true)
    assert.equal(f.identityListeners.size, 0)
  }
})

test('native initial snapshot takes precedence over an uninitialized compact cache', () => {
  const f = fixture()
  const getNativeIdentity = f.native.tabStripStore.getSnapshot
  f.native.tabStripStore.getSnapshot = () => ({
    revision: 0, layoutRevision: 0, ids: [], activeTabId: null, pinnedTabIds: [],
  })
  f.session.start()
  assert.deepEqual(f.session.getSnapshot().native, getNativeIdentity())
  for (const listener of f.identityListeners) listener()
  assert.deepEqual(f.session.getSnapshot().native, getNativeIdentity())
})

test('disposing with a native command in flight does not fabricate cancellation or republish its result', async () => {
  const f = fixture()
  let finish!: (result: BrowserShellElectronWebContentsTabTransactionResult) => void
  f.native.applyTabTransactionAsync = () => new Promise((resolve) => { finish = resolve })
  f.session.start()
  const command = f.session.activateTab(2)
  f.session.dispose()
  finish(f.result)
  assert.equal(await command, f.result)
  assert.throws(f.session.getSnapshot, /disposed/)
})

test('legacy projection adapters attach and release without taking ownership of native observation', () => {
  const f = fixture()
  f.session.start()
  const events: string[] = []
  const service = new RendererNativeTabWindowEventService({
    subscribeSnapshot: f.session.subscribeNativeSnapshots,
    subscribeWindowChanged: f.session.subscribeNativeWindowChanges,
    queueMicrotask: (callback) => callback(),
    requestAnimationFrame: (callback) => callback(),
  })
  const owner = {}
  service.bind(owner, {
    enabled: true,
    prepareSnapshotReconcile: () => true,
    revalidateSnapshot: () => false,
    onSnapshotReconcile: () => events.push('snapshot'),
    onWindowChanged: () => events.push('change'),
  })
  const snapshot = { revision: 6, ids: [1, 2] } as BrowserShellElectronWebContentsCurrentWindowSnapshot
  const details = { revision: 6 } as BrowserShellElectronWebContentsCurrentWindowChangedDetails
  for (const notify of f.snapshotListeners) notify(snapshot)
  for (const notify of f.changeListeners) notify([1, 2], details)
  assert.deepEqual(f.errors, [])
  assert.deepEqual(events, ['snapshot', 'snapshot', 'change'])
  service.release(owner)
  for (const notify of f.snapshotListeners) notify(snapshot)
  assert.deepEqual(events, ['snapshot', 'snapshot', 'change'])
  assert.equal(f.snapshotListeners.size, 1)
  assert.equal(f.changeListeners.size, 1)
})
