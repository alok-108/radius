import assert from 'node:assert/strict'
import test from 'node:test'

import { chatTurnEndChannel } from '../../src/shared/chat/contracts.ts'
import { createChatTurnService, fakeHarness, fakeWebContents, startRequest } from '../chat/chat-turn-service-harness.ts'

test('a turn for a harness that is not installed is refused instead of running on Pi', async (t) => {
  const { service, journalCalls, piRuns, cwd } = createChatTurnService(t)

  const response = await service.startTurn(
    startRequest({ requestId: 'request-1', provider: 'missing-harness', model: 'model-1', cwd }),
    fakeWebContents().webContents,
  )

  assert.deepEqual(response, {
    ok: false,
    requestId: 'request-1',
    error: 'unsupported-runtime: Harness unavailable for provider "missing-harness".',
  })
  assert.equal(service.activeTurnForConversation({ conversationId: 'conversation-1' }).turnId, null)
  assert.deepEqual(journalCalls.filter(call => call.method === 'createTurn'), [])
  assert.deepEqual(piRuns, [])
})

test('a turn whose harness goes away before it runs ends as unsupported instead of running on Pi', async (t) => {
  const harness = fakeHarness('test-harness')
  const { service, registered, turnCompleted, piRuns, cwd } = createChatTurnService(t, [harness])
  const page = fakeWebContents()
  const started = await service.startTurn(
    startRequest({ requestId: 'request-1', provider: 'test-harness', model: 'model-1', cwd }),
    page.webContents,
  )
  const turnId = started.turnId!

  registered.delete('test-harness')
  service.continueTurn({ turnId })
  await turnCompleted(turnId)

  const end = page.sent.find(message => message.channel === chatTurnEndChannel(turnId))
  assert.deepEqual(end?.payload, {
    ok: false,
    reason: 'unsupported-runtime',
    message: 'Harness unavailable for provider "test-harness".',
  })
  assert.deepEqual(piRuns, [])
  assert.deepEqual(harness.starts, [])
})

test('a send during a running turn steers it only when the send selects the same harness and model', async (t) => {
  const harnessA = fakeHarness('harness-a')
  const harnessB = fakeHarness('harness-b')
  const { service, cwd } = createChatTurnService(t, [harnessA, harnessB])
  const page = fakeWebContents()
  const running = await service.startTurn(
    startRequest({ requestId: 'request-1', provider: 'harness-a', model: 'model-a1', cwd }),
    page.webContents,
  )
  const handedToHarness = harnessA.nextStart()
  service.continueTurn({ turnId: running.turnId! })
  const run = await handedToHarness
  assert.equal(run.request.context.runtime.provider, 'harness-a')
  assert.equal(run.request.context.runtime.model, 'model-a1')

  const otherHarness = await service.startTurn(
    startRequest({ requestId: 'request-2', provider: 'harness-b', model: 'model-b1', cwd, text: 'for harness b' }),
    page.webContents,
  )
  assert.equal(otherHarness.ok, true)
  assert.notEqual(otherHarness.turnId, running.turnId)

  const otherModel = await service.startTurn(
    startRequest({ requestId: 'request-3', provider: 'harness-a', model: 'model-a2', cwd, text: 'for model a2' }),
    page.webContents,
  )
  assert.equal(otherModel.ok, true)
  assert.notEqual(otherModel.turnId, running.turnId)
  assert.equal(harnessA.steers.length, 0)
  assert.equal(harnessB.steers.length, 0)

  const sameRuntime = await service.startTurn(
    startRequest({ requestId: 'request-4', provider: 'harness-a', model: 'model-a1', cwd, text: 'follow up' }),
    page.webContents,
  )
  assert.equal(sameRuntime.ok, true)
  assert.equal(sameRuntime.turnId, running.turnId)
  assert.equal(sameRuntime.requestId, 'request-1')
  assert.deepEqual(harnessA.steers.map(input => [input.requestId, input.message]), [['request-1', 'follow up']])
  assert.deepEqual(harnessB.steers, [])
})
