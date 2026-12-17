import type { TurnStallReport } from './agent-turn-stall-monitor'
import { buildTurnStallEvent } from './agent-turn-stall-event'
import { readTurnStallHostHealth } from './agent-turn-stall-host-health'
import { withSentryMain } from './sentry-runtime'

const defaultDeps = { withSentryMain, readTurnStallHostHealth }
export type TurnStallSentryDeps = typeof defaultDeps

export function reportTurnStallToSentry(report: TurnStallReport, deps: TurnStallSentryDeps = defaultDeps): void {
  const event = buildTurnStallEvent(report)
  // Emit structured fields directly. Stringifying the entire context into a
  // console breadcrumb lets one scrubbed field erase all diagnostic evidence.
  const log = event.level === 'warning' ? console.warn : console.info
  log('[agent-turn-stall]', event.message, { episodeId: event.extra.episodeId, noProgressMs: event.extra.noProgressMs })
  deps.withSentryMain((Sentry) => {
    Sentry.captureEvent({
      ...event,
      extra: { ...event.extra, host: deps.readTurnStallHostHealth() },
    })
  })
}
