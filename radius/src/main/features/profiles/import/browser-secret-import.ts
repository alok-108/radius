import { isChromiumImportSource } from '@shared/profiles/import-sources'
import { ImportContext } from '@main/features/settings/import-data/context'
import { ChromiumImportReader } from '@main/features/settings/import-data/chromium-reader'
import { ChromiumDestinationWriter } from '@main/features/settings/import-data/writer'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { app, session } from 'electron'
import {
  extractBrowserProfiles,
  extractChromiumCookiesFromProfile,
  parseFirefoxCookieRows,
  type ExtractableBrowser,
  type ExtractedCookie,
  type ExtractedCookiePartitionKey,
  type ProfileExtractorWarning,
} from '@inspector/profile-extractor'

import type {
  BrowserImportSource,
  BrowserImportSurface,
  BrowserImportWarningDetail,
  BrowserShellProfileImportStores,
  BrowserShellProfileRecord,
} from '@shared/profiles/contracts'

import {
  decryptChromiumValue,
  deriveChromiumMacSecret,
} from './chromium-secret-codec'
import { getChromiumSafeStoragePassword } from './chromium-safe-storage'
import { querySqliteSnapshot } from './browser-sqlite'

type ImportedCookie = {
  name: string
  value: string
  host: string
  path: string
  secure: boolean
  httpOnly: boolean
  hasExpire: boolean
  persistent: boolean
  sameSite?: CookieSameSite
  partitionKey?: CookiePartitionKey
  expiresUnixSeconds?: number
  createdAt?: number
  lastAccessedAt?: number
}

type CookieSameSite = 'unspecified' | 'no_restriction' | 'lax' | 'strict'
type CookiePartitionKey = ExtractedCookiePartitionKey

export type ImportedPasswordEntry = {
  origin: string
  username: string
  password: string
}

type CookieSetDetails = {
  url: string
  name: string
  value: string
  domain?: string
  path?: string
  secure?: boolean
  httpOnly?: boolean
  expirationDate?: number
  creationDate: number
  lastAccessDate: number
  sameSite?: CookieSameSite
  partitionKey?: CookiePartitionKey
}

type CookieImportSession = {
  cookies: {
    set: (details: CookieSetDetails) => Promise<void>
    flushStore?: () => Promise<void>
  }
}

type PasswordImportSession = {
  preparePasswordStoreForImport?: () => Promise<ElectronImportResult>
  importPasswords?: (
    entries: ImportedPasswordEntry[],
    options?: { conflictPolicy?: PasswordConflictPolicy },
  ) => void | ElectronImportResult | Promise<void | ElectronImportResult>
  getStoragePath?: () => string | null
  storagePath?: string | null
  flushStorageData?: () => void
}

type BrowserProfileDataImportSession = PasswordImportSession & {
  importBrowserProfileData?: (options: {
    browserProfilePath?: string
    sourcePath?: string
    safariArchivePath?: string
    sourceBrowser?: string
    allowKeychainPrompt?: boolean
    importOptions?: {
      bookmarks?: boolean
      history?: boolean
      favicons?: boolean
      cookies?: boolean
      passwords?: boolean
      creditCards?: boolean
    }
    conflictPolicy?: PasswordConflictPolicy
    flushProfileStores?: boolean
  }) => Promise<ElectronImportResult>
}

export type SecretImportResult = {
  importedCount: number
  skippedCount: number
  warnings: string[]
  warningDetails?: BrowserImportWarningDetail[]
}

export type BrowserSecretImportResult = {
  imported: BrowserImportSurface[]
  counts: Partial<Record<BrowserImportSurface, number>>
  skipped: Partial<Record<BrowserImportSurface, number>>
  /** The part of `skipped` that is by design: already here, or a kind Radius never stores. */
  skippedByDesign?: Partial<Record<BrowserImportSurface, number>>
  warnings: string[]
  /** Entries of `warnings` that report only by-design skips. */
  expectedWarnings?: string[]
  warningDetails?: BrowserImportWarningDetail[]
}

type PasswordConflictPolicy = 'skip' | 'replace' | 'keepBoth'

type ElectronImportResult = {
  success: boolean
  imported: string[]
  counts: Record<string, number>
  skipped: Array<{
    surface: string
    reason: string
    count?: number
  }>
  warnings: string[]
}

type SecretAccessResult = {
  availableSources: BrowserImportSource[]
  warnings: string[]
}

const SECRET_IMPORT_SURFACES = ['cookies', 'passwords', 'creditCards'] as const
const CHROMIUM_PASSWORD_STORE_NAMES = ['Login Data For Account', 'Login Data'] as const
const PASSWORD_IMPORT_CHUNK_SIZE = 250
// A lost network-service callback must not leave the native import wizard open
// indefinitely. This bounds each cookie write/flush, not the whole import.
const COOKIE_STORE_OPERATION_TIMEOUT_MS = 15_000
const GOOGLE_AUTH_COOKIE_NAMES = new Set(['SID', 'SSID', 'HSID', 'SIDCC', 'SAPISID', 'APISID', 'LSID', 'NID', 'OTZ'])
const GOOGLE_BROWSER_BOUND_COOKIE_NAMES = new Set(['__Host-GAPS', '__Host-1PLSID', '__Host-3PLSID'])

