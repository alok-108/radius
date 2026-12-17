import assert from 'node:assert/strict'
import test from 'node:test'

import type { CanonicalRadiusAgentEvent } from '@inspector/chat-core'
import { chatTurnEndChannel } from '../../src/shared/chat/contracts.ts'
import { getStoppedChatStatusEventId } from '../../src/shared/chat/stopped-turn.ts'
import { createChatTurnService, fakeHarness, fakeWebContents, startRequest } from '../chat/chat-turn-service-harness.ts'

const nextImmediate = () => new Promise<void>((resolve) => { setImmediate(resolve) })

test('a stopped turn records its stopped notice before the finished transcript is read for history', async (t) => {
  const harness = fakeHarness('test-harness')
  const { service, journalCalls, turnCompleted, cwd } = createChatTurnService(t, [harness])
  const started = await service.startTurn(
    startRequest({ requestId: 'request-1', provider: 'test-harness', model: 'model-1', cwd }),
    fakeWebContents().webContents,
  )
  const turnId = started.turnId!

  service.cancelTurn({ turnId })
  await turnCompleted(turnId)

  const historyRead = journalCalls.findLast(call => (
    call.method === 'getEventsAfter' && call.args[0] === turnId && call.args[1] === 0
  ))
  assert.ok(historyRead, 'the finished transcript was read')
  const events = historyRead.result as CanonicalRadiusAgentEvent[]
  const stopped = events.findIndex(event => event.eventId === getStoppedChatStatusEventId(turnId))
  assert.notEqual(stopped, -1, 'the transcript read for history already holds the stopped notice')
  assert.equal(events[stopped].kind, 'system.notice')
  assert.equal(events[stopped].payload.presentation, 'stopped')
  assert.ok(stopped < events.findIndex(event => event.kind === 'turn.completed'))
})

test('only a running turn can be steered: a starting, launching or cancelling turn never reaches the harness', async (t) => {
  const harness = fakeHarness('test-harness')
  const { service, journal, turnCompleted, cwd } = createChatTurnService(t, [harness])
  const page = fakeWebContents()
  const started = await service.startTurn(
    startRequest({ requestId: 'request-1', provider: 'test-harness', model: 'model-1', cwd }),
    page.webContents,
  )
  const turnId = started.turnId!
  const steer = (message: string) => service.steerTurn({ turnId, requestId: 'request-1', message })

  assert.deepEqual(await steer('while starting'), { ok: false, error: 'Unknown active chat turn.' })

  const handedToHarness = harness.nextStart()
  assert.deepEqual(service.continueTurn({ turnId }), { ok: true })
  assert.deepEqual(await steer('while launching'), { ok: false, error: 'Unknown active chat turn.' })
  assert.equal(harness.steers.length, 0)

  const run = await handedToHarness
  assert.deepEqual(await steer('while running'), { ok: true })
  assert.deepEqual(harness.steers.map(input => [input.requestId, input.message]), [['request-1', 'while running']])

  service.cancelTurn({ turnId })
  assert.deepEqual(harness.aborts, ['request-1'])
  assert.deepEqual(await steer('while cancelling'), { ok: false, error: 'Unknown active chat turn.' })
  assert.equal(harness.steers.length, 1)
  assert.equal(service.activeTurnForConversation({ conversationId: 'conversation-1' }).turnId, turnId)

  run.sink.end({ ok: false, reason: 'aborted' })
  await turnCompleted(turnId)
  assert.equal(journal.listConversationTurns('conversation-1')[0].status, 'cancelled')
  assert.equal(service.activeTurnForConversation({ conversationId: 'conversation-1' }).turnId, null)
})

test('a turn stopped before its harness starts ends as stopped without reaching the harness', async (t) => {
  const harness = fakeHarness('test-harness')
  const { service, journal, turnCompleted, cwd } = createChatTurnService(t, [harness])
  const page = fakeWebContents()
  const started = await service.startTurn(
    startRequest({ requestId: 'request-1', provider: 'test-harness', model: 'model-1', cwd }),
    page.webContents,
  )
  const turnId = started.turnId!

  assert.deepEqual(service.continueTurn({ turnId }), { ok: true })
  service.cancelTurn({ turnId })
  await turnCompleted(turnId)
  await nextImmediate()

  assert.deepEqual(harness.starts, [])
  assert.equal(journal.listConversationTurns('conversation-1')[0].status, 'cancelled')
  const end = page.sent.find(message => message.channel === chatTurnEndChannel(turnId))
  assert.equal((end?.payload as { reason?: string }).reason, 'aborted')
  assert.deepEqual(service.continueTurn({ turnId }), { ok: false, error: 'Unknown chat turn.' })
})

test('an edit resubmit replaces the running turn instead of steering it', async (t) => {
  const harness = fakeHarness('test-harness')
  const { service, journalCalls, cwd } = createChatTurnService(t, [harness])
  const page = fakeWebContents()
  const first = await service.startTurn(
    startRequest({ requestId: 'request-1', provider: 'test-harness', model: 'model-1', cwd }),
    page.webContents,
  )
  const handedToHarness = harness.nextStart()
  service.continueTurn({ turnId: first.turnId! })
  const replacedRun = await handedToHarness

  const resubmit = await service.startTurn(
    startRequest({ requestId: 'request-2', provider: 'test-harness', model: 'model-1', cwd, text: 'edited', restartPolicy: 'replace-active' }),
    page.webContents,
  )

  assert.equal(resubmit.ok, true)
  assert.notEqual(resubmit.turnId, first.turnId)
  assert.equal(resubmit.requestId, 'request-2')
  assert.deepEqual(harness.steers, [])
  assert.deepEqual(harness.aborts, ['request-1'])
  assert.equal(journalCalls.find(call => call.method === 'completeTurn' && call.args[0] === first.turnId)?.args[1], 'cancelled')
  const recorded = () => journalCalls
    .filter(call => call.method === 'appendEvents')
    .flatMap(call => call.args[0] as CanonicalRadiusAgentEvent[])
    .filter(event => event.turnId === first.turnId)
  const replacedEvents = recorded()
  assert.ok(replacedEvents.some(event => event.eventId === getStoppedChatStatusEventId(first.turnId!)))
  assert.equal(replacedEvents.at(-1)?.kind, 'turn.completed')
  const end = page.sent.find(message => message.channel === chatTurnEndChannel(first.turnId!))
  assert.equal((end?.payload as { reason?: string }).reason, 'aborted')
  assert.equal(service.activeTurnForConversation({ conversationId: 'conversation-1' }).turnId, resubmit.turnId)

  replacedRun.sink.emitCanonicalEvents?.([{ kind: 'system.notice', payload: { message: 'late output' } }], 'model-1')
  assert.equal(recorded().length, replacedEvents.length, 'output the replaced run still produces is dropped')
})
