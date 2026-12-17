import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { invoke, resetElectron } from '../helpers/electron.ts'
import { CHAT_HISTORY_LOAD_CHANNEL, CHAT_HISTORY_SAVE_CHANNEL } from '../../src/shared/chat/history-contracts.ts'
import { openAgentChatDatabase } from '../../src/main/lib/chat/chat-sqlite.ts'
import { SqliteChatHistoryStore } from '../../src/main/lib/chat/chat-history-store.ts'

const { registerChatStorageHistoryHandlers } = await import('../../src/main/lib/chat/chat-history-ipc.ts')

const messages = [{ id: 'm1', role: 'user', parts: [{ type: 'text', text: 'hello' }] }]

function historyHandlers() {
  const calls: unknown[][] = []
  let finishSave: () => void = () => {}
  resetElectron()
  registerChatStorageHistoryHandlers({
    loadHistory: async request => { calls.push(['load', request]); return { messages, persistence: { updatedAt: 7 } } },
    saveHistory: request => { calls.push(['save', request]); return new Promise<void>(resolve => { finishSave = resolve }) },
    upsertConversations: async () => {},
    lookupConversation: async () => null,
  }, () => calls.push(['index-changed']))
  return { calls, finishSave: () => finishSave() }
}

async function withStore(run: (store: SqliteChatHistoryStore) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'radius-chat-history-keys-'))
  try {
    await run(new SqliteChatHistoryStore(openAgentChatDatabase({ dbPath: join(dir, 'agent-chat.sqlite') })))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('a chat history load is answered by the storage service', async () => {
  const { calls } = historyHandlers()
  const request = { scopeId: 'scope', sessionId: 'chat', persistenceRootPath: '/repo' }

  assert.deepEqual(await invoke(CHAT_HISTORY_LOAD_CHANNEL, request), { messages, persistence: { updatedAt: 7 } })
  assert.deepEqual(calls, [['load', request]])
})

test('a chat history save announces the conversation index change only after storage finishes', async () => {
  const { calls, finishSave } = historyHandlers()
  const request = { scopeId: 'scope', sessionId: 'chat', persistenceRootPath: '/repo', state: { messages } }

  const saved = invoke(CHAT_HISTORY_SAVE_CHANNEL, request)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, [['save', request]])
  finishSave()
  await saved
  assert.deepEqual(calls, [['save', request], ['index-changed']])
})

test('chat history saved under a persistence root reloads after the scope id changes', async () => {
  await withStore(async (store) => {
    await store.save({ scopeId: 'scope-before-restart', sessionId: 'chat', persistenceRootPath: '/repo', state: { messages } })

    const reloaded = await store.load({ scopeId: 'scope-after-restart', sessionId: 'chat', persistenceRootPath: ' /repo ' })
    assert.deepEqual(reloaded.messages.map(message => message.id), ['m1'])
    const otherRoot = await store.load({ scopeId: 'scope-before-restart', sessionId: 'chat', persistenceRootPath: '/other' })
    assert.deepEqual(otherRoot.messages, [])
    const otherSession = await store.load({ scopeId: 'scope-before-restart', sessionId: 'other-chat', persistenceRootPath: '/repo' })
    assert.deepEqual(otherSession.messages, [])
  })
})

test('chat history without a persistence root is keyed by its scope id', async () => {
  await withStore(async (store) => {
    await store.save({ scopeId: 'scope', sessionId: 'chat', state: { messages } })

    assert.deepEqual((await store.load({ scopeId: 'scope', sessionId: 'chat', persistenceRootPath: '  ' })).messages.map(message => message.id), ['m1'])
    assert.deepEqual((await store.load({ scopeId: 'other-scope', sessionId: 'chat' })).messages, [])
  })
})
