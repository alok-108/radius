import assert from 'node:assert/strict'
import test from 'node:test'

import '../helpers/electron.ts'
import type { NativeSettingsPreferences } from '../../src/main/features/settings/settings-preferences-store.ts'
import type { BrowserShellChatStartRequest } from '../../src/shared/chat/contracts.ts'

const { runPiChat } = await import('../../src/main/lib/pi/pi-runner.ts')
type PiRunnerDeps = NonNullable<Parameters<typeof runPiChat>[1]>
type PiTurnHandlers = Parameters<PiRunnerDeps['startPiTurn']>[1]
type PiEvent = Parameters<PiTurnHandlers['onEvent']>[0]

const event = (type: string): PiEvent => ({ type, runId: 'run', timestampMs: 0, text: type, raw: {}, __adapter: 'pi' }) as unknown as PiEvent

// One Pi turn whose host streams reasoning, then an answer.
async function eventTypesReachingTheChat(hideReasoningEvents: boolean): Promise<string[]> {
  const types: string[] = []
  const request = {
    conversationId: 'chat',
    context: { identity: { scopeId: 'scope', sessionId: 'session', conversationId: 'chat' }, runtime: { provider: 'pi', model: 'openai-codex/gpt-5.5' } },
    request: { id: 'session', messages: [{ id: 'question', role: 'user', parts: [{ type: 'text', text: 'hello' }] }] },
  } as unknown as BrowserShellChatStartRequest
  let ended: unknown
  await runPiChat({
    requestId: `request-${hideReasoningEvents}`, chatId: 'chat', cwd: process.cwd(), request,
    sink: { emitEvent: (emitted) => { types.push(emitted.type) }, end: (payload) => { ended = payload }, authFallback: () => {} },
  }, {
    hasPiProviderAuth: async () => true,
    buildBrowserHarnessPromptHint: async () => '',
    getNativeSettingsPreferences: () => ({ hideReasoningEvents, addCoAuthorTrailer: false }) as NativeSettingsPreferences,
    startPiTurn: async (turn, handlers) => {
      handlers.onEvent(event('thinking'), turn.modelId)
      handlers.onEvent(event('text'), turn.modelId)
      return { ok: true }
    },
  })
  assert.deepEqual(ended, { ok: true })
  return types
}

test('a Pi turn drops reasoning events when the setting hides them, and only then', async () => {
  assert.deepEqual(await eventTypesReachingTheChat(true), ['text'])
  assert.deepEqual(await eventTypesReachingTheChat(false), ['thinking', 'text'])
})
