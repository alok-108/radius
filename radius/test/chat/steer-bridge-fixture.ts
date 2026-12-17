// A chat tab with one sent message and one queued message carrying a file and
// an image, on the real command bridge, queue, pending-steer store and steer
// target. Main (window.browserShell) is the only stand-in.

import type { ChatMessage } from '@inspector/contracts'
import type { ChatPageCommandResult } from '../../src/shared/internal-pages/contracts/chat.ts'
import {
  acceptTurnsFor, answerTurnStart, BrowserShellStreamingSessionService, browserShellPendingSteersStore,
  browserShellQueuedMessagesStore, browserShellRadiusTurnStore, endTurn, getBrowserShellChatContext, holdTurnStartsFor,
  installBridge, settle, steers, turnStarts,
} from '../chat-conversations/chat-command-bridge-harness.ts'

let nextChat = 0

/** `starting` leaves the first message's turn start unanswered: the session is busy but has no turn yet. */
export async function fixture(options: { starting?: boolean } = {}) {
  const chatId = `steer-chat-${nextChat += 1}`
  if (options.starting) holdTurnStartsFor(chatId)
  else acceptTurnsFor(chatId)
  const bridge = installBridge({ url: `radius://chat/?id=${chatId}`, conversations: [{ id: chatId, label: 'Test' }] })
  const { scopeId } = bridge
  bridge.command({ type: 'ready', chatId })
  await settle()
  bridge.command({ type: 'send', chatId, clientMessageId: 'initial', text: 'Initial message' })
  await settle()
  const firstSteer = steers.length

  const file = { id: 'movie', originalName: 'screen.mov', absolutePath: '/tmp/screen.mov', mimeType: 'video/quicktime' }
  const image = { id: 'image', originalName: 'screen.png', mimeType: 'image/png', dataUrl: 'data:image/png;base64,aW1hZ2U=' }
  const queued = browserShellQueuedMessagesStore.enqueue({
    scopeId, sessionId: chatId, conversationId: chatId,
    text: 'Inspect the files', inputText: 'Inspect the files', html: '<p>Inspect the files</p>', quoteAttachments: [],
    prepared: { text: 'Inspect the files', body: { attachments: [file, image] }, metadata: {} },
    chatContext: getBrowserShellChatContext(scopeId, chatId)!,
  })
  await settle()
  const turn = () => browserShellRadiusTurnStore.getSnapshot(scopeId, chatId)
  const steerMessages = (messages: readonly ChatMessage[]) => messages.filter(message => message.metadata?.delivery === 'steer')

  return {
    bridge, chatId, scopeId, queued, file, image, turn,
    dispose: bridge.dispose,
    /** Steers main was asked to deliver for this chat. */
    requests: () => steers.slice(firstSteer).map(steer => steer.request),
    reply: (response: { ok: boolean; error?: string }) => steers.at(-1)!.reply(response),
    /** Steer messages the transcript holds because main accepted them. */
    steered: () => steerMessages(BrowserShellStreamingSessionService.getMessages(scopeId, chatId)),
    pendingSteers: () => browserShellPendingSteersStore.getSnapshot(scopeId, chatId),
    queue: () => browserShellQueuedMessagesStore.getQueue(scopeId, chatId),
    results: () => bridge.posted.filter(entry => entry.channel === 'chat:command-result').map(entry => entry.payload as ChatPageCommandResult),
    /** Messages sent as their own turn after the first one, by client message id. */
    laterTurns: () => turnStarts.filter(start => start.conversationId === chatId).slice(1)
      .map(start => start.request.messages.at(-1)!),
    reserveSteer: () => browserShellQueuedMessagesStore.beginSteerReservation(scopeId, chatId),
    click: () => bridge.command({ type: 'queue-steer', chatId, queuedMessageId: queued.id }),
    command: (command: Record<string, unknown>) => bridge.command({ chatId, ...command }),
    /** Main starts the turn it was holding. */
    start: () => answerTurnStart(chatId, true),
    /** Main refuses the held turn start, or ends the running turn. */
    stop: () => {
      const { activeTurnId } = turn()
      if (activeTurnId) endTurn(activeTurnId)
      else answerTurnStart(chatId, false)
    },
    /** Another turn takes the conversation over, as an edit-and-resubmit does. */
    replace: () => browserShellRadiusTurnStore.beginTurn({
      scopeId, sessionId: chatId, conversationId: chatId, turnId: 'replacement', requestId: 'other', activeTurnIndex: 1, projectPath: null,
    }),
  }
}