const defaultDeps = {
  ChromiumDestinationWriter,
  ChromiumImportReader,
  ImportContext,
  app,
  extractBrowserProfiles,
  extractChromiumCookiesFromProfile,
  getChromiumSafeStoragePassword,
  querySqliteSnapshot,
  session,
}

/** What a secret import reads from the source and writes to the destination. The app uses the defaults; a test passes its own. */
export type BrowserSecretImportDeps = typeof defaultDeps

function chromiumSameSiteToElectron(value: number | undefined): CookieSameSite | undefined {
  if (value === undefined) return undefined

  if (value === -1) return 'unspecified'
  if (value === 0) return 'no_restriction'
  if (value === 1) return 'lax'
  if (value === 2) return 'strict'
  return undefined
}

function cookiePartitionKeyIdentity(partitionKey: CookiePartitionKey | undefined): string {
  if (!partitionKey) return ''
  if (typeof partitionKey === 'string') return partitionKey
  return [
    partitionKey.topLevelSite,
    partitionKey.hasCrossSiteAncestor === undefined ? '' : String(partitionKey.hasCrossSiteAncestor),
  ].join('\0')
}

function isChromiumSecretSource(source: BrowserImportSource): source is Extract<BrowserImportSource, 'arc' | 'dia' | 'chrome' | 'brave'> {
  return source === 'arc' || source === 'dia' || source === 'chrome' || source === 'brave'
}

function chromiumCookieDbPath(profilePath: string): string | null {
  const networkCookies = join(profilePath, 'Network', 'Cookies')
  if (existsSync(networkCookies)) return networkCookies
  const legacyCookies = join(profilePath, 'Cookies')
  return existsSync(legacyCookies) ? legacyCookies : null
}

function chromiumPasswordDbPaths(profilePath: string): string[] {
  return CHROMIUM_PASSWORD_STORE_NAMES
    .map((name) => join(profilePath, name))
    .filter((path) => existsSync(path))
}

function chromiumCreditCardCount(profilePath: string): number {
  const webDataPath = join(profilePath, 'Web Data')
  if (!existsSync(webDataPath)) return 0

  try {
    const rows = querySqliteSnapshot(webDataPath, `
      SELECT COUNT(*) AS count
      FROM credit_cards
    `)
    return Math.max(0, Number(rows[0]?.count ?? 0) || 0)
  } catch {
    return 0
  }
}

function importResultCount(result: ElectronImportResult | undefined, surface: BrowserImportSurface): number {
  const value = Number(result?.counts?.[surface] ?? 0)
  return Number.isFinite(value) && value > 0 ? value : 0
}

function importResultSkippedCount(result: ElectronImportResult | undefined, surface: BrowserImportSurface): number {
  if (!result?.skipped) return 0
  return result.skipped
    .filter((entry) => entry.surface === surface)
    .reduce((total, entry) => total + Math.max(1, Number(entry.count ?? 1)), 0)
}

function sanitizeImportWarningReason(reason: unknown): string {
  const text = typeof reason === 'string' ? reason.trim() : ''
  return text.length > 0 ? text.slice(0, 160) : 'skipped by the browser import API'
}

function importResultWarningDetails(
  result: ElectronImportResult | undefined,
  surface: BrowserImportSurface,
): BrowserImportWarningDetail[] {
  if (!result?.skipped) return []
  return result.skipped
    .filter((entry) => entry.surface === surface)
    .map((entry) => ({
      surface,
      reason: sanitizeImportWarningReason(entry.reason),
      count: Math.max(1, Number(entry.count ?? 1)),
    }))
}

function normalizeElectronSecretImportResult(
  result: ElectronImportResult,
  requestedSurfaces: readonly (typeof SECRET_IMPORT_SURFACES)[number][],
): BrowserSecretImportResult {
  const imported: BrowserImportSurface[] = []
  const counts: Partial<Record<BrowserImportSurface, number>> = {}
  const skipped: Partial<Record<BrowserImportSurface, number>> = {}
  const warnings = Array.isArray(result.warnings) ? [...result.warnings] : []
  const warningDetails: BrowserImportWarningDetail[] = []

  for (const surface of requestedSurfaces) {
    const importedCount = importResultCount(result, surface)
    const skippedCount = importResultSkippedCount(result, surface)
    counts[surface] = importedCount
    if (skippedCount > 0) skipped[surface] = skippedCount
    warningDetails.push(...importResultWarningDetails(result, surface))
    if (importedCount > 0 || result.imported?.includes(surface)) imported.push(surface)
  }

  if (!result.success && warnings.length === 0) {
    warnings.push('Electron reported that browser secret import did not complete successfully.')
  }

  return {
    imported: [...new Set(imported)],
    counts,
    skipped,
    warnings,
    warningDetails,
  }
}

