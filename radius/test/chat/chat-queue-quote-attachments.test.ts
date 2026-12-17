import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import type { MentionContextDescriptor } from '@inspector/contracts'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'

import {
  createChatSurfaceQuoteAttachment,
  type ChatSurfaceQuoteAttachment,
} from '../../src/renderer/features/chat/host/chat-surface-quote-attachments.ts'
import type { QueuedComposerMessage } from '../../src/renderer/internal-pages/chat/use-chat-composer-state.ts'
import { useChatQueue, type ChatQueue } from '../../src/renderer/internal-pages/chat/use-chat-queue.ts'

type QueueArgs = Parameters<typeof useChatQueue>[0]
type QueueView = {
  queue: ChatQueue
  quoteAttachments: ChatSurfaceQuoteAttachment[]
  queuedMessages: QueuedComposerMessage[]
  setQuoteAttachments: (quotes: ChatSurfaceQuoteAttachment[]) => void
}

const mention: MentionContextDescriptor = { path: 'src/app.ts', label: 'app.ts' }

function quote(text: string): ChatSurfaceQuoteAttachment {
  const attachment = createChatSurfaceQuoteAttachment(text)
  assert.ok(attachment)
  return attachment
}

async function mountQueue(t: TestContext, options: { hostOwnsQueue: boolean; quotes: ChatSurfaceQuoteAttachment[] }) {
  const dom = new JSDOM('<div id="root"></div>', { pretendToBeVisual: true })
  dom.window.requestAnimationFrame = (callback) => { callback(0); return 0 }
  const previous = { window: Reflect.get(globalThis, 'window'), document: Reflect.get(globalThis, 'document') }
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })

  const posted: Array<Record<string, unknown>> = []
  const drafts: string[] = []
  const consumed: MentionContextDescriptor[][] = []
  const restored: MentionContextDescriptor[][] = []
  let view: QueueView | null = null
  const refs = {
    queuedMessageIdRef: { current: 0 },
    drainingQueuedMessageRef: { current: null },
    draftHtmlRef: { current: undefined },
  }

  function Harness() {
    const [quoteAttachments, setQuoteAttachments] = React.useState(options.quotes)
    const [queuedMessages, setQueuedMessages] = React.useState<QueuedComposerMessage[]>([])
    const queue = useChatQueue({
      bridge: {
        resolvedChatId: 'chat-1',
        postChatCommand: (command: Record<string, unknown>) => { posted.push(command) },
        hostOwnsQueue: options.hostOwnsQueue,
        setPendingUserMessages: () => {},
        snapshot: null,
        hostQueuedMessages: [],
        pendingUserMessages: [],
        pageDraft: { getSnapshot: () => '' },
      } as unknown as QueueArgs['bridge'],
      selection: { runtimeForModelSelection: () => ({ provider: 'claude-code', model: 'claude-code/opus' }) } as unknown as QueueArgs['selection'],
      attachmentState: {
        getMentionContexts: () => [mention],
        consumePageContext: (contexts: MentionContextDescriptor[]) => { consumed.push(contexts) },
        updateDraft: (draft: string) => { drafts.push(draft) },
        restoreQueuedPageContext: (contexts: MentionContextDescriptor[]) => { restored.push(contexts) },
      } as unknown as QueueArgs['attachmentState'],
      composerState: {
        ...refs,
        attachments: { attachments: [], clearAttachments: () => {}, restoreAttachments: async () => {} },
        quoteAttachments,
        setQuoteAttachments,
        clearQuoteAttachments: () => setQuoteAttachments([]),
        queuedMessages,
        setQueuedMessages,
      } as unknown as QueueArgs['composerState'],
      focus: { editorRef: { current: null }, omnibarFocusLeaseRef: { current: { isActive: () => true } } } as unknown as QueueArgs['focus'],
      // A turn is streaming, so a queued message waits instead of being sent at once.
      history: { isStreaming: true, canSteerActiveTurn: false },
      submission: { submitContent: async () => true },
      controls: { handleModelChange: () => {} },
    })
    view = { queue, quoteAttachments, queuedMessages, setQuoteAttachments }
    return null
  }

  const root = createRoot(dom.window.document.getElementById('root')!)
  await act(async () => { root.render(React.createElement(Harness)) })
  t.after(async () => {
    await act(async () => { root.unmount() })
    Object.assign(globalThis, previous)
  })
  const current = () => {
    assert.ok(view)
    return view as QueueView
  }
  return { posted, drafts, consumed, restored, current }
}

test('queueing a message hands its quoted selections and mention context to the host queue once and clears the composer', async (t) => {
  const selected = quote('the line the user selected')
  const page = await mountQueue(t, { hostOwnsQueue: true, quotes: [selected] })

  await act(async () => { await page.current().queue.queueContent({ text: 'explain this', html: '<p>explain this</p>' }) })

  assert.equal(page.posted.length, 1)
  const [command] = page.posted
  assert.equal(command.type, 'queue')
  assert.equal(command.inputText, 'explain this')
  assert.deepEqual(command.quoteAttachments, [selected])
  assert.deepEqual(command.mentionContexts, [mention])
  assert.deepEqual(page.consumed, [[mention]])
  assert.ok(String(command.text).includes(selected.text), 'the queued send text carries the quoted selection')
  assert.deepEqual(page.current().quoteAttachments, [])
  assert.deepEqual(page.current().queuedMessages, [])
})

test('editing a queued message puts its quoted selections and mention context back, beside quotes already in the composer', async (t) => {
  const first = quote('quoted before queueing')
  const second = quote('quoted while the message waited')
  const page = await mountQueue(t, { hostOwnsQueue: false, quotes: [first] })

  await act(async () => { await page.current().queue.queueContent({ text: 'explain this', html: '<p>explain this</p>' }) })
  assert.deepEqual(page.posted, [])
  assert.deepEqual(page.current().queuedMessages.map((message) => message.quoteAttachments), [[first]])
  assert.deepEqual(page.current().quoteAttachments, [])

  await act(async () => { page.current().setQuoteAttachments([second]) })
  await act(async () => { page.current().queue.queueFeature.onEdit?.(page.current().queuedMessages[0].id) })

  assert.deepEqual(page.current().queuedMessages, [])
  assert.deepEqual(page.current().quoteAttachments, [second, first])
  assert.deepEqual(page.consumed, [[mention]])
  assert.deepEqual(page.restored, [[mention]])
  assert.equal(page.drafts.at(-1), 'explain this')
})
