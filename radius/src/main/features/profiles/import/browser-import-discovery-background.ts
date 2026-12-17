import { existsSync } from 'node:fs'
import path from 'node:path'
import { Worker } from 'node:worker_threads'

import { utilityProcess } from 'electron'

import type { DiscoverBrowserImportsResult } from '@shared/profiles/contracts'
import { captureBrowserImportFlowEvent } from '@main/lib/observability/browser-import-sentry-adapter'

import { discoveryScopeArgs, type DiscoveryScope } from './browser-import-discovery-scope.ts'
import type { BrowserImportDiscoveryWorkerMessage } from './browser-import-discovery-worker.ts'

// Discovery's own subprocess probes are individually time-bounded, so a
// healthy scan always terminates well under this; the ceiling only guards
// against a wedged utility process.
const DISCOVERY_WORKER_TIMEOUT_MS = 60_000

type InFlightScans = Map<string, Promise<DiscoverBrowserImportsResult>>

const inFlightDiscovery: InFlightScans = new Map()
const inFlightGrantedDiscovery: InFlightScans = new Map()

const defaultDeps = {
  Worker,
  captureBrowserImportFlowEvent,
  discoveryWorkerEntryPath,
  forkUtilityProcess: (...args: Parameters<typeof utilityProcess.fork>) => utilityProcess.fork(...args),
}

/** What a scan starts and reports to outside this file. The app uses the defaults; a test passes its own. */
export type BrowserImportDiscoveryDeps = typeof defaultDeps

/**
 * Runs `discoverBrowserImports()` in a utility process so its synchronous
 * filesystem sweep and execFileSync probes (sqlite3, osascript, python) never
 * block the main-process event loop. Pass a scope when the caller already
 * knows what it wants; without one every source is scanned in full, as the
 * import wizard's picker needs. Concurrent callers asking for the same scope
 * share one scan; results are not cached beyond the in-flight call.
 */
export function discoverBrowserImportsInBackground(
  scope?: DiscoveryScope,
  deps: BrowserImportDiscoveryDeps = defaultDeps,
): Promise<DiscoverBrowserImportsResult> {
  return sharedScan(inFlightDiscovery, false, scope, deps)
}

/** Keep the picker's process-wide security scope, without running on the UI thread. */
export function discoverBrowserImportsWithGrantedAccess(
  scope?: DiscoveryScope,
  deps: BrowserImportDiscoveryDeps = defaultDeps,
): Promise<DiscoverBrowserImportsResult> {
  // Never reuse an unprivileged prewarm scan that started before the grant.
  return sharedScan(inFlightGrantedDiscovery, true, scope, deps)
}

function sharedScan(
  inFlight: InFlightScans,
  preserveProcessAccess: boolean,
  scope: DiscoveryScope | undefined,
  deps: BrowserImportDiscoveryDeps,
): Promise<DiscoverBrowserImportsResult> {
  const scopeArgs = discoveryScopeArgs(scope)
  const key = scopeArgs.join(' ')
  const existing = inFlight.get(key)
  if (existing) return existing
  const scan = runDiscoveryWorker(preserveProcessAccess, scopeArgs, deps).finally(() => {
    inFlight.delete(key)
  })
  inFlight.set(key, scan)
  return scan
}

function discoveryWorkerEntryPath(): string {
  // The worker entry is emitted next to the main bundle (`out/main`). When
  // this module is code-split, `__dirname` is `out/main/chunks`, so probe the
  // parent directory too.
  const candidates = [
    path.join(__dirname, 'browser-import-discovery-worker.js'),
    path.join(__dirname, '..', 'browser-import-discovery-worker.js'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return candidates[0]
}

function runDiscoveryWorker(
  preserveProcessAccess: boolean,
  scopeArgs: string[],
  deps: BrowserImportDiscoveryDeps,
): Promise<DiscoverBrowserImportsResult> {
  const { Worker, captureBrowserImportFlowEvent, discoveryWorkerEntryPath, forkUtilityProcess } = deps
  const startedAt = Date.now()
  const accessMode = preserveProcessAccess ? 'granted' : 'initial'
  captureBrowserImportFlowEvent('discovery', 'started', { accessMode })
  let worker: ReturnType<typeof utilityProcess.fork> | Worker
  try {
    worker = preserveProcessAccess
      ? new Worker(discoveryWorkerEntryPath(), { argv: scopeArgs })
      : forkUtilityProcess(discoveryWorkerEntryPath(), scopeArgs, {
          serviceName: 'browser-import-discovery',
        })
  } catch (error) {
    captureBrowserImportFlowEvent('discovery', 'spawn-failed', { accessMode, elapsedMs: Date.now() - startedAt }, error)
    // Discovery must never fall back to blocking the main event loop. The
    // caller can surface a retry when the worker is unavailable.
    return Promise.reject(error)
  }

  const stopWorker = () => {
    if (worker instanceof Worker) void worker.terminate().catch(() => {})
    else worker.kill()
  }

  return new Promise<DiscoverBrowserImportsResult>((resolve, reject) => {
    let settled = false
    const settle = (finish: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      finish()
    }
    const timer = setTimeout(() => {
      settle(() => {
        const error = new Error(`Browser import discovery timed out after ${DISCOVERY_WORKER_TIMEOUT_MS}ms.`)
        captureBrowserImportFlowEvent('discovery', 'timed-out', { accessMode, elapsedMs: Date.now() - startedAt }, error)
        stopWorker()
        reject(error)
      })
    }, DISCOVERY_WORKER_TIMEOUT_MS)

    worker.once('message', (message: BrowserImportDiscoveryWorkerMessage) => {
      settle(() => {
        stopWorker()
        if (message.ok) {
          captureBrowserImportFlowEvent('discovery', 'completed', {
            accessMode, elapsedMs: Date.now() - startedAt,
            profileCount: message.result.profiles.length,
            warningCount: message.result.warnings.length,
            accessRequired: message.result.warnings.some(warning => warning.startsWith('macos_chrome_data_access_required:')),
          })
          resolve(message.result)
        } else {
          const error = new Error(message.error)
          captureBrowserImportFlowEvent('discovery', 'worker-failed', { accessMode, elapsedMs: Date.now() - startedAt }, error)
          reject(error)
        }
      })
    })
    const onExit = (code: number) => {
      // A result posted just before the worker died may already be queued
      // behind this event; let it dispatch first before failing the scan.
      setImmediate(() => {
        settle(() => {
          const error = new Error(`Browser import discovery worker exited with code ${code} before returning a result.`)
          captureBrowserImportFlowEvent('discovery', 'exited', { accessMode, exitCode: code, elapsedMs: Date.now() - startedAt }, error)
          reject(error)
        })
      })
    }
    if (worker instanceof Worker) {
      worker.once('error', (error) => {
        settle(() => {
          captureBrowserImportFlowEvent('discovery', 'worker-failed', { accessMode, elapsedMs: Date.now() - startedAt }, error)
          stopWorker()
          reject(error)
        })
      })
      worker.once('exit', onExit)
    } else {
      worker.once('exit', onExit)
    }
  })
}
