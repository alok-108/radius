import assert from 'node:assert/strict'
import test from 'node:test'
import { installBridge } from '../chat-conversations/chat-command-bridge-harness.ts'

// A pending question or plan asks for keyboard focus so it can be answered
// without a click. Only the tab whose page asked is focused, and a page that
// is not ready yet is tried again shortly after.

const focusCommand = (browserTabId: number) =>
  ({ type: 'focus-chat-action', browserTabId, actionKind: 'question', actionId: 'question-1' })

test('a pending question focuses its own tab\'s page', (t) => {
  const bridge = installBridge({ focusGuest: () => true })
  t.after(bridge.dispose)
  bridge.command(focusCommand(bridge.tabId))
  assert.deepEqual(bridge.callsTo('focusContentViewGuestForTab'), [[bridge.tabId]])
})

test('a focus request for another tab focuses nothing', (t) => {
  const bridge = installBridge({ focusGuest: () => true })
  t.after(bridge.dispose)
  bridge.command(focusCommand(bridge.tabId + 1000))
  assert.deepEqual(bridge.callsTo('focusContentViewGuestForTab'), [])
})

test('a page that cannot take focus yet is tried again until it does', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let ready = false
  const bridge = installBridge({ focusGuest: () => ready })
  t.after(bridge.dispose)
  bridge.command(focusCommand(bridge.tabId))
  assert.equal(bridge.callsTo('focusContentViewGuestForTab').length, 1)

  ready = true
  t.mock.timers.tick(50)
  assert.equal(bridge.callsTo('focusContentViewGuestForTab').length, 2)
  t.mock.timers.tick(150)
  assert.equal(bridge.callsTo('focusContentViewGuestForTab').length, 2, 'no retry after focus was taken')
})

test('focus is tried three times at most', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const bridge = installBridge()
  t.after(bridge.dispose)
  bridge.command(focusCommand(bridge.tabId))
  t.mock.timers.tick(1000)
  assert.deepEqual(bridge.callsTo('focusContentViewGuestForTab'), [[bridge.tabId], [bridge.tabId], [bridge.tabId]])
})