function mergeSecretImportResult(
  target: BrowserSecretImportResult,
  surface: BrowserImportSurface,
  result: SecretImportResult,
): void {
  target.counts[surface] = result.importedCount
  if (result.importedCount > 0 && !target.imported.includes(surface)) {
    target.imported.push(surface)
  }
  if (result.skippedCount > 0) {
    target.skipped[surface] = result.skippedCount
    const warningDetails = result.warningDetails?.length
      ? result.warningDetails
      : [{
          surface,
          count: result.skippedCount,
          reason: `${surface} were malformed or rejected by the browser store`,
        }]
    target.warningDetails = [...(target.warningDetails ?? []), ...warningDetails]
  }
  target.warnings.push(...result.warnings)
}

async function convertBrowserSecretsToProfile(options: {
  sourceBrowser: BrowserImportSource
  sourceProfilePath: string
  profile: BrowserShellProfileRecord
  stores: Pick<BrowserShellProfileImportStores, 'cookies' | 'passwords' | 'creditCards'>
  warning?: string
}, deps: BrowserSecretImportDeps): Promise<BrowserSecretImportResult> {
  const result: BrowserSecretImportResult = {
    imported: [],
    counts: {},
    skipped: {},
    warnings: options.warning ? [options.warning] : [],
    warningDetails: [],
  }

  if (isChromiumSecretSource(options.sourceBrowser)) {
    if (options.stores.passwords === true) {
      const loginDataPaths = chromiumPasswordDbPaths(options.sourceProfilePath)
      if (loginDataPaths.length > 0) {
        mergeSecretImportResult(
          result,
          'passwords',
          await importChromiumPasswordsToProfile({
            sourceBrowser: options.sourceBrowser,
            loginDataPaths,
            profile: options.profile,
          }),
        )
      } else {
        result.counts.passwords = 0
        result.warnings.push('Chromium password databases were not found for this browser profile.')
      }
    }

    if (options.stores.cookies === true) {
      const cookieDbPath = chromiumCookieDbPath(options.sourceProfilePath)
      if (cookieDbPath) {
        mergeSecretImportResult(
          result,
          'cookies',
          await importCookiesToProfile({
            sourceBrowser: options.sourceBrowser,
            sourceProfilePath: options.sourceProfilePath,
            cookieDbPath,
            profile: options.profile,
          }, deps),
        )
      } else {
        result.counts.cookies = 0
        result.warnings.push('Cookie database was not found for this browser profile.')
      }
    }

    if (options.stores.creditCards === true) {
      const creditCardCount = chromiumCreditCardCount(options.sourceProfilePath)
      result.counts.creditCards = 0
      result.skipped.creditCards = creditCardCount
      result.warnings.push('Credit card migration needs a Radius/Electron autofill-card writer and was skipped in this build.')
      if (creditCardCount > 0) {
        result.warningDetails = [
          ...(result.warningDetails ?? []),
          {
            surface: 'creditCards',
            count: creditCardCount,
            reason: 'destination autofill-card writer is unavailable',
          },
        ]
      }
    }

    return result
  }

  if (options.sourceBrowser === 'safari') {
    if (options.stores.passwords === true) {
      result.warnings.push('Safari password import requires session.importBrowserProfileData() in this Electron build.')
    }
    if (options.stores.creditCards === true) {
      result.counts.creditCards = 0
      result.warnings.push('Safari credit card migration is not supported by the Safari export archive.')
    }
  } else if (options.stores.passwords === true) {
    result.warnings.push(`${options.sourceBrowser} password import needs a converter and was skipped in this build.`)
  }

  return result
}

