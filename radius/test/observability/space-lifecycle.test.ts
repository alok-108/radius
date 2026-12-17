import assert from 'node:assert/strict'
import test from 'node:test'
import '../helpers/electron.ts'
import type { BeginSpaceOperation, SpaceLifecycleDeps, SpaceOperationAttributes } from '../../src/main/lib/observability/space-lifecycle'

type SpaceLifecycleModule = typeof import('../../src/main/lib/observability/space-lifecycle')
const moduleUrl = new URL('../../src/main/lib/observability/space-lifecycle.ts', import.meta.url).href
let monitors = 0

type Log = { level: string; data: Record<string, unknown> }
// Each monitor loads its own copy of the module, so the once-per-stage issue limit starts empty.
async function monitor() {
  const logs: Log[] = [], issues: unknown[] = []
  let now = 0, enabled = true, throws = false
  const log = (level: string) => (_message: string, data: Record<string, unknown>) => {
    if (throws) throw new Error('Sentry unavailable')
    logs.push({ level, data })
  }
  const sdk = { logger: { info: log('info'), error: log('error') }, addBreadcrumb() {},
    captureMessage: (_message: string, context: unknown) => issues.push(context) }
  const { beginSpaceOperation } = await import(`${moduleUrl}?monitor=${++monitors}`) as SpaceLifecycleModule
  const deps = {
    withSentryMain: (run: (s: typeof sdk) => void) => { if (enabled) run(sdk) },
    now: () => now,
  } as unknown as SpaceLifecycleDeps
  const begin: BeginSpaceOperation = (operation, attributes) => beginSpaceOperation(operation, attributes, deps)
  return { begin, logs, issues,
    advance: (value: number) => { now += value }, disable: () => { enabled = false }, fail: () => { throws = true } }
}

test('overlapping operations retain independent correlations and elapsed time; finish is idempotent', async () => {
  const m = await monitor(), first = m.begin('switch', { sourceWindowId: 1 })
  m.advance(10)
  const second = m.begin('switch', { sourceWindowId: 1 })
  m.advance(25)
  second.finish('succeeded', { targetWindowId: 2, created: false })
  first.finish('cancelled')
  first.finish('failed')
  assert.equal(m.logs.length, 4)
  assert.equal(m.logs[0].data.operationId, m.logs[3].data.operationId)
  assert.equal(m.logs[1].data.operationId, m.logs[2].data.operationId)
  assert.notEqual(m.logs[0].data.operationId, m.logs[1].data.operationId)
  assert.equal(m.logs[2].data.elapsedMs, 25)
  assert.equal(m.logs[3].data.elapsedMs, 35)
  assert.equal(m.issues.length, 0)
})

test('all failures are logged but issues are bounded per operation and readiness stage', async () => {
  const m = await monitor()
  for (let i = 0; i < 5; i++) m.begin('runtime-ready', { windowId: 1 }).finish('failed', { stage: 'document' })
  m.begin('runtime-ready', { windowId: 2 }).finish('failed', { stage: 'native-shell' })
  assert.equal(m.logs.filter(log => log.level === 'error').length, 6)
  assert.equal(m.issues.length, 2)
})

test('lifecycle logs allow only bounded structural metadata, even with unexpected runtime fields', async () => {
  const m = await monitor()
  const unsafe = { sourceWindowId: 1, tabCount: 4, groupCount: Infinity, restored: true,
    stage: 'https://private.test', url: 'https://private.test', name: 'Private', profileId: 'secret',
    error: new Error('/private/path'), tabs: [{ title: 'Secret' }], operationId: 'secret' }
  m.begin('restore-runtime', unsafe as unknown as SpaceOperationAttributes).finish('succeeded', unsafe as unknown as SpaceOperationAttributes)
  assert.equal(m.logs[1].data.tabCount, 4)
  assert.equal(m.logs[1].data.restored, true)
  assert.equal(m.logs[1].data.groupCount, undefined)
  assert.equal(m.logs[1].data.stage, undefined)
  assert.doesNotMatch(JSON.stringify(m.logs), /private|Private|secret|Secret|https:|tabs|error/)
})

test('disabled and throwing Sentry do not break lifecycle work', async () => {
  const disabled = await monitor()
  disabled.disable()
  disabled.begin('create', {}).finish('failed')
  assert.equal(disabled.logs.length, 0)
  const broken = await monitor()
  broken.fail()
  assert.doesNotThrow(() => broken.begin('create', {}).finish('failed'))
})

test('a failed sidebar attach carries its request count and refusal as a fixed identifier only', async () => {
  const m = await monitor()
  m.begin('runtime-ready', { windowId: 7 }).finish('failed',
    { stage: 'native-shell', attachRequests: 3, attachRefusal: 'initial-geometry-pending' })
  const issue = m.issues[0] as { tags: Record<string, string>; extra: Record<string, unknown> }
  assert.equal(issue.extra.attachRequests, 3)
  assert.equal(issue.extra.attachRefusal, 'initial-geometry-pending')
  assert.equal(issue.tags.attachRefusal, 'initial-geometry-pending')
  // Anything that is not a short identifier is dropped, so no message can pass.
  const other = await monitor()
  other.begin('runtime-ready', { windowId: 8 }).finish('failed',
    { stage: 'native-shell', attachRefusal: 'Error: /Users/private/path failed' })
  const dropped = other.issues[0] as { tags: Record<string, string>; extra: Record<string, unknown> }
  assert.equal('attachRefusal' in dropped.extra, false)
  assert.equal('attachRefusal' in dropped.tags, false)
})
