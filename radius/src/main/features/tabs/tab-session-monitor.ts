import { withSentryMain } from '@main/lib/observability/sentry-runtime'
import { safeErrorAttributes } from '@inspector/observability'

const reported = new Set<string>()
const failedOperations = new Set<string>()
const DECLINE_REASON_PATTERN = /^[a-z0-9:-]{1,64}$/
const EXPECTED_FLUSH_DECLINE_REASONS = new Set(['not-ready', 'off-the-record'])
type Details = { error?: unknown; phase?: string; declineReason?: string; elapsedMs?: number; uptimeSeconds?: number; windowCount?: number; tabCount?: number; groupCount?: number }

const defaultDeps = { withSentryMain }

/** Where diagnostics are sent. The app uses the default; a test passes its own. */
export type TabSessionMonitorDeps = typeof defaultDeps

/** One issue per failure class per process; never include paths, URLs, titles,
 * snapshots or native exception messages in persistence diagnostics. */
export function reportTabSessionFailure(operation: 'read' | 'write' | 'clear' | 'startup' | 'flush',
  reason: 'api-unavailable' | 'invalid-snapshot' | 'native-error' | 'round-trip-mismatch' | 'failed', details: Details = {},
  deps: TabSessionMonitorDeps = defaultDeps): void {
  const { withSentryMain } = deps
  const key = `${operation}:${reason}`
  failedOperations.add(operation)
  try { withSentryMain(Sentry => {
    Sentry.getActiveSpan()?.setStatus({ code: 2, message: 'internal_error' })
    const { error, declineReason, ...counts } = details
    const safeDeclineReason = typeof declineReason === 'string' && DECLINE_REASON_PATTERN.test(declineReason)
      ? declineReason
      : undefined
    const extra = { ...counts, ...(safeDeclineReason ? { declineReason: safeDeclineReason } : {}), ...safeErrorAttributes(error) }
    Sentry.metrics.count('persistence.failure', 1, { attributes: { operation, reason } })
    Sentry.logger.error('persistence.failed', { operation, reason, ...extra })
    if (reported.has(key)) return
    reported.add(key)
    Sentry.captureMessage('Browser tab session persistence failed', {
      level: 'error', fingerprint: ['tab-session-persistence', operation, reason],
      tags: {
        component: 'tab-session-persistence',
        operation,
        reason,
        ownedOperation: 'true',
        ...(safeDeclineReason ? { declineReason: safeDeclineReason } : {}),
      },
      extra,
    })
  }) } catch { /* Telemetry cannot change persistence outcomes. */ }
}

export function reportTabSessionSuccess(operation: string, elapsedMs: number): void {
  try { withSentryMain(Sentry => {
    Sentry.metrics.count('persistence.success', 1, { attributes: { operation } })
    Sentry.metrics.distribution('persistence.duration_ms', elapsedMs, { unit: 'millisecond', attributes: { operation } })
    if (failedOperations.delete(operation)) Sentry.logger.info('persistence.recovered', { operation, elapsedMs })
  }) } catch { /* Telemetry cannot change persistence outcomes. */ }
}

/** Quit-for-update found no window to name in the restore intent: windows were
 * already closing, inactive, or had never saved a session. Their sessions were
 * flushed first and the relaunch uses the normal startup restore, so this is a
 * log line, not a persistence failure (RADIUS-BT). */
export function logUpdateRestartIntentEmpty(counts: { windowCount: number; inactive: number; withoutSessionId: number; withoutSnapshot: number }): void {
  try { withSentryMain(Sentry => {
    Sentry.logger.info('persistence.update_restart_intent_empty', counts)
  }) } catch { /* Telemetry cannot change persistence outcomes. */ }
}

export type TabSessionFlushResult = 'flushed' | 'declined' | 'timeout' | 'send-failed' | 'closed'
export type TabSessionFlushContext = {
  trigger: 'quit' | 'update-restart'
  /** False when the page's browser shell never mounted. */
  shellMounted: boolean
  elapsedMs: number
  uptimeSeconds: number
  /** Bounded code explaining why the renderer declined to persist during flush. */
  declineReason?: string
}

/** A final flush asks the page to save its tab and layout state. A page whose
 * browser shell never mounted (the sign-in or first-run screen, or a quit
 * seconds after launch) or has not finished initialising its tab model has
 * nothing to flush, so a miss there loses nothing and is not a persistence
 * failure. Every other miss is reported with how it failed and what asked for it. */
export function reportTabSessionFlushResult(result: TabSessionFlushResult, context: TabSessionFlushContext): void {
  if (result === 'flushed') return
  const phase = `${context.trigger}:${result}`
  const elapsedMs = Math.max(0, Math.round(context.elapsedMs))
  const uptimeSeconds = Math.max(0, Math.round(context.uptimeSeconds))
  const declineReason = typeof context.declineReason === 'string' && DECLINE_REASON_PATTERN.test(context.declineReason)
    ? context.declineReason
    : undefined
  if (!context.shellMounted) {
    try { withSentryMain(Sentry => {
      Sentry.logger.info('persistence.flush_without_shell', { phase, elapsedMs, uptimeSeconds })
    }) } catch { /* Telemetry cannot change persistence outcomes. */ }
    return
  }
  if (result === 'declined' && declineReason && EXPECTED_FLUSH_DECLINE_REASONS.has(declineReason)) {
    try { withSentryMain(Sentry => {
      Sentry.logger.info('persistence.flush_skipped', { phase, declineReason, elapsedMs, uptimeSeconds })
    }) } catch { /* Telemetry cannot change persistence outcomes. */ }
    return
  }
  reportTabSessionFailure('flush', 'failed', {
    phase,
    elapsedMs,
    uptimeSeconds,
    ...(declineReason ? { declineReason } : {}),
  })
}
