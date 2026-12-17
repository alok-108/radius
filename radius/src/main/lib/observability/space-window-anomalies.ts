import { withSentryMain } from './sentry-runtime'

/** Two things a Space window must never do, reported with the window ids the
 * ordinary window logs lack so the cause can be found from one occurrence:
 * become visible while its host shows its contents, and accept a close that
 * then neither completes nor is refused. */
export type SpaceWindowAnomaly = 'backing-window-exposed' | 'close-stalled' | 'backing-order-refused'

const MAX_ISSUES_PER_KIND = 3
const MAX_LOGS_PER_KIND = 25
const counts = new Map<SpaceWindowAnomaly, number>()

const titles: Record<SpaceWindowAnomaly, string> = {
  'backing-window-exposed': 'A hidden Space window became visible',
  'close-stalled': 'A Space window close did not complete',
  'backing-order-refused': 'Something asked to show a hidden Space window',
}

/** Window ids, counts, durations and flags only. Nothing here can carry a URL,
 * a title, a Space name or an error message. */
function project(input: Record<string, unknown>): Record<string, number | boolean> {
  const result: Record<string, number | boolean> = {}
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === 'boolean') result[key] = value
    else if (typeof value === 'number' && Number.isFinite(value)) result[key] = Math.round(value)
  }
  return result
}

const defaultDeps = { withSentryMain }
export type SpaceWindowAnomalyDeps = typeof defaultDeps

export function reportSpaceWindowAnomaly(
  kind: SpaceWindowAnomaly,
  details: Record<string, unknown>,
  deps: SpaceWindowAnomalyDeps = defaultDeps,
): void {
  const seen = (counts.get(kind) ?? 0) + 1
  counts.set(kind, seen)
  if (seen > MAX_LOGS_PER_KIND) return
  // Taken here, in the window event that found the anomaly: when app code
  // asked for it in the same turn, this stack names the caller.
  const error = new Error(titles[kind])
  error.name = 'SpaceWindowAnomaly'
  try {
    const data = { ...project(details), occurrence: seen }
    deps.withSentryMain(Sentry => {
      Sentry.logger.warn(`radius.space.${kind}`, data)
      Sentry.addBreadcrumb({ category: 'space-window', message: kind, level: 'warning', data })
      if (seen > MAX_ISSUES_PER_KIND) return
      Sentry.captureException(error, {
        level: 'warning', fingerprint: ['space-window', kind],
        tags: { component: 'space-window', anomaly: kind }, extra: data,
      })
    })
  } catch { /* Diagnostics must never change what happens to a window. */ }
}

/** What the Electron fork's `presentation-backing-order-refused` event carries. */
export type BackingOrderRefusal = { method?: unknown; frames?: unknown; suppressedCount?: unknown }

const MAX_FRAMES = 30
const MAX_FRAME_CHARS = 300
// The fork names its own ordering entry points: `restore`, `orderWindow:above`, ...
const METHOD = /^[A-Za-z][A-Za-z:]{0,39}$/

/**
 * The fork refused to order a hidden Space window onscreen (fork #224). The event is
 * posted after the refusal, so no JavaScript stack can name the caller; the fork sends
 * the native call stack instead: image name + offset + symbol, or a bare address for code
 * with no image (JIT). No paths or user data. Release builds are stripped, so a symbol
 * there is only the nearest exported one; the image + offset is exact and symbolicates
 * against the release dSYM. Kept as an array: each frame stays far below Sentry's
 * per-string limit, which a joined stack would not.
 */
export function reportBackingOrderRefused(
  ids: { windowId: number; hostWindowId?: number },
  refusal: BackingOrderRefusal,
  deps: SpaceWindowAnomalyDeps = defaultDeps,
): void {
  const kind: SpaceWindowAnomaly = 'backing-order-refused'
  const seen = (counts.get(kind) ?? 0) + 1
  counts.set(kind, seen)
  if (seen > MAX_LOGS_PER_KIND) return
  try {
    const method = typeof refusal.method === 'string' && METHOD.test(refusal.method) ? refusal.method : 'unknown'
    const frames = Array.isArray(refusal.frames)
      ? refusal.frames.filter((frame): frame is string => typeof frame === 'string')
        .slice(0, MAX_FRAMES).map(frame => frame.slice(0, MAX_FRAME_CHARS))
      : []
    const data = { ...project({ ...ids, suppressedCount: refusal.suppressedCount }), method, occurrence: seen }
    deps.withSentryMain(Sentry => {
      Sentry.logger.warn(`radius.space.${kind}`, data)
      Sentry.addBreadcrumb({ category: 'space-window', message: kind, level: 'warning', data })
      if (seen > MAX_ISSUES_PER_KIND) return
      Sentry.captureMessage(titles[kind], {
        level: 'warning', fingerprint: ['space-window', kind, method],
        tags: { component: 'space-window', anomaly: kind, method },
        extra: { ...data, frames },
      })
    })
  } catch { /* Diagnostics must never change what happens to a window. */ }
}
