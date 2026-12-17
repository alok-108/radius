import type {
  BrowserImportSource,
  BrowserShellProfileImportStores,
} from '@shared/profiles/contracts'
import {
  buildBrowserImportTelemetryAttributes,
  logBrowserImportFailure,
  logBrowserImportStage,
  type BrowserImportTelemetryAttributes,
  type BrowserImportTelemetryStage,
} from '@shared/observability/browser-import-sentry-adapter-core'

import { withSentryMain } from './sentry-runtime'
import {
  logBrowserImportFlowEvent,
  logSettingsImportStep,
  settingsImportFailureError,
  settingsImportStepData,
  type BrowserImportFlowStage,
  type BrowserImportFlowOutcome,
  type BrowserImportFlowAttributes,
  type SettingsImportStepAttributes,
} from '@shared/observability/browser-import-flow-telemetry'
import { captureTelemetryError } from '@shared/observability/sentry-telemetry-adapter-core'

const defaultDeps = { withSentryMain }
export type BrowserImportFlowEventDeps = typeof defaultDeps

export function captureBrowserImportFlowEvent(
  stage: BrowserImportFlowStage,
  outcome: BrowserImportFlowOutcome,
  attributes?: BrowserImportFlowAttributes,
  error?: unknown,
  deps: BrowserImportFlowEventDeps = defaultDeps,
): void {
  // Observability must not interrupt consent, discovery, or worker cleanup.
  try {
    if (error !== null && (typeof error === 'object' || typeof error === 'function')) {
      if (reportedErrors.has(error)) return
      reportedErrors.add(error)
    }
    deps.withSentryMain((sentry) => logBrowserImportFlowEvent(sentry, stage, outcome, attributes))
  } catch { /* Best-effort telemetry. */ }
}

const reportedErrors = new WeakSet<object>()

export function captureSettingsImportStep(attributes: SettingsImportStepAttributes): void {
  try {
    withSentryMain((sentry) => logSettingsImportStep(sentry, attributes))
  } catch { /* Best-effort telemetry. */ }
}

/** The one place a Settings import's error leaves the process, and only as
 * `settingsImportFailureError` rebuilds it: no paths and no imported content. */
export function captureSettingsImportFailure(
  attributes: SettingsImportStepAttributes,
  error: unknown,
  sensitivePaths: readonly string[] = [],
): void {
  try {
    if (error !== null && (typeof error === 'object' || typeof error === 'function')) {
      if (reportedErrors.has(error)) return
      reportedErrors.add(error)
    }
    withSentryMain((sentry) => captureTelemetryError(
      sentry,
      'browser-import',
      'browser_import.settings.step.failed',
      settingsImportStepData({ ...attributes, outcome: 'failed' }),
      settingsImportFailureError(error, sensitivePaths),
    ))
  } catch { /* Best-effort telemetry. */ }
}

export function captureBrowserImportStage(
  sourceBrowser: BrowserImportSource,
  stage: BrowserImportTelemetryStage,
  stores: BrowserShellProfileImportStores,
  attributes?: BrowserImportTelemetryAttributes,
): void {
  withSentryMain((Sentry) => {
    logBrowserImportStage(
      Sentry,
      sourceBrowser,
      stage,
      buildBrowserImportTelemetryAttributes(sourceBrowser, stores, attributes),
    )
  })
}

export function captureBrowserImportFailure(
  sourceBrowser: BrowserImportSource,
  stage: BrowserImportTelemetryStage,
  stores: BrowserShellProfileImportStores,
  error: unknown,
  options: {
    attributes?: BrowserImportTelemetryAttributes
    sensitivePaths?: readonly string[]
  } = {},
): void {
  if (error !== null && (typeof error === 'object' || typeof error === 'function')) {
    if (reportedErrors.has(error)) return
    reportedErrors.add(error)
  }

  withSentryMain((Sentry) => {
    logBrowserImportFailure(
      Sentry,
      sourceBrowser,
      stage,
      error,
      buildBrowserImportTelemetryAttributes(sourceBrowser, stores, options.attributes),
      options.sensitivePaths,
    )
  })
}

export type { BrowserImportTelemetryStage }
