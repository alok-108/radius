import assert from 'node:assert/strict'
import test from 'node:test'

import '../helpers/electron.ts'
import type { SpaceSessionMonitorDeps } from '../../src/main/features/profiles/window-manager/space-session-monitor'
import type { SpaceSessionDecision } from '../../src/main/features/profiles/window-manager/space-session-router'
import type { TabSessionMonitorDeps } from '../../src/main/features/tabs/tab-session-monitor'

const { reportSpaceSessionDecision, reportSpaceSessionStorageFailure } = await import('../../src/main/features/profiles/window-manager/space-session-monitor')
const { reportTabSessionFailure } = await import('../../src/main/features/tabs/tab-session-monitor')

function monitor(throws = false) {
  const breadcrumbs: unknown[] = [], events: Array<{ message: string; context: Record<string, unknown> }> = []
  const logs: unknown[] = []
  const log = (message: string, attributes: unknown) => { if (throws) throw new Error('SDK unavailable'); logs.push({ message, attributes }) }
  const sentry = { logger: { info: log, warn: log, error: log }, addBreadcrumb: (value: unknown) => breadcrumbs.push(value),
    captureMessage: (message: string, context: Record<string, unknown>) => events.push({ message, context }) }
  const deps = { withSentryMain: (run: (s: typeof sentry) => void) => run(sentry) } as unknown as SpaceSessionMonitorDeps
  return { api: {
    reportSpaceSessionDecision: (value: SpaceSessionDecision) => reportSpaceSessionDecision(value, deps),
    reportSpaceSessionStorageFailure: (operation: 'read' | 'write' | 'invalid') => reportSpaceSessionStorageFailure(operation, deps),
  }, breadcrumbs, events, logs }
}

function decision(reason: SpaceSessionDecision['reason']): SpaceSessionDecision {
  const ref = { profileId: 'Private Profile', spaceId: 'Private Space', sessionId: 'private-session-id' }
  const saved = { id: ref.sessionId, updatedAt: 1, tabs: [{ id: 'private-tab-id', title: 'Private Title',
    url: 'https://private.example/?token=secret', metadata: { path: '/private/project' } }], groups: [], activeTabId: 'private-tab-id' }
  return { reason, source: ref, space: { id: ref.spaceId, profileId: ref.profileId }, selected: ref, saved, candidates: Array.from({ length: 50 }, () => saved) }
}

test('selection monitoring sends bounded structural evidence without browsing data or readable identifiers', () => {
  const { api, breadcrumbs, events, logs } = monitor()
  api.reportSpaceSessionDecision(decision('last-active'))
  assert.equal(events.length, 0)
  assert.equal(breadcrumbs.length, 1)
  assert.equal(logs.length, 1)
  assert.doesNotMatch(JSON.stringify(logs), /private|Private|https:|secret|metadata|project|title/)
  const data = (breadcrumbs[0] as { data: { candidates: unknown[]; candidateCount: number; selectedCounts: { tabs: number } } }).data
  assert.equal(data.candidates.length, 20)
  assert.equal(data.candidateCount, 50)
  assert.equal(data.selectedCounts.tabs, 1)
  assert.doesNotMatch(JSON.stringify(breadcrumbs), /private|Private|https:|secret|metadata|project|title/)
})

test('missing associations and unassigned saved state produce actionable Sentry issues', () => {
  const { api, events } = monitor()
  api.reportSpaceSessionDecision(decision('missing-associated'))
  api.reportSpaceSessionDecision(decision('unassigned'))
  assert.equal(events.length, 2)
  assert.deepEqual(Array.from(events[0].context.fingerprint as string[]), ['space-session-restore', 'missing-associated'])
  assert.equal(events[0].context.level, 'warning')
  assert.doesNotMatch(JSON.stringify(events), /private|Private|https:|secret/)
})

test('association storage errors are reported without exception text or filesystem paths', () => {
  const { api, events } = monitor()
  for (const operation of ['read', 'write', 'invalid'] as const) api.reportSpaceSessionStorageFailure(operation)
  assert.equal(events.length, 3)
  assert(events.every(event => event.context.level === 'error'))
})

test('native persistence failures report once per failure class and honor Sentry availability', () => {
  let enabled = false
  const events: unknown[] = []
  const deps = { withSentryMain: (run: (sdk: unknown) => void) => {
    if (enabled) run({ getActiveSpan: () => undefined, metrics: { count() {} }, logger: { error() {} },
      captureMessage: (message: string, context: unknown) => events.push({ message, context }) })
  } } as unknown as TabSessionMonitorDeps
  reportTabSessionFailure('read', 'native-error', {}, deps)
  assert.equal(events.length, 0)
  enabled = true
  for (let i = 0; i < 5; i++) reportTabSessionFailure('read', 'native-error', {}, deps)
  reportTabSessionFailure('write', 'round-trip-mismatch', {}, deps)
  reportTabSessionFailure('flush', 'failed', {}, deps)
  assert.equal(events.length, 3)
})

test('Sentry failures do not prevent restoring or persisting Space associations', () => {
  const { api } = monitor(true)
  assert.doesNotThrow(() => api.reportSpaceSessionDecision(decision('missing-associated')))
  assert.doesNotThrow(() => api.reportSpaceSessionStorageFailure('write'))
})
