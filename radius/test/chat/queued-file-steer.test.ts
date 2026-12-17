import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import test, { type TestContext } from 'node:test'
import { BrowserShellPendingSteersStore } from '../../src/renderer/features/chat/host/browser-shell-pending-steers-store.ts'
import { BrowserShellQueuedMessagesStore } from '../../src/renderer/features/chat/host/browser-shell-queued-messages-store.ts'
import { settle } from '../chat-conversations/chat-command-bridge-harness.ts'
import { fixture } from './steer-bridge-fixture.ts'

const unreadable = 'Attachment is no longer readable: screen.mov'

/** Runs the bridge's one-tick deferred snapshot refresh and lets it post. */
async function refresh(t: TestContext): Promise<void> {
  t.mock.timers.tick(1)
  await settle()
}

test('queued mixed files and images dispatch once across duplicate bridge events', async (t) => {
  const f = await fixture()
  t.after(f.dispose)
  f.click(); f.click()
  await settle()
  assert.equal(f.requests().length, 1)
  assert.deepEqual(f.requests()[0].attachments?.[0], f.file)
  assert.equal(f.requests()[0].images?.[0].mimeType, 'image/png')
  assert.equal(f.queue().length, 0)
  assert.equal(f.steered().length, 0)
  f.reply({ ok: true })
  await settle()
  assert.equal(f.steered().length, 1)
  assert.equal(f.reserveSteer(), true)
})

test('rejected file steering restores all queue metadata, reports the reason, and remains retryable', async (t) => {
  const f = await fixture()
  t.after(f.dispose)
  f.click()
  await settle()
  f.reply({ ok: false, error: unreadable })
  await settle()
  const restored = f.queue()[0]
  assert.equal(restored.prepared, f.queued.prepared)
  assert.equal(restored.html, f.queued.html)
  assert.equal(restored.quoteAttachments, f.queued.quoteAttachments)
  assert.equal(restored.steerError, unreadable)
  assert.equal(f.results()[0].queued, true)
  assert.equal(f.steered().length, 0)
  f.click()
  await settle()
  assert.equal(f.requests().length, 2)
  assert.equal(f.requests()[1].clientMessageId, f.requests()[0].clientMessageId)
  f.reply({ ok: true })
  await settle()
  assert.equal(f.queue().length, 0)
  assert.equal(f.steered().length, 1)
})

for (const flushRemoval of [false, true]) {
  test(`failed steer reaches the chat page without a session update (${flushRemoval ? 'separate' : 'coalesced'} queue refreshes)`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const f = await fixture()
    t.after(f.dispose)
    await refresh(t)
    const initial = f.bridge.snapshots().at(-1)!
    const before = f.bridge.snapshots().length
    assert.equal(initial.composer?.queuedMessages?.[0].id, f.queued.id)
    assert.equal(initial.composer?.queuedMessages?.[0].steerError, undefined)

    f.click()
    await settle()
    if (flushRemoval) {
      await refresh(t)
      assert.equal(f.bridge.snapshots().at(-1)?.composer?.queuedMessages?.length, 0)
    }
    f.reply({ ok: false, error: unreadable })
    await settle()
    // No provider, transcript, Git, runtime, or page-ready event is emitted.
    // Only the queue subscription schedules the deferred refresh.
    await refresh(t)
    const restored = f.bridge.snapshots().at(-1)!
    assert.equal(f.bridge.snapshots().length - before, flushRemoval ? 2 : 1)
    assert.deepEqual(restored.session, initial.session)
    assert.equal(restored.composer?.queuedMessages?.[0].id, f.queued.id)
    assert.equal(restored.composer?.queuedMessages?.[0].steerError, unreadable)
    assert.equal(f.steered().length, 0)
  })
}

test('an immediate queued steer waits for the sent message to acquire turn IDs', async (t) => {
  const f = await fixture({ starting: true })
  t.after(f.dispose)
  f.click(); f.click()
  await settle()
  assert.equal(f.requests().length, 0)
  assert.equal(f.queue().length, 0)
  f.start()
  await settle()
  assert.equal(f.requests().length, 1)
  assert.equal(f.requests()[0].turnId, f.turn().activeTurnId)
  assert.equal(f.requests()[0].requestId, f.turn().activeRequestId)
  f.reply({ ok: true })
  await settle()
  assert.equal(f.steered().length, 1)
})

