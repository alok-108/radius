import assert from 'node:assert/strict'
import test from 'node:test'
import { settle } from '../chat-conversations/chat-command-bridge-harness.ts'
import { fixture } from '../chat/steer-bridge-fixture.ts'

/** An answer to a question the running turn asked; it names the turn it answers. */
const answerTo = (turnId: string | null) => ({
  type: 'steer', clientMessageId: 'answer', text: 'Yes', preserveDraft: true, expectedTurnId: turnId,
})
const clientMessageIds = (messages: ReadonlyArray<{ metadata?: { clientMessageId?: string } }>) =>
  messages.map(message => message.metadata?.clientMessageId)
const answerResults = (f: Awaited<ReturnType<typeof fixture>>) =>
  f.results().map(({ clientMessageId, ok }) => ({ clientMessageId, ok }))

for (const state of ['ready', 'cancelled']) {
  test(`holds an immediate composer steer until the starting turn is ${state}`, async (t) => {
    const f = await fixture({ starting: true })
    t.after(f.dispose)
    f.command({ type: 'steer', clientMessageId: 'early', text: 'New approach' })
    assert.equal(f.requests().length, 0)
    assert.deepEqual(clientMessageIds(f.pendingSteers()), ['early'])
    if (state === 'ready') f.start()
    else f.stop()
    await settle()
    if (state === 'ready') {
      const { activeTurnId, activeRequestId } = f.turn()
      assert.deepEqual(f.requests(), [{ turnId: activeTurnId, requestId: activeRequestId, message: 'New approach', clientMessageId: 'early' }])
      f.reply({ ok: true })
      await settle()
      assert.deepEqual(clientMessageIds(f.steered()), ['early'])
    } else {
      assert.equal(f.requests().length, 0)
      assert.ok(clientMessageIds(f.queue().map(queued => queued.prepared)).includes('early'),
        'the steer becomes an ordinary queued message')
      f.start()
      await settle()
      assert.equal(f.requests().length, 0)
    }
    assert.equal(f.pendingSteers().length, 0)
  })
}

test('rejects stale answers without steering or queueing them', async (t) => {
  const f = await fixture()
  t.after(f.dispose)
  const answer = answerTo(f.turn().activeTurnId)
  f.replace()
  f.command(answer)
  await settle()
  assert.equal(f.requests().length, 0)
  assert.deepEqual(answerResults(f), [{ clientMessageId: 'answer', ok: false }])
  assert.deepEqual(f.queue().map(queued => queued.id), [f.queued.id], 'nothing joined the queue')
  assert.equal(f.steered().length, 0)
})

for (const state of ['completed', 'replaced']) {
  test(`does not redirect a rejected answer when the original turn is ${state}`, async (t) => {
    const f = await fixture()
    t.after(f.dispose)
    f.command(answerTo(f.turn().activeTurnId))
    if (state === 'replaced') f.replace()
    else f.stop()
    f.reply({ ok: false, error: 'Original turn ended' })
    await settle()
    assert.equal(f.requests().length, 1)
    assert.deepEqual(answerResults(f), [{ clientMessageId: 'answer', ok: false }])
    assert.equal(f.steered().length, 0)
    assert.ok(!clientMessageIds(f.queue().map(queued => queued.prepared)).includes('answer'), 'the answer is not queued')
    assert.ok(!clientMessageIds(f.laterTurns()).includes('answer'), 'the answer is not sent as a new turn')
  })
}

test('delivers duplicate answer events once and persists only after acceptance', async (t) => {
  const f = await fixture()
  t.after(f.dispose)
  const { activeTurnId, activeRequestId } = f.turn()
  const answer = answerTo(activeTurnId)
  f.command(answer)
  f.command(answer)
  assert.deepEqual(f.requests(), [{ turnId: activeTurnId, requestId: activeRequestId, message: 'Yes', clientMessageId: 'answer' }])
  assert.equal(f.steered().length, 0)
  assert.equal(f.results().length, 0)
  f.reply({ ok: true })
  await settle()
  assert.deepEqual(answerResults(f), [{ clientMessageId: 'answer', ok: true }])
  const [steered, ...others] = f.steered()
  assert.equal(others.length, 0)
  assert.deepEqual(steered.parts, [{ type: 'text', text: 'Yes' }])
  assert.equal(steered.metadata?.delivery, 'steer')
  assert.equal(steered.metadata?.turnId, activeTurnId)
})

for (const ok of [true, false]) {
  test(`targets the original request with mixed attachments and handles acceptance=${ok}`, async (t) => {
    const f = await fixture()
    t.after(f.dispose)
    const { activeTurnId, activeRequestId } = f.turn()
    const image = { id: 'image', originalName: 'image.png', mimeType: 'image/png', dataUrl: 'data:image/png;base64,aW1hZ2U=' }
    const text = { id: 'text', originalName: 'notes.txt', mimeType: 'text/plain', dataUrl: 'data:text/plain;base64,aGk=' }
    const imageAttachments = [image, f.file, text]
    f.command({ type: 'steer', clientMessageId: 'files', text: 'Inspect', imageAttachments })
    f.replace()
    await settle()
    const [request, ...otherRequests] = f.requests()
    assert.equal(otherRequests.length, 0)
    assert.equal(request.turnId, activeTurnId)
    assert.equal(request.requestId, activeRequestId)
    assert.deepEqual(request.attachments, [f.file, text])
    assert.deepEqual(request.images, [{ type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' }])
    f.reply(ok ? { ok: true } : { ok: false, error: 'Not readable' })
    await settle()
    assert.equal(f.requests().length, 1)
    if (ok) {
      const [steered] = f.steered()
      assert.deepEqual(steered.metadata?.imageAttachments, [
        { id: 'image', originalName: 'image.png', mimeType: 'image/png' }, f.file,
        { id: 'text', originalName: 'notes.txt', mimeType: 'text/plain' },
      ], 'the transcript keeps every attachment, without the inline bytes')
      assert.equal(steered.metadata?.turnId, activeTurnId)
    } else {
      assert.equal(f.steered().length, 0)
      const requeued = f.queue().find(queued => queued.prepared.metadata?.clientMessageId === 'files')
      assert.deepEqual(requeued?.prepared.body?.imageAttachments, imageAttachments)
    }
  })
}