export async function importBrowserSecretsToProfile(options: {
  sourceBrowser: BrowserImportSource
  sourceProfilePath: string
  profile: BrowserShellProfileRecord
  stores: Pick<BrowserShellProfileImportStores, 'cookies' | 'passwords' | 'creditCards'>
  allowKeychainPrompt?: boolean
  conflictPolicy?: PasswordConflictPolicy
  context?: ImportContext
}, deps: BrowserSecretImportDeps = defaultDeps): Promise<BrowserSecretImportResult> {
  const { ChromiumDestinationWriter, ChromiumImportReader, ImportContext, session } = deps
  const requestedSurfaces = SECRET_IMPORT_SURFACES.filter((surface) => options.stores[surface] === true)
  if (requestedSurfaces.length === 0) {
    return { imported: [], counts: {}, skipped: {}, warnings: [], warningDetails: [] }
  }

  if (isChromiumImportSource(options.sourceBrowser)) {
    if (options.allowKeychainPrompt === false) return { imported: [], counts: {}, skipped: {}, warnings: ['Confirm Bring In to unlock the selected browser data.'] }
    const context = options.context ?? new ImportContext()
    const writer = new ChromiumDestinationWriter(session.fromPartition(options.profile.partition))
    const reader = new ChromiumImportReader(options.sourceBrowser, options.sourceProfilePath, context, true)
    const result: BrowserSecretImportResult = { imported: [], counts: {}, skipped: {}, warnings: [], warningDetails: [] }
    try {
      for (const surface of requestedSurfaces) {
        try {
          const source = await reader.read(surface === 'creditCards' ? 'cards' : surface)
          const saved = await writer.write(source.batch)
          result.counts[surface] = saved.count
          result.skipped[surface] = source.skipped + saved.skipped
          if (saved.count) result.imported.push(surface)
          result.warnings.push(...saved.warnings)
          const byDesign = (source.unsupported ?? 0) + (saved.duplicates ?? 0)
          if (byDesign) (result.skippedByDesign ??= {})[surface] = byDesign
          if (source.skipped) {
            const unread = `Some ${surface} could not be read from the source browser.`
            result.warnings.push(unread)
            // Every unread record was one Radius never stores, such as an app sign-in.
            if (source.unsupported === source.skipped) (result.expectedWarnings ??= []).push(unread)
          }
          const skipped = result.skipped[surface]
          if (skipped) (result.warningDetails ??= []).push({ surface, count: skipped, reason: 'Entries were duplicates, unreadable, or rejected by the destination.' })
        } catch {
          result.warnings.push(`Couldn’t import ${surface}. Allow access to the source browser and try again.`)
        }
      }
      return result
    } finally {
      await writer.close()
      if (!options.context) await context.dispose()
    }
  }
  if (options.sourceBrowser !== 'safari') return convertBrowserSecretsToProfile(options, deps)

  const browserSession: BrowserProfileDataImportSession = session.fromPartition(options.profile.partition)
  if (typeof browserSession.importBrowserProfileData !== 'function') {
    return convertBrowserSecretsToProfile({
      ...options,
      warning: 'This Electron build does not expose session.importBrowserProfileData(); Safari password import was skipped.',
    }, deps)
  }

  const importOptions = {
    bookmarks: false,
    history: false,
    favicons: false,
    cookies: options.stores.cookies === true,
    passwords: options.stores.passwords === true,
    creditCards: options.stores.creditCards === true,
  }

  const sourceOptions = options.sourceBrowser === 'safari'
    ? {
        safariArchivePath: options.sourceProfilePath,
        sourcePath: options.sourceProfilePath,
      }
    : {
        // Chrome, Arc, and Dia all expose passwords from the selected Chromium
        // profile directory; Arc/Dia workspace tabs are mapped separately by Radius.
        browserProfilePath: options.sourceProfilePath,
        sourcePath: options.sourceProfilePath,
      }

  try {
    const result = await browserSession.importBrowserProfileData({
      ...sourceOptions,
      sourceBrowser: options.sourceBrowser,
      allowKeychainPrompt: options.allowKeychainPrompt ?? true,
      conflictPolicy: options.conflictPolicy ?? 'skip',
      importOptions,
      flushProfileStores: true,
    })
    return normalizeElectronSecretImportResult(result, requestedSurfaces)
  } catch (error) {
    return convertBrowserSecretsToProfile({
      ...options,
      warning: error instanceof Error ? error.message : String(error),
    }, deps)
  }
}

export async function prepareBrowserSecretImportAccess(requests: readonly {
  sourceBrowser: BrowserImportSource
  importOptions?: BrowserShellProfileImportStores
}[]): Promise<SecretAccessResult> {
  const availableSources = new Set<BrowserImportSource>()
  const warnings: string[] = []
  const chromiumSources = new Set<Extract<BrowserImportSource, 'arc' | 'dia' | 'chrome' | 'brave'>>()

  for (const request of requests) {
    const wantsSecrets = request.importOptions?.cookies === true ||
      request.importOptions?.passwords === true ||
      request.importOptions?.creditCards === true
    if (!wantsSecrets) continue
    if (isChromiumSecretSource(request.sourceBrowser)) {
      chromiumSources.add(request.sourceBrowser)
    } else {
      availableSources.add(request.sourceBrowser)
    }
  }

  for (const source of chromiumSources) {
    try {
      await getChromiumSafeStoragePassword(source)
      availableSources.add(source)
    } catch (error) {
      warnings.push(error instanceof Error ? error.message : String(error))
    }
  }

  return {
    availableSources: [...availableSources],
    warnings,
  }
}

function profileExtractorBrowser(source: BrowserImportSource): ExtractableBrowser | undefined {
  if (source === 'arc' || source === 'dia' || source === 'chrome') return source
  return undefined
}

function importedCookieFromExtracted(cookie: ExtractedCookie): ImportedCookie {
  const sameSite = chromiumSameSiteToElectron(cookie.sameSite)
  return {
    name: cookie.name,
    value: cookie.value,
    host: cookie.host,
    path: cookie.path || '/',
    secure: cookie.secure === true,
    httpOnly: cookie.httpOnly === true,
    hasExpire: cookie.hasExpire === true,
    persistent: cookie.persistent === true,
    ...(sameSite ? { sameSite } : {}),
    ...(cookie.partitionKey ? { partitionKey: cookie.partitionKey } : {}),
    expiresUnixSeconds: cookie.expiresAt ? Math.floor(cookie.expiresAt / 1000) : undefined,
    createdAt: cookie.createdAt,
    lastAccessedAt: cookie.lastAccessedAt,
  }
}

