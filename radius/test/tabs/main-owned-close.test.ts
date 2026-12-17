import assert from 'node:assert/strict'
import test from 'node:test'

import {
  closeMainWindowTab,
  closeMainWindowTabs,
  startWindowSession,
} from '../../src/renderer/browser-runtime/window-session.ts'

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
