import { createHash, randomUUID } from 'node:crypto'
import { withSentryMain, type SentryMainSdk } from '@main/lib/observability/sentry-runtime'
import type { SpaceSessionDecision, SpaceSessionReference } from './space-session-router'

const defaultDeps = { withSentryMain }

/** Where diagnostics are sent. The app uses the default; a test passes its own. */
export type SpaceSessionMonitorDeps = typeof defaultDeps

function emitDiagnostic(callback: (sentry: SentryMainSdk) => void, deps: SpaceSessionMonitorDeps): void {
  const { withSentryMain } = deps
  try { withSentryMain(callback) } catch { /* Telemetry must not prevent restoring or saving Spaces. */ }
}

const launchSalt = randomUUID()
const fingerprint = (value: unknown) => createHash('sha256').update(launchSalt).update(JSON.stringify(value)).digest('hex').slice(0, 16)
const reference = (ref: SpaceSessionReference | null) => ref ? fingerprint([ref.profileId, ref.spaceId, ref.sessionId]) : null

export function projectSpaceSessionDecision(decision: SpaceSessionDecision) {
  const counts = (saved: SpaceSessionDecision['saved']) => ({ tabs: saved?.tabs.length ?? 0, groups: saved?.groups.length ?? 0 })
  return {
    reason: decision.reason,
    source: reference(decision.source),
    space: fingerprint([decision.space.profileId, decision.space.id]),
    selected: reference(decision.selected),
    selectedCounts: counts(decision.saved),
    candidateCount: decision.candidates.length,
    candidates: decision.candidates.slice(0, 20).map(saved => ({
      session: fingerprint([decision.space.profileId, decision.space.id, saved.id]), ...counts(saved),
      selected: saved.id === decision.selected?.sessionId,
    })),
  }
}

export function reportSpaceSessionDecision(decision: SpaceSessionDecision, deps: SpaceSessionMonitorDeps = defaultDeps): void {
  const anomaly = decision.reason === 'missing-associated' || decision.reason === 'unassigned'
  const data = projectSpaceSessionDecision(decision)
  emitDiagnostic(Sentry => {
    const attributes = { reason: data.reason, source: data.source ?? '', space: data.space,
      selected: data.selected ?? '', tabCount: data.selectedCounts.tabs, groupCount: data.selectedCounts.groups,
      candidateCount: data.candidateCount }
    if (anomaly) Sentry.logger.warn('radius.space.session-selection', attributes)
    else Sentry.logger.info('radius.space.session-selection', attributes)
    Sentry.addBreadcrumb({ category: 'space-session-restore', message: 'space-session-selection',
      level: anomaly ? 'warning' : 'info', data })
    if (anomaly) Sentry.captureMessage('Space session restore requires attention', {
      level: 'warning', fingerprint: ['space-session-restore', decision.reason],
      tags: { component: 'space-session-restore', restoreOutcome: decision.reason }, extra: data,
    })
  }, deps)
}

export function reportSpaceSessionStorageFailure(operation: 'read' | 'write' | 'invalid', deps: SpaceSessionMonitorDeps = defaultDeps): void {
  emitDiagnostic(Sentry => {
    Sentry.logger.error('radius.space.session-storage', { operation })
    Sentry.captureMessage('Space session association storage failed', {
      level: 'error', fingerprint: ['space-session-storage', operation],
      tags: { component: 'space-session-restore', operation },
    })
  }, deps)
}