function readChromiumCookies(
  sourceBrowser: BrowserImportSource,
  sourceProfilePath: string,
  secret: Buffer,
  deps: BrowserSecretImportDeps,
): ImportedCookie[] {
  const { extractChromiumCookiesFromProfile } = deps
  const warnings: ProfileExtractorWarning[] = []
  const cookieSet = extractChromiumCookiesFromProfile({
    profilePath: sourceProfilePath,
    secret,
    browser: profileExtractorBrowser(sourceBrowser),
    warnings,
  })

  if (!cookieSet && warnings.length > 0) {
    throw new Error(warnings.map((warning) => warning.message).join('\n'))
  }

  return (cookieSet?.entries ?? []).map(importedCookieFromExtracted)
}

function readFirefoxCookies(cookieDbPath: string, deps: BrowserSecretImportDeps): { cookies: ImportedCookie[]; skippedCount: number; warnings: string[] } {
  const { querySqliteSnapshot } = deps
  const rows = querySqliteSnapshot(cookieDbPath, `
    SELECT *
    FROM moz_cookies
  `)
  const read = parseFirefoxCookieRows(rows, cookieDbPath)
  const cookies: ImportedCookie[] = read.data.filter(cookie => !cookie.requiresIsolatedDestination).map(cookie => ({
    name: cookie.name, value: cookie.value, host: cookie.host, path: cookie.path,
    secure: cookie.secure === true, httpOnly: cookie.httpOnly === true,
    hasExpire: cookie.hasExpire === true, persistent: cookie.persistent === true,
    ...(cookie.expiresAt !== undefined ? { expiresUnixSeconds: cookie.expiresAt / 1000 } : {}),
    sameSite: cookie.sameSite, createdAt: cookie.createdAt, lastAccessedAt: cookie.lastAccessedAt,
  }))
  return { cookies, skippedCount: rows.length - cookies.length, warnings: read.warnings.map(warning => warning.message) }
}

function readSafariCookies(profilePath: string, deps: BrowserSecretImportDeps): { cookies: ImportedCookie[]; warnings: string[] } {
  const { extractBrowserProfiles } = deps
  const homeDir = dirname(dirname(profilePath))
  const result = extractBrowserProfiles({
    homeDir,
    browsers: ['safari'],
    includeCookies: true,
    includeBookmarks: false,
    includeHistory: false,
    includeDownloadHistory: false,
    includeAutofill: false,
    includePreferences: false,
    includeFavicons: false,
    includeSiteStorage: false,
  })
  const profile = result.profiles[0]
  return {
    cookies: (profile?.cookies?.entries ?? []).map((cookie) => ({
      name: cookie.name,
      value: cookie.value,
      host: cookie.host,
      path: cookie.path,
      secure: cookie.secure === true,
      httpOnly: cookie.httpOnly === true,
      hasExpire: cookie.hasExpire === true,
      persistent: cookie.persistent === true,
      expiresUnixSeconds: cookie.expiresAt ? Math.floor(cookie.expiresAt / 1000) : undefined,
      createdAt: cookie.createdAt,
      lastAccessedAt: cookie.lastAccessedAt,
    })),
    warnings: result.warnings.map((warning) => warning.message),
  }
}

function targetUrlForCookie(cookie: ImportedCookie): string {
  const isHostPrefix = cookie.name.startsWith('__Host-')
  const isSecurePrefix = cookie.name.startsWith('__Secure-')
  const secure = isHostPrefix || isSecurePrefix || cookie.secure
  const host = cookie.host.startsWith('.') ? cookie.host.slice(1) : cookie.host
  const path = isHostPrefix ? '/' : cookie.path || '/'
  try {
    return new URL(path, `${secure ? 'https' : 'http'}://${host}`).toString()
  } catch {
    return `${secure ? 'https' : 'http'}://${host}${path}`
  }
}

function isGoogleCookieHost(host: string): boolean {
  return host.includes('google.') || host.includes('accounts.google') || host.includes('youtube.')
}

function isGoogleAuthCookie(cookie: ImportedCookie): boolean {
  return isGoogleCookieHost(cookie.host) && (
    GOOGLE_AUTH_COOKIE_NAMES.has(cookie.name) ||
    cookie.name.startsWith('__Host-') ||
    cookie.name.startsWith('__Secure-') ||
    cookie.name.startsWith('__Http-')
  )
}

function isBrowserBoundGoogleCookie(cookie: ImportedCookie): boolean {
  return isGoogleCookieHost(cookie.host) && GOOGLE_BROWSER_BOUND_COOKIE_NAMES.has(cookie.name)
}

function normalizedCookiePath(cookie: ImportedCookie): string {
  const rawPath = cookie.name.startsWith('__Host-') ? '/' : cookie.path || '/'
  return rawPath.startsWith('/') ? rawPath : '/'
}

function cookieImportRank(cookie: ImportedCookie): number {
  return (cookie.httpOnly ? 4 : 0) + (cookie.secure ? 2 : 0) + (cookie.persistent ? 1 : 0)
}

