import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import type { BrowserShellChatConversationIndexEntry } from '../../src/shared/chat/history-contracts.ts'
import { conversationLookups, historyLoads, holdMainReads, installBridge, settle } from './chat-command-bridge-harness.ts'

// A chat tab reopened on a saved conversation the host does not know yet: the
// bridge asks main's durable index for it before it publishes anything.

let nextChat = 0

function savedChatTab(t: TestContext, options: { known?: boolean } = {}) {
  const chatId = `saved-chat-${nextChat += 1}`
  holdMainReads({ conversationLookups: true })
  const bridge = installBridge({
    url: `radius://chat/?id=${chatId}`,
    conversations: options.known ? [{ id: chatId, label: 'Saved chat' }] : [],
  })
  let disposed = false
  const dispose = () => {
    if (!disposed) bridge.dispose()
    disposed = true
  }
  t.after(() => {
    holdMainReads({ conversationLookups: false })
    dispose()
  })
  const lookups = () => conversationLookups.filter(lookup => lookup.conversationId === chatId)
  const found: BrowserShellChatConversationIndexEntry = {
    conversationId: chatId, sessionId: chatId, scopeId: 'no-project:profile:saved', persistenceRootPath: '/saved-chats',
    label: 'Saved chat', createdAt: 1, updatedAt: 1, lastUsedAt: 1, workspaceKind: 'scratch', profileId: 'profile',
  }
  return {
    bridge, chatId, dispose, lookups,
    ready: () => bridge.command({ type: 'ready', chatId: null }),
    /** Whether each published snapshot said the chat exists. */
    published: () => bridge.snapshots().map(snapshot => snapshot.route.exists),
    /** Transcript reads: the bridge reads the saved transcript when it binds the conversation. */
    bindings: () => historyLoads.filter(load => load.sessionId === chatId).length,
    finish: async (isFound: boolean) => {
      lookups().at(-1)!.resolve(isFound ? found : null)
      await settle()
    },
    fail: async () => {
      lookups().at(-1)!.reject(new Error('temporary IPC failure'))
      await settle()
    },
  }
}

test('ready retries share a durable lookup and publish the recovered conversation without a missing-chat flash', async (t) => {
  const f = savedChatTab(t)
  f.ready()
  f.ready()
  assert.equal(f.lookups().length, 1)
  assert.deepEqual(f.published(), [], 'do not publish exists:false while durable identity is pending')
  await f.finish(true)
  assert.deepEqual(f.published(), [true])
  assert.equal(f.bridge.snapshots()[0].route.label, 'Saved chat')
  assert.equal(f.bindings(), 1)
})

test('a definitive durable miss publishes missing once and an IPC failure remains retryable', async (t) => {
  const f = savedChatTab(t)
  f.ready()
  await f.fail()
  assert.deepEqual(f.published(), [])
  f.ready()
  assert.equal(f.lookups().length, 2)
  await f.finish(false)
  assert.deepEqual(f.published(), [false])
  f.ready()
  await settle()
  assert.equal(f.lookups().length, 2, 'a confirmed miss is cached for this document')
})

const changes = {
  route: 'the tab navigated away', chat: 'the tab opened another chat', reload: 'the page reloaded',
  profile: 'the profile changed', dispose: 'the bridge was removed',
}
for (const [change, description] of Object.entries(changes)) {
  test(`a late durable lookup cannot publish or bind after ${description}`, async (t) => {
    const f = savedChatTab(t)
    if (change === 'reload') f.bridge.documentReady()
    f.ready()
    assert.equal(f.lookups().length, 1)
    if (change === 'route') f.bridge.setTab({ url: 'https://example.com' })
    if (change === 'chat') f.bridge.setTab({ url: 'radius://chat/?id=another-chat' })
    if (change === 'reload') f.bridge.documentChanged()
    if (change === 'profile') f.bridge.replaceDeps({ currentProfileId: 'other-profile' })
    if (change === 'dispose') f.dispose()
    await f.finish(true)
    assert.deepEqual(f.published(), [])
    assert.equal(f.bindings(), 0)
  })
}

test('a saved chat with missing runtime tries recovery and still opens when the lookup fails', async (t) => {
  const f = savedChatTab(t, { known: true })
  f.ready()
  assert.equal(f.lookups().length, 1)
  assert.deepEqual(f.published(), [])
  await f.fail()
  assert.deepEqual(f.published(), [true])
  assert.equal(f.bindings(), 1)
})
