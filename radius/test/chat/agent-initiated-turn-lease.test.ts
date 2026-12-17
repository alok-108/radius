import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'

import {
  BROWSER_HARNESS_CONTROL_LEASE_GRACE_MS,
  assertBrowserHarnessControlLeaseActive,
  browserHarnessLeaseProvider,
  isBrowserHarnessControlLeaseActive,
} from '../../src/main/features/browser-harness/rpc/browser-harness-control-lease.ts'
import { createChatTurnService, fakeHarness, fakeWebContents, startRequest } from './chat-turn-service-harness.ts'

// A background wake-up (task notification, auto-continuation) mints a turn
// with no chat surface attached, so nothing heartbeats its browser-control
// lease. Without a hold, every browser tool call fails 20 s into the turn.

/** Moves the clock in steps shorter than the hold's refresh interval, as real time would. */
function advance(t: TestContext, ms: number): void {
  for (let elapsed = 0; elapsed < ms; elapsed += 5_000) t.mock.timers.tick(5_000)
}

function agentTurn(t: TestContext, windows: Array<{ destroyed: boolean }>) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] })
  const harness = fakeHarness('test-harness')
  const fixture = createChatTurnService(t, [harness])
  for (const window of windows) {
    fixture.windows.push({ isDestroyed: () => window.destroyed, webContents: fakeWebContents().webContents })
  }
  const handle = fixture.service.startAgentInitiatedTurn({
    conversationId: 'conversation-1',
    source: 'test-harness',
    modelId: 'model-1',
    baseRequest: startRequest({ requestId: 'request-1', provider: 'test-harness', model: 'model-1', cwd: fixture.cwd }),
    reason: 'task-notification',
  })
  assert.ok(handle)
  return { ...fixture, handle }
}

test('an agent-initiated turn keeps browser control past the grace period with no chat surface attached', (t) => {
  const { handle } = agentTurn(t, [{ destroyed: false }])

  assert.equal(isBrowserHarnessControlLeaseActive(handle.controlLease), true)
  advance(t, BROWSER_HARNESS_CONTROL_LEASE_GRACE_MS * 3)
  assert.equal(isBrowserHarnessControlLeaseActive(handle.controlLease), true)
})

test('an agent-initiated turn counts as hosted while any window is open, and loses browser control once none is', (t) => {
  const closing = { destroyed: true }
  const open = { destroyed: false }
  const { handle } = agentTurn(t, [closing, open])

  advance(t, BROWSER_HARNESS_CONTROL_LEASE_GRACE_MS * 2)
  assert.equal(isBrowserHarnessControlLeaseActive(handle.controlLease), true)

  open.destroyed = true
  advance(t, BROWSER_HARNESS_CONTROL_LEASE_GRACE_MS / 2)
  assert.equal(isBrowserHarnessControlLeaseActive(handle.controlLease), false)
  assert.throws(
    () => assertBrowserHarnessControlLeaseActive(handle.controlLease, 'browser_run'),
    /requires an active visible chat connection/,
  )
})

test('an agent-initiated turn started with no window open has no browser control', (t) => {
  const { handle } = agentTurn(t, [])

  assert.equal(isBrowserHarnessControlLeaseActive(handle.controlLease), false)
})

test('the agent-turn handle carries the lease its browser tools present, and the lease ends with the turn', async (t) => {
  const { handle, turnCompleted } = agentTurn(t, [{ destroyed: false }])

  assert.equal(handle.controlLease.requestId, handle.requestId)
  assert.equal(handle.controlLease.turnId, handle.turnId)
  assert.equal(browserHarnessLeaseProvider(handle.controlLease), 'test-harness')
  assert.doesNotThrow(() => assertBrowserHarnessControlLeaseActive(handle.controlLease, 'browser_run'))

  handle.sink.end({ ok: true })
  await turnCompleted(handle.turnId)
  assert.equal(isBrowserHarnessControlLeaseActive(handle.controlLease), false)
})