function dedupeCookiesForElectron(cookies: ImportedCookie[]): ImportedCookie[] {
  const byKey = new Map<string, ImportedCookie>()

  for (const cookie of cookies) {
    const key = [
      cookie.name,
      cookie.host,
      normalizedCookiePath(cookie),
      cookiePartitionKeyIdentity(cookie.partitionKey),
    ].join('\0')
    const existing = byKey.get(key)
    if (!existing || cookieImportRank(cookie) > cookieImportRank(existing)) {
      byKey.set(key, cookie)
    }
  }

  return [...byKey.values()].sort((left, right) => cookieImportRank(left) - cookieImportRank(right))
}

function toElectronCookie(cookie: ImportedCookie): CookieSetDetails | null {
  const isHostPrefix = cookie.name.startsWith('__Host-')
  const isSecurePrefix = cookie.name.startsWith('__Secure-')
  const isHttpPrefix = cookie.name.startsWith('__Http-')
  const isDomainCookie = cookie.host.startsWith('.')
  const secure = isHostPrefix ||
    isSecurePrefix ||
    isHttpPrefix ||
    isGoogleAuthCookie(cookie) ||
    cookie.sameSite === 'no_restriction' ||
    cookie.secure
  const domain = !isHostPrefix && isDomainCookie ? cookie.host.slice(1) : undefined
  const path = normalizedCookiePath(cookie)
  const sameSite: CookieSetDetails['sameSite'] = cookie.sameSite ?? (secure ? 'no_restriction' : 'lax')

  if (!cookie.name || !cookie.host) return null

  const now = Date.now()
  const timestamp = (milliseconds: number | undefined) =>
    typeof milliseconds === 'number' && Number.isFinite(milliseconds) && milliseconds > 0
      ? Math.min(milliseconds, now) / 1000
      : now / 1000

  return {
    url: targetUrlForCookie({ ...cookie, secure, path }),
    name: cookie.name,
    value: cookie.value,
    ...(domain ? { domain } : {}),
    path,
    secure,
    httpOnly: cookie.httpOnly,
    // Electron leaves omitted access times null. Once the global cookie limit
    // is reached, Chromium's GC asserts on those null times and crashes the
    // network service. Preserve source times and fill missing/invalid values.
    creationDate: timestamp(cookie.createdAt),
    lastAccessDate: timestamp(cookie.lastAccessedAt),
    ...(cookie.expiresUnixSeconds ? { expirationDate: cookie.expiresUnixSeconds } : {}),
    sameSite,
    ...(cookie.partitionKey ? { partitionKey: cookie.partitionKey } : {}),
  }
}

class CookieImportInterruptedError extends Error {}

async function runCookieStoreOperation(operation: () => Promise<void>, deps: BrowserSecretImportDeps): Promise<void> {
  const { app } = deps
  let cleanup = () => {}
  try {
    await new Promise<void>((resolve, reject) => {
      const onProcessGone = (_event: unknown, details: { type: string; serviceName?: string }) => {
        if (details.type === 'Utility' && details.serviceName === 'network.mojom.NetworkService') {
          reject(new CookieImportInterruptedError('Cookie import stopped because the browser network service exited. Please retry the import.'))
        }
      }
      app.on('child-process-gone', onProcessGone)
      const timeout = setTimeout(() => {
        reject(new CookieImportInterruptedError('Cookie import stopped because the browser cookie store did not respond. Please retry the import.'))
      }, COOKIE_STORE_OPERATION_TIMEOUT_MS)
      cleanup = () => {
        clearTimeout(timeout)
        app.removeListener('child-process-gone', onProcessGone)
      }
      // Observe late completion/rejection too, after a crash or timeout wins.
      Promise.resolve().then(operation).then(resolve, reject)
    })
  } finally {
    cleanup()
  }
}

async function setCookiesOnProfile(profile: BrowserShellProfileRecord, cookies: ImportedCookie[], deps: BrowserSecretImportDeps): Promise<SecretImportResult> {
  const { session } = deps
  const browserSession: CookieImportSession = session.fromPartition(profile.partition)
  let importedCount = 0
  let skippedCount = 0

  for (const cookie of dedupeCookiesForElectron(cookies)) {
    if (isBrowserBoundGoogleCookie(cookie)) {
      skippedCount += 1
      continue
    }
    const details = toElectronCookie(cookie)
    if (!details) {
      skippedCount += 1
      continue
    }
    try {
      await runCookieStoreOperation(() => browserSession.cookies.set(details), deps)
      importedCount += 1
    } catch (error) {
      if (error instanceof CookieImportInterruptedError) throw error
      skippedCount += 1
    }
  }

  await runCookieStoreOperation(async () => { await browserSession.cookies.flushStore?.() }, deps)

  return { importedCount, skippedCount, warnings: [] }
}