test('failed startup returns an immediate queued steer to the queue, which sends it as its own turn and never steers', async (t) => {
  const f = await fixture({ starting: true })
  t.after(f.dispose)
  f.click()
  await settle()
  assert.equal(f.queue().length, 0, 'the steer left the queue while it waits for the turn')
  f.stop()
  await settle()
  assert.deepEqual(f.laterTurns().map(message => message.parts), [[{ type: 'text', text: 'Inspect the files' }]],
    'the idle conversation drains the restored message as a normal turn')
  assert.equal(f.reserveSteer(), true, 'the steer reservation was released')
  f.start()
  await settle()
  assert.equal(f.requests().length, 0)
  assert.equal(f.steered().length, 0)
})

test('a queued steer stays visible across startup and acknowledgement with one stable identity', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = await fixture({ starting: true })
  t.after(f.dispose)
  await refresh(t)
  f.click()
  await settle()
  await refresh(t)
  const pending = f.bridge.snapshots().at(-1)!.session!.messages!.at(-1)!
  assert.equal(f.bridge.snapshots().at(-1)!.composer!.queuedMessages!.length, 0)
  assert.equal(pending.metadata?.delivery, 'steer')
  assert.equal(pending.metadata?.clientMessageId, `queue-steer-${f.queued.id}`)
  assert.equal(pending.metadata?.imageAttachments?.length, 2)
  assert.equal(f.requests().length, 0)
  assert.equal(f.steered().length, 0)
  f.start()
  await settle()
  await refresh(t)
  assert.equal(f.bridge.snapshots().at(-1)!.session!.messages!.length, 2)
  assert.equal(f.bridge.snapshots().at(-1)!.session!.messages!.at(-1)!.metadata?.turnId, f.turn().activeTurnId)
  assert.equal(f.steered().length, 0)
  f.reply({ ok: true })
  await settle()
  await refresh(t)
  const confirmed = f.bridge.snapshots().at(-1)!.session!.messages!
  assert.equal(confirmed.length, 2)
  assert.equal(confirmed.at(-1)!.metadata?.clientMessageId, pending.metadata?.clientMessageId)
  assert.equal(f.pendingSteers().length, 0)
})

test('a failed background drain stops after three attempts and preserves the editable message', async () => {
  let attempts = 0
  const store = new BrowserShellQueuedMessagesStore({
    isStreaming: () => false,
    subscribe: () => () => {},
    send: async () => {
      attempts++
      throw new Error('failed to start turn')
    },
  })
  const queued = store.enqueue({
    scopeId: 'scope', sessionId: 'session', conversationId: 'chat',
    text: 'Inspect the files', inputText: 'Inspect the files', html: '<p>Inspect the files</p>', quoteAttachments: [],
    prepared: { text: 'Inspect the files', body: {}, metadata: {} },
    chatContext: { identity: { scopeId: 'scope', sessionId: 'session', conversationId: 'chat' } } as Parameters<typeof store.enqueue>[0]['chatContext'],
  })
  await setImmediate()
  store.requestDrain('scope', 'chat')
  await setImmediate()
  assert.equal(attempts, 3)
  const queue = store.getQueue('scope', 'chat')
  assert.equal(queue.length, 1)
  assert.equal(queue[0]!.id, queued.id)
  assert.equal(queue[0]!.suspended, true)
  assert.equal(queue[0]!.prepared, queued.prepared)
  assert.equal(queue[0]!.html, queued.html)
})

test('a pending steer reuses its projection and reconciles only newly confirmed messages', () => {
  const pending = new BrowserShellPendingSteersStore()
  const message = { id: 'queued', role: 'user' as const, parts: [], metadata: { clientMessageId: 'pending' } }
  pending.put('scope', 'session', message)
  const old = { ...message, id: 'old', metadata: { clientMessageId: 'old' } }
  const change = { revision: 1, start: 0 }
  const first = pending.project('scope', 'session', [old], change)
  assert.deepEqual(first, [old, message])
  const guarded = new Proxy(old, { get() { throw Error('revisited unchanged message') } })
  assert.equal(pending.project('scope', 'session', [guarded], change), first)
  const confirmed = [guarded, message]
  assert.equal(pending.project('scope', 'session', confirmed, { revision: 2, previous: 1, start: 1 }), confirmed)
  assert.deepEqual(pending.project('scope', 'session', [message], { revision: 4, previous: 3, start: 1 }), [message])
})
