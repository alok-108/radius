import assert from 'node:assert/strict'
import test from 'node:test'

import {
  closeMainWindowActiveTab,
  closeMainWindowTab,
  closeMainWindowTabs,
  startWindowSession,
} from '../../src/renderer/browser-runtime/window-session.ts'
import {
  closeTabPeers,
  emptyProjectionWindowAction,
} from '../../src/renderer/features/tabs/runtime/window-close-policy.ts'

// A main-owned window: the page connects to the main window session once and
// every close goes to it as a command. Each test sets what main answers.
const commands: unknown[] = []
let answer: () => unknown = () => ({ closed: true })
Object.defineProperty(globalThis, 'window', { configurable: true, value: {
  webContents: {},
  addEventListener() {},
  browserShell: { windowSession: {
    connect: async () => ({ revision: 1, model: { revision: 7, layoutRevision: 4, ids: [42, 43], activeTabId: 42,
      states: [{ id: 42 }, { id: 43 }], groups: [], layout: { slots: [], activeSlotId: null, focusedCellId: null } } }),
    subscribe: () => () => {},
    disconnect: async () => {},
    command: async (_token: string, command: unknown) => { commands.push(command); return answer() },
  } },
} })
await startWindowSession()

function mainAnswers(next: () => unknown): void {
  commands.length = 0
  answer = next
}

test('a managed close sends one close command and returns only the native receipt', async () => {
  mainAnswers(() => ({ closed: true }))
  assert.deepEqual(await closeMainWindowTab(42), { closed: true })
  assert.deepEqual(commands, [{ type: 'close', tabId: 42 }])

  mainAnswers(() => ({ closed: false, reason: 'beforeunload', history: 'must not cross' }))
  assert.deepEqual(await closeMainWindowTab(42), { closed: false, reason: 'beforeunload' })
  assert.deepEqual(commands, [{ type: 'close', tabId: 42 }])
})

test('a rejected managed close is surfaced and never retried', async () => {
  mainAnswers(() => { throw Error('Main unavailable') })
  await assert.rejects(closeMainWindowTab(42), /Main unavailable/)
  assert.deepEqual(commands, [{ type: 'close', tabId: 42 }])
})

test('malformed main close receipts fail explicitly without predicting success', async () => {
  for (const result of [null, {}, { closed: 'yes' }, { closed: true, reason: 5 }]) {
    mainAnswers(() => result)
    await assert.rejects(closeMainWindowTab(42), /close receipt/i)
    assert.deepEqual(commands, [{ type: 'close', tabId: 42 }])
  }
})

test('a managed batch sends one fenced command and returns a partial native receipt without repair', async () => {
  const result = { closedTabIds: [4], blockedTabIds: [5, 6], ids: [5, 6], activeTabId: 6,
    acceptedRevision: 9, acceptedLayoutRevision: 3, results: { 4: { closed: true }, 5: { closed: false } } }
  mainAnswers(() => result)
  assert.equal(await closeMainWindowTabs([4, 5, 6], { expectedRevision: 8 }), result)
  assert.deepEqual(commands, [{ type: 'close-tabs', tabIds: [4, 5, 6], expectedRevision: 8 }])
})

test('a managed batch rejects renderer successor selection before sending and never retries an IPC rejection', async () => {
  mainAnswers(() => { throw Error('Main unavailable') })
  await assert.rejects(closeMainWindowTabs([4], { nextActiveTabId: 5 }), /successor/)
  assert.deepEqual(commands, [])
  await assert.rejects(closeMainWindowTabs([4]), /Main unavailable/)
  assert.deepEqual(commands, [{ type: 'close-tabs', tabIds: [4] }])
})

test('a managed batch rejects malformed acceptance instead of manufacturing closed ids', async () => {
  const complete = { closedTabIds: [4], blockedTabIds: [], ids: [], acceptedRevision: 9, acceptedLayoutRevision: 3, results: {} }
  const missingOneField = Object.keys(complete).map((field) => ({ ...complete, [field]: undefined }))
  for (const result of [null, {}, { closedTabIds: [4], blockedTabIds: [] }, ...missingOneField]) {
    mainAnswers(() => result)
    await assert.rejects(closeMainWindowTabs([4]), /batch close receipt/)
  }
  mainAnswers(() => complete)
  assert.equal(await closeMainWindowTabs([4]), complete)
})

