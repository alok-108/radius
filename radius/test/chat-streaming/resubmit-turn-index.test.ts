import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import type { ChatMessage, ChatMessageMetadata, ChatRequest, UIMessageChunk } from '@inspector/contracts'
import type { CanonicalRadiusAgentEvent } from '@inspector/chat-core'
import { StreamingSessionServiceImpl } from '../../../packages/chat-core/src/StreamingSessionService.ts'
import {
  countNonSteerUserMessages,
  proposedActiveTurnIndex,
  resolveAssignedActiveTurnIndex,
  resolveReplaceActiveTurnIndex,
  stampedActiveTurnIndex,
} from '../../src/main/lib/chat/chat-turn-index-assignment.ts'
import { openChatTurnJournal } from '../../src/main/lib/chat/chat-turn-journal.ts'
import { CodexCommandOutputStore } from '../../src/main/lib/codex/command-output-store.ts'
import { getActiveTurnIndexFromMessages } from '../../src/renderer/features/chat/transport/chat-turn-index.ts'
import type { BrowserShellChatTurnStartRequest } from '../../src/shared/chat/contracts.ts'

function user(index: number, metadata: ChatMessageMetadata = {}): ChatMessage {
  return {
    id: `user-${index}`, role: 'user', parts: [{ type: 'text', text: `Question ${index}` }],
    metadata: { activeTurnIndex: index, turnId: `turn-${index}`, ...metadata },
  }
}

function reply(index: number): ChatMessage {
  return { id: `reply-${index}`, role: 'assistant', parts: [{ type: 'text', text: `REPLY-${index}` }] }
}

async function captureRequest(input: {
  snapshot: ChatMessage[]
  messageIndex?: number
  metadata?: ChatMessageMetadata
  restoreFromRollback?: boolean
}): Promise<ChatRequest<ChatMessage>> {
  const requests: ChatRequest<ChatMessage>[] = []
  const service = new StreamingSessionServiceImpl<ChatMessage, ChatMessageMetadata>({
    transport: {
      async send() { throw new Error('unused') },
      async sendEvents(request) {
        requests.push(request)
        return (async function* () { yield { type: 'finish' } satisfies UIMessageChunk<ChatMessage> })()
      },
    },
    hostCapabilities: {},
    messageBuilder: {
      createUserMessage(message) {
        return { id: 'user-new', role: 'user', parts: [{ type: 'text', text: message.text }], metadata: message.metadata }
      },
      createAssistantMessage() { return { id: 'reply-new', role: 'assistant', parts: [] } },
    },
  })
  const baseMessages = input.messageIndex === undefined ? undefined : input.snapshot.slice(0, input.messageIndex)
  service.getOrCreateSession('scope', 'audit')
  service.setMessages('scope', 'audit', input.restoreFromRollback ? baseMessages ?? [] : input.snapshot)
  await service.sendMessageWithPreflight('scope', 'audit', { text: 'New question', metadata: input.metadata }, {
    ...(baseMessages ? { baseMessages, kind: 'resubmit' as const } : {}),
    ...(input.restoreFromRollback ? { rollbackMessagesOnError: input.snapshot } : {}),
  })
  assert.equal(requests.length, 1)
  return requests[0]
}

