import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import test, { type TestContext } from 'node:test'

import { setBrowserShellChatContext } from '../../src/renderer/features/chat/host/browser-shell-chat-context-registry.ts'
import { browserShellRadiusTurnStore } from '../../src/renderer/features/chat/host/browser-shell-radius-turn-store.ts'
import { browserShellChatTransport } from '../../src/renderer/features/chat/transport/browser-shell-chat-transport.ts'

type Event = { eventId: string; seq: number; kind: string; payload: Record<string, unknown> }
type End = { reportedRunId?: string; ok: boolean; reason?: string; message?: string }
type SendEvents = (request: unknown, options: { signal: AbortSignal; onTurnAssigned?: (id: string, turn: string, index: number) => void }) => Promise<AsyncIterable<unknown>>

let fixtures = 0

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

// Runs the production transport against its real context registry, turn store
// and schedulers. Only the preload API (window.browserShell) is a fake, and
// time is driven by hand.
async function fixture(t: TestContext, options: { onTurnAssigned?: (id: string, turn: string, index: number) => void; assigned?: number; failReduce?: boolean; failCancel?: boolean; failEnd?: boolean; duringContinue?: 'complete' | 'fail' } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  // Past the 16 ms event coalescing delay, short of the recovery poll.
  const settle = async () => { t.mock.timers.tick(100); await setImmediate() }
  let onEvents!: (payload: { events: Event[] }) => void
  let onEnd!: (end: End) => void
  let replayCount = 0
  let cancels = 0
  let detached = 0
  const ends: End[] = []
  const accepted: Event[] = []
  const warnings: string[] = []
  const replay = deferred<{ ok: boolean; events: Event[]; end?: End }>()
  const scopeId = `scope-${++fixtures}`
  const sessionId = 'session'
  const context = {
    identity: { scopeId, sessionId, conversationId: `chat-${fixtures}` },
    runtime: { provider: 'codex-bridge', model: 'test' }, openBrowserTabs: [],
  }
  setBrowserShellChatContext(scopeId, sessionId, context as unknown as Parameters<typeof setBrowserShellChatContext>[2])
  t.mock.method(console, 'warn', (_prefix: string, name: string) => { warnings.push(name) })
  if (options.failReduce) t.mock.method(browserShellRadiusTurnStore, 'applyEvents', () => { throw new Error('Reducer failed') })
  const state = () => browserShellRadiusTurnStore.getSnapshot(scopeId, sessionId)
  t.after(browserShellRadiusTurnStore.subscribeTurnCompleted((completion) => {
    if (completion.scopeId === scopeId) accepted.push(...completion.events)
  }))
  // Every end the transport reports, including one the store would ignore.
  const endTurn = browserShellRadiusTurnStore.endTurn.bind(browserShellRadiusTurnStore)
  t.mock.method(browserShellRadiusTurnStore, 'endTurn', (input: Parameters<typeof endTurn>[0]) => { ends.push(input.end); endTurn(input) })
  // A subscribed surface keeps the ended snapshot readable.
  t.after(browserShellRadiusTurnStore.subscribe(scopeId, sessionId, () => {
    if (options.failEnd && state().end) throw new Error('Turn listener failed')
  }))
  Reflect.set(globalThis, 'window', { browserShell: {
    chatTurnStart: async () => ({ ok: true, turnId: 'turn', requestId: 'request', activeTurnIndex: options.assigned, events: [] }),
    chatTurnContinue: async () => {
      if (options.duringContinue === 'complete') onEnd({ ok: true })
      if (options.duringContinue === 'fail') {
        onEvents({ events: [{ eventId: 'event-2', seq: 2, kind: 'turn.started', payload: {} }] })
        await settle()
        replay.reject(new Error('Replay failed before continue ACK'))
        await setImmediate()
      }
      return { ok: true }
    },
    chatTurnSubscribe: async () => ({ ok: false }),
    onChatTurnEvents: (_id: string, callback: typeof onEvents) => { onEvents = callback; return () => { detached++ } },
    onChatTurnEnd: (_id: string, callback: typeof onEnd) => { onEnd = callback; return () => {} },
    chatTurnResume: () => { replayCount++; return replay.promise },
    chatTurnCancel: () => { cancels++; if (options.failCancel) throw new Error('IPC closed') },
  } })
  const controller = new AbortController()
  const user = Object.freeze({ id: 'question', role: 'user', metadata: { clientMessageId: 'client' } })
  const sendEvents = browserShellChatTransport.sendEvents as SendEvents
  const iterable = await sendEvents({ id: sessionId, scopeId, messages: [user] }, { signal: controller.signal, onTurnAssigned: options.onTurnAssigned })
  const chunks: unknown[] = []
  let settled = false
  let failure: Error | null = null
  const consumed = (async () => {
    try { for await (const chunk of iterable) chunks.push(chunk) }
    catch (error) { failure = error as Error }
    finally { settled = true }
  })()
  return {
    emit: (seq: number) => onEvents({ events: [{ eventId: `event-${seq}`, seq, kind: 'turn.started', payload: {} }] }),
    end: (payload: End = { ok: true }) => onEnd(payload),
    poll: () => t.mock.timers.runAll(),
    settle, controller, replay, consumed, chunks, ends, accepted, warnings,
    snapshot: () => ({ state: state().isStreaming ? 'streaming' : state().end ? 'ended' : 'idle', settled, failure, replayCount, cancels, detached }),
  }
}

