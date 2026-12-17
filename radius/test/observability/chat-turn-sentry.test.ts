import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import type { CanonicalRadiusAgentEvent } from '../../../packages/chat-core/src/index.ts'
import '../helpers/electron.ts'

const { ChatTurnSentryRecorder } = await import('../../src/main/lib/observability/chat-turn-sentry.ts')

type Span = { description: string; status: string; parent_span_id: string }
type Transaction = { transaction: string; spans: Span[]; contexts: { trace: { trace_id: string; span_id: string; parent_span_id: string } } }
type Envelope = [unknown, Array<[{ type: string }, Transaction]>]

test('canonical turns emit connected spans and token/tool metrics without recording content', async () => {
  const require = createRequire(import.meta.url)
  const sdkRequire = createRequire(require.resolve('@sentry/electron/main'))
  const Sentry: typeof import('@sentry/electron/main') = sdkRequire('@sentry/node')
  const envelopes: Envelope[] = []
  Sentry.init({ dsn: 'https://public@sentry.invalid/1', defaultIntegrations: false, tracesSampleRate: 1, enableLogs: true,
    transport: () => ({ send: async envelope => { envelopes.push(envelope as unknown as Envelope); return { statusCode: 200 } }, flush: async () => true }),
  })
  const recorder = new ChatTurnSentryRecorder(callback => callback(Sentry))
  const startedAt = Date.now() - 2000
  recorder.start({ turnId: 'a', conversationId: 'conversation-a', requestId: 'request-a', provider: 'codex', model: 'model-a', startedAt, trace: { sentryTrace: `${'a'.repeat(32)}-${'b'.repeat(16)}-1` } })
  recorder.start({ turnId: 'b', conversationId: 'conversation-b', requestId: 'request-b', provider: 'claude-code', model: 'model-b', startedAt })
  const event = (seq: number, kind: string, payload: Record<string, unknown>, status?: string) => ({ seq, kind, payload, status, eventId: `a:${seq}`, createdAt: startedAt + seq * 100 })
  const events = [
    event(1, 'tool.started', { toolId: 'one', toolName: 'browser_run', args: { prompt: 'PRIVATE' } }),
    event(2, 'tool.started', { toolId: 'two', toolName: 'exec' }),
    event(3, 'context.updated', { inputTokens: 11, outputTokens: 7, cachedTokens: 3 }),
    event(4, 'message.delta', { text: 'PRIVATE' }),
    event(5, 'tool.completed', { toolId: 'one', toolName: 'browser_run', result: { isError: true, content: 'PRIVATE' } }, 'completed'),
  ]
  recorder.record('a', events as CanonicalRadiusAgentEvent[])
  recorder.record('a', events as CanonicalRadiusAgentEvent[]) // Journal delivery replay must not duplicate metrics/spans.
  recorder.finish('a', 'failed')
  recorder.finish('a', 'completed')
  recorder.finish('b', 'cancelled')
  await Sentry.flush(5000)
  await Sentry.close(5000)
  const items = envelopes.flatMap(envelope => envelope[1])
  const transactions = items.filter(item => item[0].type === 'transaction').map(item => item[1])
  assert.equal(transactions.length, 2)
  const a = transactions.find(tx => tx.transaction === 'chat codex')
  assert.ok(a)
  assert.equal(a.contexts.trace.trace_id, 'a'.repeat(32))
  assert.equal(a.contexts.trace.parent_span_id, 'b'.repeat(16))
  assert.equal(a.spans.length, 2)
  assert.ok(a.spans.every(span => span.parent_span_id === a.contexts.trace.span_id))
  assert.equal(a.spans.find(span => span.description === 'browser_run')?.status, 'internal_error')
  assert.equal(a.spans.find(span => span.description === 'exec')?.status, 'cancelled')
  const serialized = JSON.stringify(envelopes)
  assert.doesNotMatch(serialized, /PRIVATE/)
  assert.match(serialized, /chat.usage_snapshot.input_tokens/)
  assert.match(serialized, /chat.tool_call_completed/)
  assert.match(serialized, /chat.turn.first_output/)
})
