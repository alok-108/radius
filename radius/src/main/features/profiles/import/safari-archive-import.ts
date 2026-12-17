// Safari export/direct semantics adapted from Ardia (Apache-2.0), Copyright 2026 Mantra Patel.
// Pinned source: 7680d16979b3df05ea568933516e5fe4bfdcd540. No GPL engine code used.
import { session } from 'electron'
import type { BrowserImportSurface, BrowserImportWarningDetail, BrowserShellProfileImportStores, BrowserShellProfileRecord } from '@shared/profiles/contracts'
import { importPasswordEntriesToProfile } from './browser-secret-import'
import { captureBrowserImportFailure, captureBrowserImportStage } from '@main/lib/observability/browser-import-sentry-adapter'
import { readSafariExport } from './safari-import-export'
import { readSafariDirectProfile } from './safari-reader'
import type { SafariImportData } from './safari-import-model'
import { isSafariNativeStoreWriter, writeSafariSessionStores } from './safari-import-writer'

// Bookmarks.html / History.json / Passwords.csv are parsed in safari-import-export
// via parseBookmarksHtml / parseHistoryJson / parsePasswordsCsv, including named files.
// The old "Imported From Safari" wrapper is deliberately not synthesized.
// importBookmarks / importHistory / flushProfileStores remain native-session operations.
export type SafariArchiveImportResult = {
  imported: BrowserImportSurface[]
  counts: Partial<Record<BrowserImportSurface, number>>
  warnings: string[]
  warningDetails?: BrowserImportWarningDetail[]
}

const defaultDeps = {
  captureBrowserImportFailure,
  captureBrowserImportStage,
  importPasswordEntriesToProfile,
  readSafariDirectProfile,
  readSafariExport,
  session,
}

/** What a Safari import reads, writes and reports outside this file. The app uses the defaults; a test passes its own. */
export type SafariArchiveImportDeps = typeof defaultDeps

async function applySafariData(options: {
  data: SafariImportData
  profile: BrowserShellProfileRecord
  stores: BrowserShellProfileImportStores
  sourceProfileId?: string
  direct: boolean
}, deps: SafariArchiveImportDeps): Promise<SafariArchiveImportResult> {
  const { captureBrowserImportFailure, captureBrowserImportStage, importPasswordEntriesToProfile, session } = deps
  const { data, stores } = options
  const warnings = data.warnings.map(warning => warning.message)
  let selectedProfiles = data.profiles
  if (options.sourceProfileId !== undefined) {
    selectedProfiles = data.profiles.filter(profile => profile.sourceId === options.sourceProfileId)
    if (!selectedProfiles.length) warnings.push('Selected Safari source profile was not found; no other profile was substituted.')
  } else if (data.profiles.length > 1) {
    selectedProfiles = []
    warnings.push('Safari export contains multiple source profiles; choose a sourceProfileId before importing profile-scoped data. Profiles were not merged by name.')
  }
  const bookmarks = [...data.bookmarks, ...selectedProfiles.flatMap(profile => profile.bookmarks)]
  const history = selectedProfiles.flatMap(profile => profile.history)
  const passwords = [...data.passwords, ...selectedProfiles.flatMap(profile => profile.passwords ?? [])]
  const result: SafariArchiveImportResult = { imported: [], counts: {}, warnings, warningDetails: data.warnings.map(warning => ({ sourceBrowser: 'safari', surface: warning.kind, reason: warning.message, count: warning.count })) }
  try {
    const browserSession: unknown = session.fromPartition(options.profile.partition)
    if (!isSafariNativeStoreWriter(browserSession)) throw new Error('Safari destination session exposes invalid native writer capabilities.')
    const written = await writeSafariSessionStores({
      writer: browserSession,
      bookmarks: stores.bookmarks ? bookmarks : undefined,
      history: stores.history ? history : undefined,
    })
    result.imported.push(...written.imported)
    Object.assign(result.counts, written.counts)
    warnings.push(...written.warnings)
  } catch (error) {
    captureBrowserImportFailure('safari', 'profile-stores-flush', stores, error)
    if (stores.bookmarks) result.counts.bookmarks = 0
    if (stores.history) result.counts.history = 0
    warnings.push('The Safari destination profile session could not be opened.')
  }
  if (!options.direct && stores.passwords) {
    captureBrowserImportStage('safari', 'passwords-import', stores, { itemCount: passwords.length })
    try {
      const reply = await importPasswordEntriesToProfile(options.profile, passwords)
      const count = reply.importedCount
      const validCount = Number.isSafeInteger(count) && count >= 0 && count <= passwords.length
      result.counts.passwords = validCount ? count : 0
      if (!validCount || count < passwords.length) warnings.push('The Safari password writer did not acknowledge every requested entry; no missing count was inferred.')
      if (result.counts.passwords > 0) result.imported.push('passwords')
      warnings.push(...reply.warnings)
      if (reply.skippedCount > 0) warnings.push(`${reply.skippedCount} Safari passwords were skipped by the native password writer.`)
    } catch (error) {
      captureBrowserImportFailure('safari', 'passwords-import', stores, error)
      result.counts.passwords = 0
      warnings.push('Safari password writing failed; no successful count was acknowledged.')
    } finally {
      // Strings cannot be securely wiped in JS; release references promptly, never persist them.
      data.passwords.length = 0
      passwords.length = 0
      for (const source of data.profiles) if (source.passwords) source.passwords.length = 0
    }
  }
  if (stores.creditCards) result.counts.creditCards = 0
  return result
}

export async function importSafariArchiveToProfile(options: {
  archivePath: string
  profile: BrowserShellProfileRecord
  stores: BrowserShellProfileImportStores
  sourceProfileId?: string
}, deps: SafariArchiveImportDeps = defaultDeps): Promise<SafariArchiveImportResult> {
  const { captureBrowserImportFailure, captureBrowserImportStage, readSafariExport } = deps
  captureBrowserImportStage('safari', 'archive-read', options.stores)
  try {
    const data = readSafariExport({ sourcePath: options.archivePath, stores: options.stores })
    return await applySafariData({ ...options, data, direct: false }, deps)
  } catch (error) {
    captureBrowserImportFailure('safari', 'archive-read', options.stores, error, { sensitivePaths: [options.archivePath] })
    throw error
  }
}

/** Applies bookmarks/history only. Caller owns tab restoration and separate cookie consent. */
export async function importSafariDirectToProfile(options: {
  sourceProfilePath: string
  profile: BrowserShellProfileRecord
  stores: BrowserShellProfileImportStores
}, deps: SafariArchiveImportDeps = defaultDeps): Promise<SafariArchiveImportResult> {
  const { readSafariDirectProfile } = deps
  const data = readSafariDirectProfile(options)
  return applySafariData({ ...options, data, direct: true }, deps)
}