test('a rejected gap replay terminates the consumer without waiting for a backend end', async (t) => {
  const f = await fixture(t)
  f.emit(2)
  await f.settle()
  assert.equal(f.snapshot().replayCount, 1)
  f.replay.reject(new Error('Journal unavailable'))
  await f.settle()
  assert.equal(f.snapshot().settled, true)
  assert.equal(f.snapshot().failure?.message, 'Journal unavailable')
  assert.equal(f.snapshot().state, 'ended')
  assert.equal(f.snapshot().cancels, 1)
  assert.equal(f.snapshot().detached, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(f.ends)), [{ ok: false, reason: 'error', message: 'Journal unavailable' }])
  f.emit(3); f.end()
  await f.settle()
  assert.equal(f.ends.length, 1, 'Late delivery cannot revive or successfully finish the failed run')
  assert.equal(f.accepted.length, 0)
})

test('backend completion racing a rejected final batch still ends as a failure', async (t) => {
  const f = await fixture(t)
  f.emit(2)
  await f.settle()
  f.end()
  assert.equal(f.snapshot().detached, 1)
  f.replay.reject(new Error('Final replay failed'))
  await f.settle()
  assert.equal(f.snapshot().settled, true)
  assert.equal(f.snapshot().failure?.message, 'Final replay failed')
  assert.equal(f.ends.length, 1)
  assert.equal(f.ends[0].ok, false)
  assert.equal(f.chunks.length, 0, 'No successful finish chunk after failure')
})

test('reducer exceptions and a failed cancellation IPC still settle the stream', async (t) => {
  const f = await fixture(t, { failReduce: true, failCancel: true })
  f.emit(1)
  await f.settle()
  assert.equal(f.snapshot().settled, true)
  assert.equal(f.snapshot().failure?.message, 'Reducer failed')
  assert.equal(f.snapshot().state, 'ended')
  assert(f.warnings.includes('chat-transport:cancel-failed'))
})

test('normal completion flushes the final event and succeeds', async (t) => {
  const f = await fixture(t)
  f.emit(1)
  f.end()
  await f.settle()
  assert.equal(f.snapshot().settled, true)
  assert.equal(f.snapshot().failure, null)
  assert.equal(f.accepted.length, 1)
  assert.equal(f.snapshot().cancels, 0)
  assert.equal(f.ends[0].ok, true)
  assert.deepEqual(JSON.parse(JSON.stringify(f.chunks)), [{ type: 'finish' }])
})

test('a replay rejection after explicit stop cannot settle a replacement turn', async (t) => {
  const f = await fixture(t)
  f.emit(2)
  await f.settle()
  f.controller.abort()
  f.replay.reject(new Error('Late old-run failure'))
  await f.settle()
  assert.equal(f.snapshot().settled, true)
  assert.equal(f.snapshot().failure?.name, 'AbortError')
  assert.equal(f.ends.length, 1)
  assert.equal(f.ends[0].reason, 'aborted')
  assert.equal(f.snapshot().cancels, 1)
})

test('a periodic recovery-poll failure stays retryable while live delivery succeeds', async (t) => {
  const f = await fixture(t)
  f.poll()
  assert.equal(f.snapshot().replayCount, 1)
  f.replay.reject(new Error('Transient poll error'))
  await f.settle()
  assert.equal(f.snapshot().settled, false)
  assert.equal(f.snapshot().cancels, 0)
  f.emit(1); f.end()
  await f.settle()
  assert.equal(f.snapshot().failure, null)
  assert.equal(f.ends[0].ok, true)
})

test('completion before the continue ACK is consumed, not discarded as AbortError', async (t) => {
  const f = await fixture(t, { duringContinue: 'complete' })
  await f.settle()
  assert.equal(f.snapshot().settled, true)
  assert.equal(f.snapshot().failure, null)
  assert.deepEqual(JSON.parse(JSON.stringify(f.chunks)), [{ type: 'finish' }])
})

test('a processing failure before the continue ACK retains its actual error', async (t) => {
  const f = await fixture(t, { duringContinue: 'fail' })
  await f.settle()
  assert.equal(f.snapshot().settled, true)
  assert.equal(f.snapshot().failure?.message, 'Replay failed before continue ACK')
  assert.equal(f.snapshot().failure?.name, 'Error')
})

test('a failed completion listener cannot strand the transport consumer', async (t) => {
  const f = await fixture(t, { failReduce: true, failEnd: true })
  f.emit(1)
  await f.settle()
  assert.equal(f.snapshot().settled, true)
  assert.equal(f.snapshot().failure?.message, 'Reducer failed')
  assert(f.warnings.includes('chat-transport:event-processing-cleanup-failed'))
})

test('a main-assigned index updates the session through a chunk without mutating published messages', async (t) => {
  const f = await fixture(t, { assigned: 5 })
  f.end()
  await f.consumed
  assert.deepEqual(structuredClone(f.chunks[0]), {
    type: 'update-message', message: { id: 'question', metadata: { clientMessageId: 'client', turnId: 'turn', activeTurnIndex: 5 } },
  })
})

test('the failed stream keeps the main report ID without changing the visible error', async (t) => {
  const f = await fixture(t)
  f.end({ ok: false, reason: 'error', message: 'Turn failed', reportedRunId: 'run-id' })
  await f.settle()
  const error = f.snapshot().failure
  assert.equal(error?.message, 'Turn failed')
  assert.equal(Reflect.get(error!, 'reportedRunId'), 'run-id')
})

test('a session receives the assigned turn once before a failed continue completes', async (t) => {
  const assigned: unknown[] = []
  const f = await fixture(t, { assigned: 5, duringContinue: 'fail', onTurnAssigned: (...args) => assigned.push(args) })
  await f.consumed
  assert.deepEqual(assigned, [['question', 'turn', 5]])
  assert.equal(f.chunks.length, 0)
  assert.equal(f.snapshot().failure?.message, 'Replay failed before continue ACK')
})
