import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'

import {
  BrowserShellQueuedMessagesStore,
  type QueuedConversationMessage,
} from '../../src/renderer/features/chat/host/browser-shell-queued-messages-store.ts'
import { toChatPageCommand } from '../../src/renderer/features/tabs/hooks/chat-page-command.ts'

test('page commands keep send, steer and queue payloads distinct while normalizing their attachments once', () => {
  const file = { id: 'f', originalName: 'report.txt' }
  const tab = { kind: 'browser-tab', tabIds: ['tab:1'] }
  for (const type of ['send', 'steer', 'queue'] as const) {
    let reads = 0
    const command = toChatPageCommand({
      type, chatId: 'chat', text: 'send', inputText: 'raw', expectedTurnId: 'turn',
      preserveDraft: true, resubmit: { messageIndex: 2 }, codexContextRecovery: 'image-limit',
      get imageAttachments() { reads++; return [file, null] },
      quoteAttachments: [{ id: 'q', text: ' selection ' }, {}], tabAttachments: [tab, null],
    })
    assert.equal(reads, 1)
    assert.equal(command?.type, type)
    assert.deepEqual(command, {
      type, chatId: 'chat', text: 'send', imageAttachments: [file],
      quoteAttachments: [{ id: 'q', text: 'selection' }], tabAttachments: [tab],
      ...(type === 'queue' ? { inputText: 'raw' } : { preserveDraft: true }),
      ...(type === 'steer' ? { expectedTurnId: 'turn' } : {}),
      ...(type === 'send' ? { resubmit: { messageIndex: 2 }, codexContextRecovery: 'image-limit' } : {}),
    })
    assert.equal(toChatPageCommand({ type, chatId: 'chat', text: ' ' }), null)
  }
  for (const type of ['queue-remove', 'queue-steer', 'queue-clear']) {
    const command = { type, chatId: 'chat', ...(type === 'queue-clear' ? {} : { queuedMessageId: 'message' }) }
    assert.deepEqual(toChatPageCommand(command), command)
  }
})

type Entry = Parameters<BrowserShellQueuedMessagesStore['enqueue']>[0]

function storeFixture() {
  const streaming = new Set<string>()
  const watchers = new Map<string, () => void>()
  const sends: Array<{ entry: QueuedConversationMessage; settle: (error?: Error) => void }> = []
  const store = new BrowserShellQueuedMessagesStore({
    isStreaming: (scopeId, sessionId) => streaming.has(`${scopeId}/${sessionId}`),
    subscribe: (scopeId, sessionId, listener) => {
      watchers.set(`${scopeId}/${sessionId}`, listener)
      return () => { watchers.delete(`${scopeId}/${sessionId}`) }
    },
    send: (entry) => new Promise<void>((resolve, reject) => {
      sends.push({ entry, settle: error => error ? reject(error) : resolve() })
    }),
  })
  const enqueue = (scopeId: string, conversationId: string, text: string) => store.enqueue({
    scopeId, sessionId: conversationId, conversationId, text, inputText: text, html: '', quoteAttachments: [],
    prepared: { text, metadata: {}, body: {} },
    chatContext: { identity: { scopeId, sessionId: conversationId, conversationId } } as Entry['chatContext'],
  })
  return {
    store, sends, enqueue, watchers,
    sent: () => sends.map(send => send.entry.text),
    texts: (scopeId: string, conversationId: string) => store.getQueue(scopeId, conversationId).map(entry => entry.text),
    setStreaming(scopeId: string, sessionId: string, value: boolean) {
      if (value) streaming.add(`${scopeId}/${sessionId}`)
      else streaming.delete(`${scopeId}/${sessionId}`)
      watchers.get(`${scopeId}/${sessionId}`)?.()
    },
  }
}

test('each scope and conversation has its own queue, and one draining does not touch the others', async () => {
  const f = storeFixture()
  for (const [scopeId, conversationId] of [['one', 'a'], ['one', 'b'], ['two', 'a']]) f.setStreaming(scopeId, conversationId, true)
  f.enqueue('one', 'a', 'one/a')
  f.enqueue('one', 'b', 'one/b')
  f.enqueue('two', 'a', 'two/a')
  assert.deepEqual(f.sent(), [], 'nothing is sent while each conversation is streaming')
  assert.deepEqual([f.texts('one', 'a'), f.texts('one', 'b'), f.texts('two', 'a')], [['one/a'], ['one/b'], ['two/a']])

  f.setStreaming('one', 'b', false)

  assert.deepEqual(f.sent(), ['one/b'])
  assert.deepEqual([f.texts('one', 'a'), f.texts('one', 'b'), f.texts('two', 'a')], [['one/a'], [], ['two/a']])
  f.store.clearConversation('one', 'a')
  assert.deepEqual(f.texts('two', 'a'), ['two/a'], 'the same conversation id in another scope is a different queue')
  assert.equal(f.watchers.has('one/a'), false, 'an emptied queue stops watching its session')
})

test('a conversation sends one queued message at a time, in order, without a mounted page', async () => {
  const f = storeFixture()
  f.enqueue('scope', 'chat', 'first')
  f.enqueue('scope', 'chat', 'second')
  f.enqueue('scope', 'chat', 'third')
  assert.deepEqual(f.sent(), ['first'], 'an idle session drains the first message at once')
  f.store.requestDrain('scope', 'chat')
  f.setStreaming('scope', 'chat', false)
  assert.deepEqual(f.sent(), ['first'], 'no second send starts while the first is in flight')

  f.sends[0].settle()
  await setImmediate()
  assert.deepEqual(f.sent(), ['first', 'second'], 'the next message follows when the send settles')
  assert.deepEqual(f.texts('scope', 'chat'), ['third'])

  f.setStreaming('scope', 'chat', true)
  f.sends[1].settle()
  await setImmediate()
  assert.deepEqual(f.sent(), ['first', 'second'], 'a streaming turn holds the rest of the queue')
  f.setStreaming('scope', 'chat', false)
  assert.deepEqual(f.sent(), ['first', 'second', 'third'], 'the session going idle drains it')
})

test('a steer reservation holds the queue in order and can be taken while a background send is in flight', async () => {
  const f = storeFixture()
  f.enqueue('scope', 'chat', 'sending')
  const next = f.enqueue('scope', 'chat', 'steered')
  f.enqueue('scope', 'chat', 'after')
  assert.deepEqual(f.sent(), ['sending'])

  assert.equal(f.store.beginSteerReservation('scope', 'chat'), true, 'the in-flight send does not block steering')
  assert.equal(f.store.beginSteerReservation('scope', 'chat'), false, 'only one steer is reserved at a time')
  assert.equal(f.store.beginSteerReservation('scope', 'other'), true, 'another conversation reserves independently')
  f.store.remove('scope', 'chat', next.id)
  f.sends[0].settle()
  await setImmediate()
  f.store.requestDrain('scope', 'chat')
  assert.deepEqual(f.sent(), ['sending'], 'the message behind the steer waits for the steer to be answered')

  f.store.requeueFront(next)
  f.store.endSteerReservation('scope', 'chat')
  f.store.requestDrain('scope', 'chat')
  assert.deepEqual(f.sent(), ['sending', 'steered'], 'a refused steer goes back to the front and is sent first')
  assert.deepEqual(f.texts('scope', 'chat'), ['after'])
})