export async function importCookiesToProfile(options: {
  sourceBrowser: BrowserImportSource
  sourceProfilePath: string
  cookieDbPath: string
  profile: BrowserShellProfileRecord
}, deps: BrowserSecretImportDeps = defaultDeps): Promise<SecretImportResult> {
  const { getChromiumSafeStoragePassword } = deps
  try {
    if (options.sourceBrowser === 'firefox') {
      const read = readFirefoxCookies(options.cookieDbPath, deps)
      const result = await setCookiesOnProfile(options.profile, read.cookies, deps)
      return {
        ...result,
        skippedCount: result.skippedCount + read.skippedCount,
        warnings: read.skippedCount > 0
          ? [...result.warnings, `${read.skippedCount} Firefox cookies were not imported because their container, partition, or record could not be preserved safely.`, ...read.warnings]
          : [...result.warnings, ...read.warnings],
      }
    }
    if (options.sourceBrowser === 'safari') {
      const result = readSafariCookies(options.cookieDbPath, deps)
      const imported = await setCookiesOnProfile(options.profile, result.cookies, deps)
      return {
        ...imported,
        warnings: [...result.warnings, ...imported.warnings],
      }
    }

    const password = await getChromiumSafeStoragePassword(options.sourceBrowser)
    const secret = deriveChromiumMacSecret(password)
    return await setCookiesOnProfile(
      options.profile,
      readChromiumCookies(options.sourceBrowser, options.sourceProfilePath, secret, deps),
      deps,
    )
  } catch (error) {
    // Let the orchestrator mark this profile failed and close the progress
    // screen. Retrying every remaining cookie would repeat the same timeout.
    if (error instanceof CookieImportInterruptedError) throw error
    return {
      importedCount: 0,
      skippedCount: 0,
      warnings: [error instanceof Error ? error.message : String(error)],
    }
  }
}

function readChromiumPasswords(loginDataPath: string, secret: Buffer): ImportedPasswordEntry[] {
  const rows = querySqliteSnapshot(loginDataPath, `
    SELECT origin_url, signon_realm, username_value, hex(password_value) AS password_value_hex, blacklisted_by_user
    FROM logins
  `)

  return rows
    .filter((row) => Number(row.blacklisted_by_user ?? 0) === 0)
    .map((row) => ({
      origin: String(row.origin_url || row.signon_realm || ''),
      username: String(row.username_value ?? ''),
      password: decryptChromiumValue(row.password_value_hex, secret),
    }))
    .filter((entry) => entry.origin.startsWith('http') && entry.username.length > 0 && entry.password.length > 0)
}

