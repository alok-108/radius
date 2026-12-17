import { app } from 'electron'
import { normalizeBrowserTelemetryProvider, normalizeBrowserTelemetryTool } from '@inspector/contracts'
import type { BrowserTelemetryEvent, BrowserTelemetryProperties } from '@inspector/contracts'
import type { RadiusAgentHostBrowserHarnessContext } from '@shared/agent-runtime/agent-host-contracts'
import { getRadiusBrowserBuildMetadata } from '@main/lib/build-metadata'
import { captureBrowserProductAnalyticsEvent } from '@main/lib/product-analytics'
import { withSentryMain } from '@main/lib/observability/sentry-runtime'
import { browserHarnessLeaseProvider } from '../rpc/browser-harness-control-lease.ts'
import { traceBrowserTool, type BrowserToolTelemetryMetadata } from './scope.ts'

const defaultDeps = {
  browserHarnessLeaseProvider,
  captureBrowserProductAnalyticsEvent,
  getRadiusBrowserBuildMetadata,
  withSentryMain,
}

/** What the adapter calls outside this file. The app uses the defaults; a test passes its own. */
export type BrowserToolTelemetryDeps = typeof defaultDeps

export function observeBrowserTool<T>(method: string, context: RadiusAgentHostBrowserHarnessContext | undefined,
  input: unknown, run: (admitted: () => void) => Promise<T>, deps: BrowserToolTelemetryDeps = defaultDeps): Promise<T> {
  const {
    browserHarnessLeaseProvider,
    captureBrowserProductAnalyticsEvent,
    getRadiusBrowserBuildMetadata,
    withSentryMain,
  } = deps

  function capture(event: BrowserTelemetryEvent, properties: BrowserTelemetryProperties): void {
    // Keep these sinks independent; neither is on the tool's critical path.
    try { captureBrowserProductAnalyticsEvent(event, properties) } catch { /* best effort */ }
    if (event === 'radius_browser_tool_started') return
    try {
      withSentryMain(Sentry => {
        const tags = {
          component: 'browser-harness', tool: properties.tool, operation: properties.tool,
          provider: properties.provider, error_category: properties.error_category ?? 'cancelled',
          outcome: properties.outcome ?? 'blocked',
        }
        Sentry.logger.info(event, { ...properties, ...tags })
        if (properties.error_category === 'unexpected' || properties.error_category === 'transport') {
          // A fixed message/category groups faults without leaking error text,
          // user code, selectors, arguments, URLs, or credentials into issues.
          Sentry.captureMessage('Browser harness fault', {
            level: 'error', tags, extra: { ...properties },
            fingerprint: ['browser-harness', properties.tool, properties.error_category],
          })
        }
      })
    } catch { /* Diagnostics must not alter the result or exception. */ }
  }

  // Metadata lookup is diagnostic work too. A corrupt package manifest or an
  // opaque input must not prevent the browser tool from executing.
  let dimensions: BrowserToolTelemetryMetadata = {
    tool: normalizeBrowserTelemetryTool(method), provider: 'unknown', app_version: 'unknown', build_sha: 'unknown',
    release_channel: 'unknown', environment: process.env.INSPECTOR_AGENT_HARNESS === '1' ? 'eval' : app.isPackaged ? 'production' : 'development',
    timeout_ms: 30_000, unresolved_after_ms: 90_000,
  }
  try {
    const metadata = getRadiusBrowserBuildMetadata()
    const rawTimeout = input && typeof input === 'object' ? Object.getOwnPropertyDescriptor(input, 'timeoutMs')?.value : undefined
    const timeoutMs = typeof rawTimeout === 'number' && Number.isFinite(rawTimeout)
      ? Math.max(1_000, Math.min(30_000, Math.round(rawTimeout))) : 30_000
    dimensions = {
      ...dimensions,
      tool: normalizeBrowserTelemetryTool(method), provider: normalizeBrowserTelemetryProvider(browserHarnessLeaseProvider(context?.controlLease)),
      app_version: app.getVersion(), build_sha: metadata.source?.commitSha ?? 'unknown',
      // The backend rejects an event whose channel is outside its own copy of this list, so newer
      // channels (wrecking-ball) stay 'unknown' here until it accepts them. app_version still names them.
      release_channel: ['stable', 'nightly', 'beta', 'dev'].includes(metadata.releaseChannel) ? metadata.releaseChannel as BrowserTelemetryProperties['release_channel'] : 'unknown',
      environment: process.env.INSPECTOR_AGENT_HARNESS === '1' ? 'eval' : app.isPackaged ? 'production' : 'development',
      timeout_ms: timeoutMs,
      // Setup, bounded verification extensions, grace, and post-action evidence
      // can exceed timeoutMs. This conservative alert threshold is not authority.
      unresolved_after_ms: timeoutMs + 60_000,
    }
  } catch { /* use safe unknown dimensions */ }
  return traceBrowserTool(dimensions, capture, run)
}