test('editing an earlier user turn preserves the preceding background reply and archived output', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'radius-resubmit-turn-index-'))
  try {
    const journal = openChatTurnJournal({ dbPath: path.join(dir, 'agent-chat.sqlite') })
    for (let index = 0; index <= 3; index += 1) {
      const turnId = `turn-${index}`
      journal.createTurn({
        id: turnId, conversationId: 'audit', requestId: index === 1 ? 'agent-init-background' : `request-${index}`,
        status: 'running', model: 'model', activeTurnIndex: index, createdAt: index,
      })
      journal.appendEvents([{
        protocol: 'radius.agent.event', version: 1, eventId: `${turnId}:1`, conversationId: 'audit', turnId,
        seq: 1, createdAt: index, kind: 'message.completed', source: 'pi', runId: `run-${index}`,
        payload: { text: `REPLY-${index}` },
      }])
      journal.completeTurn(turnId, 'completed', undefined, index + 1)
    }
    const outputStore = new CodexCommandOutputStore(path.join(dir, 'codex-command-output'))
    const commandEvent: CanonicalRadiusAgentEvent = {
      protocol: 'radius.agent.event', version: 1, eventId: 'tool-archive', conversationId: 'audit', turnId: 'turn-1',
      seq: 2, createdAt: 2, kind: 'tool.completed', source: 'codex-bridge', runId: 'background',
      payload: { toolName: 'CodexCommandExec', result: { success: { stdout: 'background output\n'.repeat(5000) } } },
      raw: { params: { threadId: 'thread-background', item: { id: 'command-background' } } },
    }
    outputStore.preserve(commandEvent)
    const archive = outputStore.find('audit', 'thread-background', 'command-background')
    assert.ok(archive && existsSync(archive.path), 'background output exists before editing')

    const snapshot = [user(0), reply(0), reply(1), user(2), reply(2), user(3), reply(3)]
    const request = await captureRequest({ snapshot, messageIndex: 3, metadata: { htmlContent: '<p>Edited question</p>' } })
    assert.equal(request.replacesMessageId, 'user-2')
    const startRequest = { request } as BrowserShellChatTurnStartRequest
    const proposed = proposedActiveTurnIndex(startRequest)
    assert.notEqual(proposed, undefined)
    const selected = resolveReplaceActiveTurnIndex({
      stamped: stampedActiveTurnIndex(startRequest), requested: proposed ?? 0,
      latestUserTurnIndex: journal.maxUserActiveTurnIndex('audit'),
      userMessageCount: countNonSteerUserMessages(startRequest), userTurnCount: journal.countUserTurnIndexes('audit'),
    })
    const assigned = resolveAssignedActiveTurnIndex({ requested: selected, maxExisting: journal.maxActiveTurnIndex('audit') ?? -1, replaceActive: true })
    journal.createTurn({
      id: 'turn-edited', conversationId: 'audit', requestId: 'request-edited', status: 'running', model: 'model',
      activeTurnIndex: assigned, replaceFromTurnIndex: assigned, createdAt: 10,
    })

    const turns = journal.getConversationTurns('audit')
    assert.deepEqual(turns.map(turn => turn.id), ['turn-0', 'turn-1', 'turn-edited'])
    assert.ok(JSON.stringify(turns).includes('REPLY-1'), 'earlier background reply survives')
    assert.ok(existsSync(archive.path), 'earlier background command output survives')
    assert.equal(request.activeTurnIndex, 2)
    assert.equal(getActiveTurnIndexFromMessages(request.historyMessages), 2)
    assert.deepEqual(request.historyMessages?.at(-1)?.metadata, { htmlContent: '<p>Edited question</p>', activeTurnIndex: 2 })
    assert.equal(snapshot[3].metadata?.turnId, 'turn-2', 'original message is unchanged')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('resubmit takes the original stamp from rollback history and retains edited metadata', async () => {
  const snapshot = [user(0), reply(0), user(7)]
  const request = await captureRequest({
    snapshot, messageIndex: 2, restoreFromRollback: true,
    metadata: { activeTurnIndex: 99, htmlContent: '<p>Changed</p>' },
  })
  assert.equal(request.replacesMessageId, 'user-7')
  assert.equal(request.activeTurnIndex, 7)
  assert.deepEqual(request.messages.at(-1)?.metadata, { activeTurnIndex: 7, htmlContent: '<p>Changed</p>' })
  assert.equal(request.messages.at(-1)?.id, 'user-new')
})

test('an edit of turn zero retains its stamp', async () => {
  const request = await captureRequest({ snapshot: [user(0), reply(0), user(2)], messageIndex: 0 })
  assert.equal(request.activeTurnIndex, 0)
  assert.equal(request.messages.at(-1)?.metadata?.activeTurnIndex, 0)
})

test('new sends do not inherit the preceding user turn stamp', async () => {
  const request = await captureRequest({ snapshot: [user(7), reply(7)], metadata: { htmlContent: '<p>New</p>' } })
  assert.equal(request.activeTurnIndex, 8)
  assert.equal(request.replacesMessageId, undefined)
  assert.deepEqual(request.messages.at(-1)?.metadata, { htmlContent: '<p>New</p>' })
})

test('legacy or invalid edit stamps keep the existing ordinal fallback', async () => {
  for (const activeTurnIndex of [undefined, NaN, Infinity, '2']) {
    const request = await captureRequest({ snapshot: [user(0), reply(0), user(2, { activeTurnIndex })], messageIndex: 2 })
    assert.equal(request.activeTurnIndex, 1)
    assert.equal(request.messages.at(-1)?.metadata, undefined)
  }
})