function readChromiumPasswordStores(loginDataPaths: readonly string[], secret: Buffer): ImportedPasswordEntry[] {
  return loginDataPaths.flatMap((loginDataPath) => readChromiumPasswords(loginDataPath, secret))
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function sqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

function passwordSignonRealm(origin: string): string | null {
  try {
    return new URL(origin).origin + '/'
  } catch {
    return null
  }
}

function passwordEntryKey(entry: ImportedPasswordEntry): string | null {
  const signonRealm = passwordSignonRealm(entry.origin)
  return signonRealm ? [signonRealm, entry.username].join('\0') : null
}

function dedupePasswordEntriesForElectron(entries: ImportedPasswordEntry[]): ImportedPasswordEntry[] {
  const byKey = new Map<string, ImportedPasswordEntry>()
  for (const entry of entries) {
    const key = passwordEntryKey(entry)
    if (key && !byKey.has(key)) byKey.set(key, entry)
  }
  return [...byKey.values()]
}

function passwordImportLoginDataPath(browserSession: PasswordImportSession): string | null {
  const storagePath = browserSession.getStoragePath?.() ?? browserSession.storagePath ?? null
  return storagePath ? join(storagePath, 'Login Data') : null
}

function passwordImportKeys(entries: ImportedPasswordEntry[]): Array<{ username: string; signonRealm: string }> {
  const keys = new Map<string, { username: string; signonRealm: string }>()
  for (const entry of entries) {
    const signonRealm = passwordSignonRealm(entry.origin)
    if (!signonRealm) continue
    const key = [signonRealm, entry.username].join('\0')
    keys.set(key, {
      username: entry.username,
      signonRealm,
    })
  }
  return [...keys.values()]
}

function countStoredPasswordEntries(loginDataPath: string | null, entries: ImportedPasswordEntry[]): number | null {
  if (!loginDataPath || !existsSync(loginDataPath) || entries.length === 0) return null
  const keys = passwordImportKeys(entries)
  if (keys.length === 0) return 0

  let total = 0
  const chunkSize = 100
  for (let index = 0; index < keys.length; index += chunkSize) {
    const chunk = keys.slice(index, index + chunkSize)
    const where = chunk
      .map((key) => [
        `username_value = ${sqlString(key.username)}`,
        `signon_realm = ${sqlString(key.signonRealm)}`,
        'length(password_value) > 0',
      ].join(' AND '))
      .map((condition) => `(${condition})`)
      .join(' OR ')
    const rows = querySqliteSnapshot(loginDataPath, `SELECT COUNT(*) AS count FROM logins WHERE ${where}`)
    total += Number(rows[0]?.count ?? 0) || 0
  }

  return total
}

async function waitForStoredPasswordEntries(
  loginDataPath: string | null,
  entries: ImportedPasswordEntry[],
): Promise<number | null> {
  const expectedCount = passwordImportKeys(entries).length
  if (!loginDataPath || expectedCount === 0) return null

  const deadline = Date.now() + 2500
  let latestCount: number | null = null
  while (Date.now() <= deadline) {
    try {
      latestCount = countStoredPasswordEntries(loginDataPath, entries)
      if (latestCount !== null && latestCount >= expectedCount) return expectedCount
    } catch {
      latestCount = null
    }
    await sleep(100)
  }
  return latestCount === null ? null : Math.min(latestCount, expectedCount)
}

async function prepareProfilePasswordStoreForImport(
  profile: BrowserShellProfileRecord,
): Promise<SecretImportResult | null> {
  const browserSession: PasswordImportSession = session.fromPartition(profile.partition)
  if (typeof browserSession.preparePasswordStoreForImport !== 'function') return null

  try {
    const result = await browserSession.preparePasswordStoreForImport()
    if (result?.success !== false) return null
    const warning = Array.isArray(result.warnings) && result.warnings.length > 0
      ? result.warnings.join('\n')
      : 'Radius could not unlock its password store for import.'
    return {
      importedCount: 0,
      skippedCount: 0,
      warnings: [warning],
      warningDetails: importResultWarningDetails(result, 'passwords'),
    }
  } catch (error) {
    return {
      importedCount: 0,
      skippedCount: 0,
      warnings: [error instanceof Error ? error.message : String(error)],
      warningDetails: [{
        surface: 'passwords',
        count: 0,
        reason: 'destination-password-store-prepare-failed',
      }],
    }
  }
}

export async function importPasswordEntriesToProfile(
  profile: BrowserShellProfileRecord,
  entries: ImportedPasswordEntry[],
  options: { prepareDestination?: boolean } = {},
): Promise<SecretImportResult> {
  if (entries.length === 0) {
    return {
      importedCount: 0,
      skippedCount: 0,
      warnings: ['No importable saved passwords were found in this browser profile.'],
    }
  }

  const browserSession: PasswordImportSession = session.fromPartition(profile.partition)
  if (typeof browserSession.importPasswords !== 'function') {
    return {
      importedCount: 0,
      skippedCount: entries.length,
      warnings: ['This Electron build does not expose session.importPasswords(). Rebuild the Radius Electron fork to enable password import.'],
      warningDetails: [{
        surface: 'passwords',
        count: entries.length,
        reason: 'session.importPasswords is unavailable in this Electron build',
      }],
    }
  }
  if (options.prepareDestination !== false) {
    const prepareResult = await prepareProfilePasswordStoreForImport(profile)
    if (prepareResult) return prepareResult
  }
  const loginDataPath = passwordImportLoginDataPath(browserSession)
  let importedCount = 0
  let skippedCount = 0
  const warnings: string[] = []
  let warningDetails: BrowserImportWarningDetail[] = []

  for (let index = 0; index < entries.length; index += PASSWORD_IMPORT_CHUNK_SIZE) {
    const chunk = entries.slice(index, index + PASSWORD_IMPORT_CHUNK_SIZE)
    const result = await browserSession.importPasswords(chunk, { conflictPolicy: 'skip' })
    const storedCount = await waitForStoredPasswordEntries(loginDataPath, chunk)
    if (result && typeof result === 'object') {
      const chunkImportedCount = storedCount ?? importResultCount(result, 'passwords')
      importedCount += chunkImportedCount
      skippedCount += Math.max(0, importResultSkippedCount(result, 'passwords') || chunk.length - chunkImportedCount)
      if (Array.isArray(result.warnings)) warnings.push(...result.warnings)
      warningDetails = [...warningDetails, ...importResultWarningDetails(result, 'passwords')]
    } else {
      const chunkImportedCount = storedCount ?? chunk.length
      importedCount += chunkImportedCount
      skippedCount += Math.max(0, chunk.length - chunkImportedCount)
    }
  }

  return {
    importedCount,
    skippedCount,
    warnings: [
      ...warnings,
      ...(importedCount === 0 ? ['Passwords could not be written to the Radius profile password store.'] : []),
    ],
    warningDetails,
  }
}

export async function importChromiumPasswordsToProfile(options: {
  sourceBrowser: Extract<BrowserImportSource, 'arc' | 'dia' | 'chrome' | 'brave'>
  loginDataPaths: readonly string[]
  profile: BrowserShellProfileRecord
}): Promise<SecretImportResult> {
  try {
    const prepareResult = await prepareProfilePasswordStoreForImport(options.profile)
    if (prepareResult) return prepareResult

    const password = await getChromiumSafeStoragePassword(options.sourceBrowser)
    const secret = deriveChromiumMacSecret(password)
    const entries = dedupePasswordEntriesForElectron(readChromiumPasswordStores(options.loginDataPaths, secret))
    return importPasswordEntriesToProfile(options.profile, entries, { prepareDestination: false })
  } catch (error) {
    return {
      importedCount: 0,
      skippedCount: 0,
      warnings: [error instanceof Error ? error.message : String(error)],
    }
  }
}
