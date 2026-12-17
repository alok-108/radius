import { withSentryRenderer } from '@renderer/lib/observability/sentry-runtime'

const defaultDeps = { withSentryRenderer }

/** Where checks are reported. The app uses the default; a test passes its own. */
export type ChatCreationMonitoringDeps = typeof defaultDeps

const reported = new Set<string>()
/** One comparison per birth field. Never attach paths, labels, branches, seed
 * ids, URLs or chat content to telemetry. Later user changes are not failures. */
export function recordChatCreationSeedCheck(field: 'scope' | 'branch' | 'default-browser' | 'runtime', matches: boolean | null,
  deps: ChatCreationMonitoringDeps = defaultDeps): void {
  const { withSentryRenderer } = deps
  if (reported.has(field)) return
  reported.add(field)
  const result = matches === null ? 'unseeded' : matches ? 'matched' : 'changed'
  withSentryRenderer(Sentry => {
    Sentry.metrics?.count('chat.creation.seed_check', 1, { attributes: { field, result } })
    if ((field === 'scope' || field === 'runtime') && matches === false) Sentry.captureMessage(`Chat creation ${field === 'scope' ? 'workspace' : 'runtime'} differs from its birth seed`, {
      level: 'warning', tags: { component: 'chat-creation', field },
      fingerprint: ['chat-creation', `${field === 'scope' ? 'workspace' : 'runtime'}-seed-mismatch`],
    })
  })
}
