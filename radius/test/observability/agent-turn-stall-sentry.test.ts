import assert from 'node:assert/strict'
import test from 'node:test'
import '../helpers/electron.ts'
import * as monitor from '../../src/main/lib/observability/agent-turn-stall-monitor'

const { reportTurnStallToSentry } = await import('../../src/main/lib/observability/agent-turn-stall-sentry.ts')
type TurnStallSentryDeps = import('../../src/main/lib/observability/agent-turn-stall-sentry.ts').TurnStallSentryDeps

type CapturedEvent = {
  level: string
  tags: Record<string, string>
  extra: { episodeId: string; pendingToolCount: number; host: unknown; pendingTools: Array<{ name: string; ageMs: number | null }> }
}

test('silence and successful recovery emit linked durable events with bounded content-free tool evidence', (t) => {
  const events: CapturedEvent[] = []
  t.mock.method(console, 'warn', () => {})
  t.mock.method(console, 'info', () => {})
  const deps = {
    withSentryMain: (run: (sdk: { captureEvent(event: CapturedEvent): void }) => void) => run({
      captureEvent: (event) => { events.push(event) },
    }),
    readTurnStallHostHealth: () => ({ host: 'test-host' }),
  } as unknown as TurnStallSentryDeps
  const report = (stall: monitor.TurnStallReport) => reportTurnStallToSentry(stall, deps)
  const context = { requestId: 'req', turnId: 'turn', runId: 'run', conversationId: 'conv', provider: 'codex-bridge', model: 'test' }
  const state = monitor.createTurnStallState(0)
  monitor.noteTurnActivity(state, { kind: 'tool.started', payload: { toolId: 'private-call', toolName: 'private-name', input: 'secret command' } }, context, report, 0)
  monitor.checkTurnStall(state, context, report, 90_000)
  monitor.noteTurnActivity(state, { kind: 'tool.completed', payload: { toolId: 'private-call', output: 'private-output' } }, context, report, 95_000)
  monitor.noteTurnActivity(state, { kind: 'turn.completed', status: 'completed' }, context, report, 96_000)
  assert.equal(events.length, 3)
  assert.equal(new Set(events.map(event => event.extra.episodeId)).size, 1)
  assert.deepEqual(events.map(event => event.level), ['warning', 'info', 'info'])
  assert.equal(events[0].tags.stallPhase, 'tool')
  assert.equal(events[0].extra.pendingToolCount, 1)
  assert.deepEqual(events[0].extra.host, { host: 'test-host' })
  assert.notEqual(events[0].extra.pendingTools[0].ageMs, null, 'A tool started at timestamp zero has an age')
  assert.equal(events[2].tags.outcome, 'completed')
  assert.doesNotMatch(JSON.stringify(events), /private-call|private-name|secret command|private-output/)

  const tools = monitor.createTurnStallState(0)
  for (const [index, name] of ['Bash', 'CodexCommandExec', 'CodexPlan', 'Read', 'mcp__radius__browser_run', 'private-tool'].entries()) {
    monitor.noteTurnActivity(tools, { kind: 'tool.started', payload: { toolId: `call-${index}`, toolName: name } }, context, report, index)
  }
  monitor.checkTurnStall(tools, context, report, 90_010)
  assert.equal(events[3].extra.pendingTools[0].name, 'Bash')
  assert.deepEqual(events[3].extra.pendingTools.map(tool => tool.name),
    ['Bash', 'CodexCommandExec', 'CodexPlan', 'Read', 'browser_run', 'other-tool'])
  assert.doesNotMatch(JSON.stringify(events[3]), /private-tool|call-\d/)
})