function rendererCloseService() {
  const calls: Array<[string, number]> = []
  return {
    calls,
    closeOtherTabs: async (tabId: number) => { calls.push(['other', tabId]) },
    closeTabsToRight: async (tabId: number) => { calls.push(['right', tabId]) },
  }
}

for (const [mode, type] of [['other', 'close-other'], ['right', 'close-right']] as const) {
  test(`managed ${type} sends only the native intent and never repairs through the renderer`, async () => {
    const renderer = rendererCloseService()
    mainAnswers(() => ({ closedTabIds: [43] }))
    assert.equal(await closeTabPeers(42, mode, { mainOwned: true, renderer }), undefined)
    assert.deepEqual(commands, [{ type, tabId: 42 }])
    assert.deepEqual(renderer.calls, [])

    mainAnswers(() => { throw Error('Main unavailable') })
    await assert.rejects(closeTabPeers(42, mode, { mainOwned: true, renderer }), /Main unavailable/)
    assert.deepEqual(commands, [{ type, tabId: 42 }])
    assert.deepEqual(renderer.calls, [], 'a failed managed close is not retried by the renderer')
  })

  test(`a standalone window's ${type} uses the renderer close service`, async () => {
    const renderer = rendererCloseService()
    mainAnswers(() => ({}))
    await closeTabPeers(42, mode, { mainOwned: false, renderer })
    assert.deepEqual(renderer.calls, [[mode, 42]])
    assert.deepEqual(commands, [])
  })
}

test('managed active close names no tab and cancels editing only when main closed one', async () => {
  let cancelled = 0
  const onClosed = () => { cancelled += 1 }

  mainAnswers(() => ({ closed: true }))
  assert.equal(await closeMainWindowActiveTab(onClosed), true)
  assert.deepEqual(commands, [{ type: 'close-active' }])
  assert.equal(cancelled, 1)

  mainAnswers(() => ({ closed: false }))
  assert.equal(await closeMainWindowActiveTab(onClosed), false)
  assert.deepEqual(commands, [{ type: 'close-active' }])
  assert.equal(cancelled, 1, 'a cancelled close (beforeunload) keeps the address bar editing state')
})

test('a failed or malformed managed active close reports not closed without retrying', async () => {
  let cancelled = 0
  const warn = console.warn
  console.warn = () => {}
  try {
    for (const next of [() => { throw Error('Main unavailable') }, () => null, () => ({}), () => ({ closed: 'yes' })]) {
      mainAnswers(next)
      assert.equal(await closeMainWindowActiveTab(() => { cancelled += 1 }), false)
      assert.deepEqual(commands, [{ type: 'close-active' }])
    }
  } finally { console.warn = warn }
  assert.equal(cancelled, 0)
})

test('a late empty projection never closes a managed window from the renderer', () => {
  for (const hadTabs of [false, true]) {
    for (const closeWindowOnLastTab of [false, true]) {
      assert.equal(emptyProjectionWindowAction({ mainOwned: true, closeWindowOnLastTab, tabCount: 0, hadTabs }), 'none')
      assert.equal(emptyProjectionWindowAction({ mainOwned: true, closeWindowOnLastTab, tabCount: 2, hadTabs }), 'none')
    }
  }
})

test('a standalone window that closes on its last tab closes only after it has had a tab', () => {
  const standalone = { mainOwned: false, closeWindowOnLastTab: true }
  assert.equal(emptyProjectionWindowAction({ ...standalone, tabCount: 0, hadTabs: false }), 'none',
    'the empty projection before the first tab arrives must not close the window')
  assert.equal(emptyProjectionWindowAction({ ...standalone, tabCount: 1, hadTabs: false }), 'remember-tabs')
  assert.equal(emptyProjectionWindowAction({ ...standalone, tabCount: 0, hadTabs: true }), 'close-window')
  assert.equal(emptyProjectionWindowAction({ mainOwned: false, closeWindowOnLastTab: false, tabCount: 0, hadTabs: true }), 'none')
})
