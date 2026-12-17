import assert from 'node:assert/strict'
import test from 'node:test'

import { CHAT_TURN_VIEWPORT_PROJECTION_SCHEMA_VERSION } from '../../src/main/lib/chat/chat-turn-viewport-projection.ts'
import { createChatTurnService, fakeHarness, fakeWebContents, startRequest } from './chat-turn-service-harness.ts'

/** Lets work the service deferred with setImmediate run, a bounded number of times. */
async function withinImmediates<T>(pending: Promise<T>, rounds = 20): Promise<T | null> {
  let settled: { value: T } | null = null
  void pending.then((value) => { settled = { value } })
  for (let round = 0; round < rounds && !settled; round += 1) {
    await new Promise<void>((resolve) => { setImmediate(resolve) })
  }
  return (settled as { value: T } | null)?.value ?? null
}

test('a turn cancelled for a replacement has its viewport projection stored without waiting for a viewport request', async (t) => {
  const harness = fakeHarness('test-harness')
  const { service, journalCall, cwd } = createChatTurnService(t, [harness])
  const page = fakeWebContents()
  const first = await service.startTurn(
    startRequest({ requestId: 'request-1', provider: 'test-harness', model: 'model-1', cwd }),
    page.webContents,
  )
  const handedToHarness = harness.nextStart()
  service.continueTurn({ turnId: first.turnId! })
  await handedToHarness

  const replacement = await service.startTurn(
    startRequest({ requestId: 'request-2', provider: 'test-harness', model: 'model-1', cwd, text: 'edited', restartPolicy: 'replace-active' }),
    page.webContents,
  )
  assert.equal(replacement.ok, true)

  const stored = await withinImmediates(journalCall('storeViewportProjection', args => args[0] === first.turnId))
  assert.ok(stored, 'a projection of the replaced turn was handed to the journal')
  assert.equal(stored.args[1], CHAT_TURN_VIEWPORT_PROJECTION_SCHEMA_VERSION)
  assert.equal(typeof JSON.parse(stored.args[2] as string), 'object')
})
