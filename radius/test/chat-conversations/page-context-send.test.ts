import { pendingMessageToEntry } from '../../src/renderer/internal-pages/chat/pending-user-message-reconciliation.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { pageReferencesFromTabAttachments } from '../../src/renderer/features/chat/input/browser-shell-page-references.ts'
import { buildUserMessageEntries } from '../../src/renderer/features/chat/components/chat-surface.helpers.ts'
import { createChatPageContextBootstrap } from '../../src/renderer/internal-pages/chat/page-context-bootstrap.ts'
import { pageContextForChat, withChatPageContextSeed } from '../../src/shared/chat/chat-page-context.ts'
import type { ChatMessage } from '@inspector/contracts'
import { installBridge, settle, turnStarts } from './chat-command-bridge-harness.ts'

const page = { kind: 'browser-tab' as const, path: 'browser-tab', id: 'tab:7', tabId: 'tab:7',
  label: 'Source page', url: 'https://example.test/article', favicon: 'https://example.test/icon.png' }
const tabAttachments = [{ kind: 'browser-tab' as const, tabId: page.tabId, tabIds: [page.tabId],
  title: page.label, url: page.url, favicon: page.favicon }]
const references = pageReferencesFromTabAttachments(tabAttachments)

test('page context survives the optimistic-to-confirmed message handoff as one reference card', () => {
  const message = { clientMessageId: 'sent-1', displayText: 'How did I do?', htmlContent: '<p>How did I do?</p>',
    createdAt: 100, imageAttachments: [], pageReferences: references }
  const entry = pendingMessageToEntry(message, 0, 0, 0)
  assert.deepEqual(entry.pageReferences, references)
  const confirmed: ChatMessage = { id: 'host-1', role: 'user', parts: [{ type: 'text', text: message.displayText }],
    metadata: { clientMessageId: message.clientMessageId, pageReferences: references, htmlContent: message.htmlContent } }
  assert.deepEqual(buildUserMessageEntries([confirmed])[0].pageReferences, entry.pageReferences)
})

const turnStartFor = (clientMessageId: string) => {
  const start = turnStarts.find(turn => turn.request.messages.at(-1)?.metadata?.clientMessageId === clientMessageId)
  assert.ok(start, `main was asked to start a turn for ${clientMessageId}`)
  return { message: start.request.messages.at(-1)!, request: start.request }
}

test('an ordinary page send stores its references in the transcript message and hands the page to the agent separately', async (t) => {
  const bridge = installBridge({ url: 'radius://chat/?id=page-send', conversations: [{ id: 'page-send', label: 'Chat' }] })
  t.after(bridge.dispose)
  const quoteAttachments = [{ id: 'quote', text: 'Selection' }]

  bridge.command({ type: 'send', chatId: 'page-send', clientMessageId: 'send', text: 'Question', htmlContent: '<p>Question</p>',
    tabAttachments, mentionContexts: [page], quoteAttachments })
  await settle()

  const { message, request } = turnStartFor('send')
  assert.deepEqual(message.metadata?.pageReferences, references)
  assert.deepEqual(message.metadata?.quoteAttachments, quoteAttachments)
  assert.equal(message.metadata?.htmlContent, '<p>Question</p>')
  assert.deepEqual(request.tabAttachments, tabAttachments)
  assert.deepEqual(request.mentionContexts, [page], 'the model context snapshot reaches the agent whole')
  assert.ok(!('tabAttachments' in (message.metadata ?? {})) && !('mentionContexts' in (message.metadata ?? {})),
    'agent attachments stay out of the transcript message')
})

test('a queued page message is sent with the same durable references as a direct send', async (t) => {
  const bridge = installBridge({ url: 'radius://chat/?id=page-queue', conversations: [{ id: 'page-queue', label: 'Chat' }] })
  t.after(bridge.dispose)

  bridge.command({ type: 'queue', chatId: 'page-queue', clientMessageId: 'queued', text: 'Question', tabAttachments, mentionContexts: [page] })
  await settle()

  const { message, request } = turnStartFor('queued')
  assert.deepEqual(message.metadata?.pageReferences, references)
  assert.deepEqual(request.tabAttachments, tabAttachments)
  assert.deepEqual(request.mentionContexts, [page])
  assert.deepEqual(bridge.snapshots().at(-1)?.composer?.queuedMessages, [], 'the idle conversation drained its queue')
})

test('consuming a sent seed survives reload and queue-edit restores only that document context', () => {
  let url = withChatPageContextSeed('radius://chat/?id=chat', { chatId: 'chat', page })
  let stored = {}
  const history = { get state() { return stored }, replaceState(next: object, _unused: string, clean?: string | URL | null) {
    stored = next; if (clean) url = String(clean)
  } }
  const bootstrap = createChatPageContextBootstrap(url, history)
  bootstrap.dismiss(page.id)
  let reloaded = createChatPageContextBootstrap(url, history)
  assert.equal(pageContextForChat(reloaded.read().seed, 'chat', reloaded.read().dismissedPageContextId), null)
  reloaded.restore('tab:99')
  assert.equal(reloaded.read().dismissedPageContextId, page.id)
  reloaded.restore(page.id)
  reloaded = createChatPageContextBootstrap(url, history)
  assert.deepEqual(pageContextForChat(reloaded.read().seed, 'chat', reloaded.read().dismissedPageContextId), page)
  assert.equal(pageContextForChat(reloaded.read().seed, 'other-chat', null), null)
  assert.equal(createChatPageContextBootstrap('radius://chat/?id=chat').read().seed, undefined)
})
