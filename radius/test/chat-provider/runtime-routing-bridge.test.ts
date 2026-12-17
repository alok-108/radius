import assert from 'node:assert/strict'
import test from 'node:test'
import { acceptTurnsFor, endTurn, installBridge, settle, turnStarts } from '../chat-conversations/chat-command-bridge-harness.ts'

const turnStartFor = (clientMessageId: string) => {
  const start = turnStarts.find(turn => turn.request.messages.at(-1)?.metadata?.clientMessageId === clientMessageId)
  assert.ok(start, `main was asked to start a turn for ${clientMessageId}`)
  return start
}
const selected = { provider: 'codex-bridge', model: 'codex-bridge/gpt-5.4', intelligenceLevel: 'high', speed: 'fast' }

for (const type of ['send', 'queue'] as const) {
  test(`a ${type} command applies the runtime the page selected before its turn is routed`, async (t) => {
    const chatId = `runtime-${type}`
    const bridge = installBridge({ url: `radius://chat/?id=${chatId}`, conversations: [{ id: chatId, label: 'Chat' }] })
    t.after(bridge.dispose)

    bridge.command({ type, chatId, clientMessageId: `${type}-selected`, text: 'hello', runtime: selected })
    await settle()

    const commits = bridge.callsTo('setRuntimeSelection') as Array<[string, typeof selected]>
    assert.equal(commits.length, 1, 'the runtime is committed to the conversation once')
    const [[conversationId, committed]] = commits
    assert.equal(conversationId, chatId)
    assert.deepEqual(
      { provider: committed.provider, model: committed.model, intelligenceLevel: committed.intelligenceLevel, speed: committed.speed },
      selected, 'the conversation is told about the runtime the command carried')
    const start = turnStartFor(`${type}-selected`)
    for (const field of ['provider', 'model', 'intelligenceLevel', 'speed'] as const) {
      assert.equal(start.context.runtime[field], selected[field], `turn context ${field}`)
      assert.equal(start.request[field], selected[field], `turn request ${field}`)
    }
    const message = start.request.messages.at(-1)
    assert.equal(message?.metadata?.provider, selected.provider)
    assert.equal(message?.metadata?.model, selected.model)
  })
}

test('a send without a runtime routes with every field of the conversation runtime and changes nothing', async (t) => {
  const bridge = installBridge({ url: 'radius://chat/?id=runtime-default', conversations: [{ id: 'runtime-default', label: 'Chat' }] })
  t.after(bridge.dispose)

  bridge.command({ type: 'send', chatId: 'runtime-default', clientMessageId: 'send-default', text: 'hello' })
  await settle()

  assert.deepEqual(bridge.callsTo('setRuntimeSelection'), [])
  const { context, request } = turnStartFor('send-default')
  assert.notEqual(context.runtime.provider, selected.provider)
  for (const field of ['provider', 'model', 'credentialSource', 'intelligenceLevel', 'speed', 'agentExecutionMode'] as const) {
    assert.ok(context.runtime[field], `the conversation runtime has a ${field}`)
    assert.equal(request[field], context.runtime[field], `turn request ${field}`)
  }
})

test('a command whose runtime is older than the conversation runtime does not roll the conversation back', async (t) => {
  const bridge = installBridge({ url: 'radius://chat/?id=runtime-stale', conversations: [{ id: 'runtime-stale', label: 'Chat' }] })
  t.after(bridge.dispose)

  bridge.command({ type: 'send', chatId: 'runtime-stale', clientMessageId: 'send-newer', text: 'first', runtime: { ...selected, revision: 5 } })
  await settle()
  bridge.command({ type: 'send', chatId: 'runtime-stale', clientMessageId: 'send-older', text: 'second',
    runtime: { provider: 'claude-code', model: 'claude-code/opus-5-5', revision: 2 } })
  await settle()

  assert.equal(bridge.callsTo('setRuntimeSelection').length, 1, 'only the newer runtime is committed')
  const start = turnStartFor('send-older')
  assert.equal(start.context.runtime.provider, selected.provider)
  assert.equal(start.request.model, selected.model)
})

test('a message queued behind a running turn is sent with the runtime it was queued with, even after the conversation switches model', async (t) => {
  acceptTurnsFor('runtime-queued')
  const bridge = installBridge({ url: 'radius://chat/?id=runtime-queued', conversations: [{ id: 'runtime-queued', label: 'Chat' }] })
  t.after(bridge.dispose)
  bridge.command({ type: 'send', chatId: 'runtime-queued', clientMessageId: 'running', text: 'first' })
  await settle()
  const running = bridge.activeTurn('runtime-queued')
  assert.equal(running.isStreaming, true)

  bridge.command({ type: 'queue', chatId: 'runtime-queued', clientMessageId: 'queued-pick', text: 'second', runtime: selected })
  bridge.command({ type: 'queue', chatId: 'runtime-queued', clientMessageId: 'queued-plain', text: 'third' })
  bridge.command({ type: 'select-runtime', chatId: 'runtime-queued', runtime: { provider: 'claude-code', model: 'claude-code/opus-5-5' } })
  const chips = bridge.snapshots().at(-1)?.composer?.queuedMessages
  assert.deepEqual(chips?.map(chip => chip.text), ['second', 'third'])
  assert.equal(chips?.[0].runtime?.model, selected.model, 'the chip remembers the model picked for this one message')
  assert.equal(chips?.[1].runtime, undefined, 'a message queued without a pick carries none')
  await settle()
  assert.equal(turnStarts.some(turn => turn.request.messages.at(-1)?.metadata?.clientMessageId === 'queued-pick'), false,
    'the queued message waits for the running turn')

  endTurn(running.activeTurnId!)
  await settle()

  const start = turnStartFor('queued-pick')
  assert.equal(start.request.provider, selected.provider)
  assert.equal(start.request.model, selected.model)
  assert.equal(start.context.runtime.model, selected.model)
  assert.equal(start.request.messages.at(-1)?.metadata?.model, selected.model)
})
