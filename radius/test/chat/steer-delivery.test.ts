import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'

import { createChatTurnService, fakeHarness, fakeWebContents, startRequest } from './chat-turn-service-harness.ts'

async function runningTurn(t: TestContext) {
  const harness = fakeHarness('test-harness')
  const fixture = createChatTurnService(t, [harness])
  const page = fakeWebContents()
  const started = await fixture.service.startTurn(
    startRequest({ requestId: 'request-1', provider: 'test-harness', model: 'model-1', cwd: fixture.cwd }),
    page.webContents,
  )
  const turnId = started.turnId!
  const handedToHarness = harness.nextStart()
  fixture.service.continueTurn({ turnId })
  const run = await handedToHarness
  const steeredMarkers = () => fixture.journal.getEventsAfter(turnId, 0)
    .filter(event => event.kind === 'system.notice' && event.payload.presentation === 'steering')
  return { ...fixture, harness, page, turnId, run, steeredMarkers }
}

test('a steer the harness cannot take is one not-delivered result, and the steered marker appears only once a steer is accepted', async (t) => {
  const { service, harness, registered, turnId, steeredMarkers } = await runningTurn(t)
  const steer = (message: string) => service.steerTurn({ turnId, requestId: 'request-1', message })
  const accept = harness.extension.turn.steer

  harness.extension.turn.steer = () => { throw new Error('the native turn already ended') }
  assert.deepEqual(await steer('rejected'), { ok: false, error: 'steer-not-delivered: the native turn already ended' })

  harness.extension.turn.steer = undefined
  assert.deepEqual(await steer('no steer hook'), {
    ok: false,
    error: 'steer-not-delivered: Provider "test-harness" does not support steering an active turn.',
  })

  registered.delete('test-harness')
  assert.deepEqual(await steer('no harness'), {
    ok: false,
    error: 'steer-not-delivered: Harness unavailable for provider "test-harness".',
  })
  assert.deepEqual(steeredMarkers(), [])

  registered.set('test-harness', harness.extension)
  harness.extension.turn.steer = accept
  assert.deepEqual(await steer('accepted'), { ok: true })
  assert.deepEqual(harness.steers.map(input => input.message), ['accepted'])
  assert.deepEqual(steeredMarkers().map(event => event.payload.message), ['Steered conversation'])
})

test('a send that loses the race with the end of the turn starts a fresh turn instead of being dropped', async (t) => {
  const { service, harness, page, cwd, turnId, run, turnCompleted } = await runningTurn(t)
  harness.extension.turn.steer = async () => {
    run.sink.end({ ok: true })
    await turnCompleted(turnId)
    throw new Error('the native turn already ended')
  }

  const response = await service.startTurn(
    startRequest({ requestId: 'request-2', provider: 'test-harness', model: 'model-1', cwd, text: 'sent as the turn ended' }),
    page.webContents,
  )

  assert.equal(response.ok, true)
  assert.equal(response.requestId, 'request-2')
  assert.notEqual(response.turnId, turnId)
  const handedToHarness = harness.nextStart()
  service.continueTurn({ turnId: response.turnId! })
  const fresh = await handedToHarness
  const sent = fresh.request.request.messages.at(-1)
  assert.deepEqual(sent?.parts, [{ type: 'text', text: 'sent as the turn ended' }])
})

test('a send refused by a turn that is still running is reported, not started as a second turn', async (t) => {
  const { service, harness, page, cwd, turnId, journalCalls } = await runningTurn(t)
  harness.extension.turn.steer = () => { throw new Error('busy') }

  const response = await service.startTurn(
    startRequest({ requestId: 'request-2', provider: 'test-harness', model: 'model-1', cwd, text: 'refused' }),
    page.webContents,
  )

  assert.deepEqual(response, { ok: false, error: 'steer-not-delivered: busy' })
  assert.equal(journalCalls.filter(call => call.method === 'createTurn').length, 1)
  assert.equal(service.activeTurnForConversation({ conversationId: 'conversation-1' }).turnId, turnId)
})
