import assert from 'node:assert/strict'
import test from 'node:test'
import '../helpers/electron.ts'
import type { BackingOrderRefusal, SpaceWindowAnomaly, SpaceWindowAnomalyDeps } from '../../src/main/lib/observability/space-window-anomalies'

type SpaceWindowAnomaliesModule = typeof import('../../src/main/lib/observability/space-window-anomalies')
const moduleUrl = new URL('../../src/main/lib/observability/space-window-anomalies.ts', import.meta.url).href
let monitors = 0

type Issue = { error?: Error; message?: string; context: { level: string; fingerprint: string[]; tags: Record<string, string>; extra: Record<string, unknown> } }
// Each monitor loads its own copy of the module, so the per-kind occurrence limits start at zero.
async function monitor() {
  const logs: Array<{ message: string; data: Record<string, unknown> }> = [], issues: Issue[] = [], crumbs: unknown[] = []
  let enabled = true, throws = false
  const sdk = {
    logger: { warn: (message: string, data: Record<string, unknown>) => {
      if (throws) throw new Error('Sentry unavailable')
      logs.push({ message, data })
    } },
    addBreadcrumb: (crumb: unknown) => { crumbs.push(crumb) },
    captureException: (error: Error, context: Issue['context']) => { issues.push({ error, context }) },
    captureMessage: (message: string, context: Issue['context']) => { issues.push({ message, context }) },
  }
  const anomalies = await import(`${moduleUrl}?monitor=${++monitors}`) as SpaceWindowAnomaliesModule
  const deps = {
    withSentryMain: (run: (s: typeof sdk) => void) => { if (enabled) run(sdk) },
  } as unknown as SpaceWindowAnomalyDeps
  return {
    report: (kind: SpaceWindowAnomaly, details: Record<string, unknown>) => anomalies.reportSpaceWindowAnomaly(kind, details, deps),
    refused: (ids: { windowId: number; hostWindowId?: number }, refusal: BackingOrderRefusal) => anomalies.reportBackingOrderRefused(ids, refusal, deps),
    logs, issues, crumbs,
    disable: () => { enabled = false }, fail: () => { throws = true } }
}

test('an exposed Space window is reported with the window ids ordinary window logs lack', async () => {
  const m = await monitor()
  m.report('backing-window-exposed', { windowId: 244, hostWindowId: 240, activeSource: true, focused: true,
    hostVisible: true, hostFocused: false, closing: false, msSincePresented: 648.4 })
  assert.equal(m.logs[0].message, 'radius.space.backing-window-exposed')
  assert.deepEqual({ ...m.logs[0].data }, { windowId: 244, hostWindowId: 240, activeSource: true, focused: true,
    hostVisible: true, hostFocused: false, closing: false, msSincePresented: 648, occurrence: 1 })
  assert.equal(m.issues.length, 1)
  assert.equal(m.issues[0].error?.message, 'A hidden Space window became visible')
  assert.deepEqual([...m.issues[0].context.fingerprint], ['space-window', 'backing-window-exposed'])
  assert.equal(m.issues[0].context.tags.anomaly, 'backing-window-exposed')
  assert.equal(m.issues[0].context.extra.windowId, 244)
  assert.equal(m.crumbs.length, 1)
})

test('issues and logs are bounded per kind so a repeating fault cannot spend the quota', async () => {
  const m = await monitor()
  for (let i = 0; i < 40; i++) m.report('backing-window-exposed', { windowId: i })
  m.report('close-stalled', { windowId: 1, elapsedMs: 10_004, tabPrompts: 1, quitting: false, updateRestart: true })
  assert.equal(m.issues.filter(issue => issue.context.tags.anomaly === 'backing-window-exposed').length, 3)
  assert.equal(m.logs.filter(log => log.message === 'radius.space.backing-window-exposed').length, 25)
  const stalled = m.issues.filter(issue => issue.context.tags.anomaly === 'close-stalled')
  assert.equal(stalled.length, 1, 'one kind running out does not silence the other')
  assert.equal(stalled[0].error?.message, 'A Space window close did not complete')
  assert.equal(stalled[0].context.extra.tabPrompts, 1)
  assert.equal(stalled[0].context.extra.updateRestart, true)
})

test('only ids, counts, durations and flags can leave the app', async () => {
  const m = await monitor()
  m.report('close-stalled', { windowId: 7, elapsedMs: Infinity, url: 'https://private.test', title: 'Private',
    error: new Error('/Users/private/path'), nested: { name: 'Secret' }, nothing: null, missing: undefined } as Record<string, unknown>)
  assert.deepEqual({ ...m.logs[0].data }, { windowId: 7, occurrence: 1 })
  assert.doesNotMatch(JSON.stringify([m.logs, m.issues.map(issue => issue.context), m.crumbs]), /private|Private|Secret|https:|nested|error/)
})

test('disabled and throwing Sentry never affect the window', async () => {
  const disabled = await monitor()
  disabled.disable()
  disabled.report('close-stalled', { windowId: 1 })
  assert.equal(disabled.logs.length + disabled.issues.length, 0)
  const broken = await monitor()
  broken.fail()
  assert.doesNotThrow(() => broken.report('backing-window-exposed', { windowId: 1 }))
})

test('a refused native order is reported with the native stack from the fork, grouped by method', async () => {
  const m = await monitor()
  const frames = ['Electron Framework +0x7b0b08 _ZN8electron15NativeWindowMac37ReportPresentationBackingOrderRefusalEPKc',
    'AppKit +0x1a2b3c -[NSApplication _orderFrontWindows]', '? 0x1234', 42, 'x'.repeat(500)]
  m.refused({ windowId: 244, hostWindowId: 240 }, { method: 'orderWindow:above', frames, suppressedCount: 2 })
  assert.equal(m.logs[0].message, 'radius.space.backing-order-refused')
  assert.deepEqual({ ...m.logs[0].data }, { windowId: 244, hostWindowId: 240, suppressedCount: 2,
    method: 'orderWindow:above', occurrence: 1 })
  assert.equal(m.issues[0].message, 'Something asked to show a hidden Space window')
  assert.deepEqual([...m.issues[0].context.fingerprint], ['space-window', 'backing-order-refused', 'orderWindow:above'])
  assert.equal(m.issues[0].context.tags.method, 'orderWindow:above')
  const sent = m.issues[0].context.extra.frames as string[]
  assert.equal(sent.length, 4, 'non-string frames are dropped')
  assert.equal(sent[1], 'AppKit +0x1a2b3c -[NSApplication _orderFrontWindows]')
  assert.equal(sent[3].length, 300)
})

test('an unexpected method name or frame list cannot carry arbitrary text', async () => {
  const m = await monitor()
  m.refused({ windowId: 1 }, { method: 'https://private.test/path', frames: 'not a list', suppressedCount: 'many' })
  assert.equal(m.issues[0].context.tags.method, 'unknown')
  assert.deepEqual([...(m.issues[0].context.extra.frames as string[])], [])
  assert.deepEqual({ ...m.logs[0].data }, { windowId: 1, method: 'unknown', occurrence: 1 })
  for (let i = 0; i < 40; i++) m.refused({ windowId: 1 }, { method: 'restore', frames: [] })
  assert.equal(m.issues.length, 3)
  assert.equal(m.logs.length, 25)
})
