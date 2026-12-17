import test from 'node:test'
import assert from 'node:assert/strict'
import * as contracts from '@inspector/contracts'
import '../helpers/electron.ts'
import type { BrowserToolTelemetryDeps } from '../../src/main/features/browser-harness/telemetry/production.ts'

const { observeBrowserTool } = await import('../../src/main/features/browser-harness/telemetry/production.ts')

test('production adapter emits sanitized logs; only unexpected/transport failures become issues', async () => {
  const analytics: unknown[] = [], logs: unknown[] = [], issues: unknown[] = []
  let breakMetadata = false, breakAnalytics = false
  const sentry = { logger: { info: (...args: unknown[]) => logs.push(args) }, captureMessage: (...args: unknown[]) => issues.push(args) }
  const deps = {
    getRadiusBrowserBuildMetadata: () => { if (breakMetadata) throw new Error('bad metadata'); return { releaseChannel: 'nightly', source: { commitSha: 'abcdef1234567' } } },
    captureBrowserProductAnalyticsEvent: (...args: unknown[]) => { if (breakAnalytics) throw new Error('sink down'); analytics.push(args) },
    withSentryMain: (fn: (sdk: typeof sentry) => void) => fn(sentry),
    browserHarnessLeaseProvider: () => 'codex-bridge',
  } as unknown as BrowserToolTelemetryDeps
  const call = (fn: () => Promise<unknown>) => observeBrowserTool('browser_run', undefined, { code: 'secret-code', title: 'secret-title' }, async admit => { admit(); return fn() }, deps)
  await call(async () => ({ ok: false, error: 'No elements matched secret-selector' }))
  assert.equal(issues.length, 0)
  await assert.rejects(call(async () => { throw new Error('Protocol error with secret-page-content') }))
  assert.equal(issues.length, 1)
  assert.equal(analytics.length, 4)
  assert.equal(logs.length, 2)
  assert.doesNotMatch(JSON.stringify({ analytics, logs, issues }), /secret/)
  assert.match(JSON.stringify(issues), /"provider":"codex"/)
  breakMetadata = true
  breakAnalytics = true
  assert.equal(await call(async () => 42), 42)
  assert.equal(logs.length, 3, 'Sentry remains independent from the analytics sink')
})

test('tool normalization handles native, nested and MCP names without free-form tags', () => {
  for (const tool of ['browser_run', 'functions.browser_run', 'mcp__radius__browser_run']) assert.equal(contracts.normalizeBrowserTelemetryTool(tool), 'browser_run')
  assert.equal(contracts.normalizeBrowserTelemetryTool('secret code or URL'), 'unknown')
})
