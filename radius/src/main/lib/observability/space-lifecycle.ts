import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { withSentryMain } from './sentry-runtime'

export type SpaceOperation = 'restore-runtime' | 'runtime-ready' | 'prepare-collection' | 'switch' | 'create' | 'prepare-transfer'
/** `deferred`: the page had not started its browser shell, so nothing failed. */
export type SpaceOperationOutcome = 'succeeded' | 'failed' | 'cancelled' | 'deferred'
export type SpaceOperationAttributes = {
  windowId?: number
  sourceWindowId?: number
  targetWindowId?: number
  spaceCount?: number
  tabCount?: number
  groupCount?: number
  restored?: boolean
  speculative?: boolean
  created?: boolean
  reusedDraft?: boolean
  rolledBack?: boolean
  stage?: 'document' | 'native-shell'
  /** How often the page asked for its sidebar before readiness timed out. */
  attachRequests?: number
  /** Why the last of those requests was turned away; `none` when none was. */
  attachRefusal?: string
  /** Bounded code naming which lifecycle precondition or step failed. */
  failureReason?: string
}
export type BeginSpaceOperation = (operation: SpaceOperation, attributes: SpaceOperationAttributes) => {
  finish(outcome: SpaceOperationOutcome, attributes?: SpaceOperationAttributes): void
}

const numericFields = new Set(['windowId', 'sourceWindowId', 'targetWindowId', 'spaceCount', 'tabCount', 'groupCount', 'attachRequests'])
const booleanFields = new Set(['restored', 'speculative', 'created', 'reusedDraft', 'rolledBack'])
function project(input: SpaceOperationAttributes): Record<string, string | number | boolean> {
  const result: Record<string, string | number | boolean> = {}
  for (const [key, value] of Object.entries(input)) {
    if (numericFields.has(key) && typeof value === 'number' && Number.isFinite(value)) result[key] = value
    if (booleanFields.has(key) && typeof value === 'boolean') result[key] = value
    if (key === 'stage' && (value === 'document' || value === 'native-shell')) result[key] = value
    // Fixed identifiers chosen in code, never text from an error.
    if ((key === 'attachRefusal' || key === 'failureReason') && typeof value === 'string' && /^[a-z-]{1,40}$/.test(value)) {
      result[key] = value
    }
  }
  return result
}

const defaultDeps = { withSentryMain, now: () => performance.now() }
export type SpaceLifecycleDeps = typeof defaultDeps

const reportedFailures = new Set<string>()
/** Lifecycle boundaries only, never per-frame state. Raw errors, Space names,
 * URLs, paths and session payloads cannot pass this projection. */
export const beginSpaceOperation = (
  operation: SpaceOperation,
  attributes: SpaceOperationAttributes,
  deps: SpaceLifecycleDeps = defaultDeps,
): ReturnType<BeginSpaceOperation> => {
  const operationId = randomUUID(), started = deps.now(), initial = project(attributes)
  let finished = false
  const emit = (outcome: 'started' | SpaceOperationOutcome, extra: SpaceOperationAttributes = {}) => {
    try {
      const data: Record<string, string | number | boolean> = { ...initial, ...project(extra), operation, operationId, outcome,
        elapsedMs: Math.max(0, Math.round(deps.now() - started)) }
      deps.withSentryMain(Sentry => {
        if (outcome === 'failed') Sentry.logger.error('radius.space.lifecycle', data)
        else Sentry.logger.info('radius.space.lifecycle', data)
        Sentry.addBreadcrumb({ category: 'space-lifecycle', message: operation,
          level: outcome === 'failed' ? 'error' : 'info', data })
        const key = `${operation}:${data.stage ?? 'operation'}`
        if (outcome === 'failed' && !reportedFailures.has(key)) {
          Sentry.captureMessage('Space lifecycle operation failed', {
            level: 'error', fingerprint: ['space-lifecycle', operation, String(data.stage ?? 'operation')],
            tags: {
              component: 'space-lifecycle',
              operation,
              ...(typeof data.attachRefusal === 'string' ? { attachRefusal: data.attachRefusal } : {}),
              ...(typeof data.failureReason === 'string' ? { failureReason: data.failureReason } : {}),
            },
            extra: data,
          })
          reportedFailures.add(key)
        }
      })
    } catch { /* Diagnostics must never change Space ownership or readiness. */ }
  }
  emit('started')
  return { finish(outcome, extra) {
    if (finished) return
    finished = true
    emit(outcome, extra)
  } }
}
