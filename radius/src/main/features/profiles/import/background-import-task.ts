import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { ChromiumImportSource } from '@shared/profiles/import-sources'
import type { ImportContext } from '@main/features/settings/import-data/context'
import type { ImportBatch, ImportStore } from '@main/features/settings/import-data/models'
import type { SourceFaviconMaps } from './lib/source-favicon-maps'
import type { DiscoveredBrowserImportProfile } from '@shared/profiles/contracts'

export type ImportReadTask =
  | { kind: 'chromium'; source: ChromiumImportSource; profilePath: string; store: ImportStore }
  | { kind: 'favicons'; profilePath: string; arcUserDataPath?: string }
  | { kind: 'dia-favicons'; profilePath: string; userDataPath?: string; tabs: Array<{ url: string; sourceId?: string }> }
  | { kind: 'chromium-session'; profile: DiscoveredBrowserImportProfile }

export type ImportReadResult<T extends ImportReadTask> = T extends { kind: 'chromium' }
  ? { batch: ImportBatch; skipped: number; unsupported?: number }
  : T extends { kind: 'chromium-session' } ? DiscoveredBrowserImportProfile
  : T extends { kind: 'dia-favicons' } ? Array<string | null>
  : { maps: SourceFaviconMaps; arc: Map<string, string> }

const defaultDeps = {
  /** Where the main bundle, and the reader worker beside it, was built. */
  bundleDirectory: () => __dirname,
}

/** What the reader needs from the build. The app uses the default; a test passes its own. */
export type BackgroundImportDeps = typeof defaultDeps

/** Source reads must never fall back to synchronous execution on AppKit's
 * thread. Workers share process-wide security-scoped folder grants. */
export function readImportInBackground<T extends ImportReadTask>(
  task: T,
  context?: Pick<ImportContext, 'key'>,
  deps: BackgroundImportDeps = defaultDeps,
): Promise<ImportReadResult<T>> {
  const bundleDirectory = deps.bundleDirectory()
  const candidates = [join(bundleDirectory, 'browser-import-read-worker.js'), join(bundleDirectory, '..', 'browser-import-read-worker.js')]
  const entry = candidates.find(existsSync)
  if (!entry) return Promise.reject(new Error('The browser import reader is unavailable.'))
  return new Promise((resolve, reject) => {
    const worker = new Worker(entry, { workerData: task })
    let settled = false
    const finish = (error?: Error, result?: ImportReadResult<T>) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      void worker.terminate().catch(() => {})
      if (error) reject(error)
      else resolve(result as ImportReadResult<T>)
    }
    // Bounded worker lifetime, including any user-controlled Keychain prompt.
    const timer = setTimeout(() => finish(new Error('Browser import preparation timed out.')), 300_000)
    worker.on('message', async message => {
      if (settled) return
      if (message.kind === 'key' && (task.kind === 'chromium' || task.kind === 'chromium-session')) {
        if (!context) { finish(new Error('Source access was not granted.')); return }
        try {
          const source = task.kind === 'chromium' ? task.source : task.profile.browser
          if (source !== 'chrome' && source !== 'brave' && task.kind === 'chromium-session') {
            finish(new Error('Unsupported encrypted session source.')); return
          }
          const key = await context.key(source as ChromiumImportSource)
          if (!settled) worker.postMessage({ kind: 'key', key })
        } catch { if (!settled) worker.postMessage({ kind: 'key-error' }) }
      } else if (message.kind === 'result') finish(undefined, message.result)
      else if (message.kind === 'error') finish(new Error('The selected browser data could not be read.'))
    })
    worker.once('error', () => finish(new Error('The browser import reader stopped unexpectedly.')))
    worker.once('exit', () => { if (!settled) finish(new Error('The browser import reader exited before completing.')) })
  })
}
