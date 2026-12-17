import { ImportContext } from '@main/features/settings/import-data/context'
import { observeOperation } from '@main/lib/observability/operation'
import { isChromiumImportSource } from '@shared/profiles/import-sources'
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { session } from 'electron'

import type {
  BrowserImportProfileResult,
  BrowserImportRunInput,
  BrowserImportRunResult,
  BrowserImportSurface,
  BrowserImportWarningDetail,
  BrowserShellProfileImportStores,
  BrowserShellProfileImportSummary,
  BrowserShellProfileRecord,
  ImportBrowserProfileInput,
} from '@shared/profiles/contracts'

import { getChromiumCookiePathForProfile } from './browser-import-discovery'
import {
  importBrowserProfile,
  prepareProfileBuiltIns,
  publishDeferredImportedStartupTabs,
  waitForImportedStartupTabs,
} from './create-or-import-profile'
import { getProfileRegistry, type ProfileRegistry } from '@main/features/profiles/registry/profile-registry'
import { getSpaceRegistry } from '@main/features/profiles/registry/space-store'
import { registerDownloadsForSession } from '@main/features/downloads/session'
import {
  importBrowserSecretsToProfile,
  importCookiesToProfile,
} from './browser-secret-import'
import { importBrowserExtensionsToProfile } from './browser-extension-import'
import { importSafariArchiveToProfile, importSafariDirectToProfile } from './safari-archive-import'
import { importChromiumBookmarksToProfile } from './chromium-bookmark-import'
import { importFirefoxProfileToProfile } from './firefox-profile-import'
import { prepareBrowserImportSource, classifyBrowserImportFidelityWarnings } from './browser-import-source-read'
import { planBrowserImport } from './browser-import-plan'
import { attachImportedSpace, orderImportedSpaces } from './browser-import-spaces'
import { reuseImportResult, storeImportResult, type BrowserImportReceiptStore } from './browser-import-receipts'
import { fingerprintBrowserImport, fingerprintImportedNativeSession, getBrowserImportReceiptStore } from './browser-import-receipts-runtime'
import { planImportedTabsForStartup, selectedImportedTabsSnapshot } from '@shared/profiles/imported-tabs-startup'
import type { PreparedBrowserImport } from './prepared-browser-import'
import type { SpaceRegistry } from '@main/features/profiles/registry/space-registry'
import {
  captureBrowserImportFailure,
  captureBrowserImportStage,
  type BrowserImportTelemetryStage,
} from '@main/lib/observability/browser-import-sentry-adapter'

const IMPORT_PROFILE_STAGE_YIELD_MS = 16

function waitForImportProfileStageYield(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, IMPORT_PROFILE_STAGE_YIELD_MS)
  })
}

const defaultDeps = {
  attachImportedSpace,
  captureBrowserImportFailure,
  captureBrowserImportStage,
  fingerprintBrowserImport,
  fingerprintImportedNativeSession,
  getBrowserImportReceiptStore,
  getChromiumCookiePathForProfile,
  getProfileRegistry,
  getSpaceRegistry,
  importBrowserExtensionsToProfile,
  importBrowserProfile,
  importBrowserSecretsToProfile,
  importChromiumBookmarksToProfile,
  importCookiesToProfile,
  importFirefoxProfileToProfile,
  importSafariArchiveToProfile,
  importSafariDirectToProfile,
  orderImportedSpaces,
  prepareBrowserImportSource,
  prepareProfileBuiltIns,
  publishDeferredImportedStartupTabs,
  registerDownloadsForSession,
  waitForImportProfileStageYield,
  waitForImportedStartupTabs,
}

/** What an import reads and writes outside this file. The app uses the defaults; a test passes its own. */
export type BrowserImportOrchestratorDeps = typeof defaultDeps

function defaultImportOptions(input: ImportBrowserProfileInput): BrowserShellProfileImportStores {
  if (input.sourceBrowser === 'safari') {
    return {
      tabs: true,
      tabGroups: true,
      history: true,
      bookmarks: true,
      cookies: false,
      passwords: true,
      creditCards: false,
      autofill: false,
      preferences: false,
      siteStorage: false,
      favicons: false,
      downloadHistory: false,
      extensions: false,
      ...input.importOptions,
    }
  }

  if (input.sourceBrowser === 'firefox') return {
    tabs: true, tabGroups: true, history: true, bookmarks: true,
    cookies: false, passwords: false, creditCards: false, autofill: false,
    preferences: false, siteStorage: false, favicons: false, downloadHistory: false, extensions: false,
    ...input.importOptions,
  }

  return {
    tabs: true,
    tabGroups: true,
    history: true,
    bookmarks: true,
    cookies: false,
    passwords: false,
    creditCards: false,
    autofill: true,
    preferences: true,
    // Copying live Chromium LevelDB stores is noisy and brittle across browser builds.
    siteStorage: false,
    favicons: true,
    downloadHistory: true,
    extensions: true,
    ...input.importOptions,
  }
}

const isChromiumSource = isChromiumImportSource

function sensitiveImportPaths(input: ImportBrowserProfileInput): string[] {
  return [input.sourceProfilePath, input.sourceUserDataPath]
    .filter((path): path is string => typeof path === 'string' && path.length > 0)
}

function buildInitialSummary(
  input: ImportBrowserProfileInput,
  options: BrowserShellProfileImportStores,
): BrowserShellProfileImportSummary {
  const fidelity = classifyBrowserImportFidelityWarnings({ ...input, importOptions: options })
  return {
    success: false,
    status: 'failed',
    sourceBrowser: input.sourceBrowser,
    sourceProfileName: input.sourceProfileName,
    sourceWorkspaceName: input.sourceWorkspaceName,
    sourcePath: input.sourceProfilePath,
    importedAtMs: Date.now(),
    imported: [],
    warnings: fidelity.warnings,
    expectedWarnings: fidelity.expected,
    warningDetails: [],
    stores: options,
    counts: {},
  }
}

/** Declares entries already in `summary.warnings` as expected, by-design notes. */
function markExpectedWarnings(summary: BrowserShellProfileImportSummary, messages: readonly string[] | undefined): void {
  if (messages?.length) summary.expectedWarnings = [...new Set([...(summary.expectedWarnings ?? []), ...messages])]
}

/** One entry per occurrence, so the run totals can be split by kind without re-reading text. */
function expectedWarningOccurrences(summary: BrowserShellProfileImportSummary): string[] {
  // A summary reused from a saved receipt is not trusted to be well formed.
  const expected = new Set(Array.isArray(summary.expectedWarnings) ? summary.expectedWarnings : [])
  return summary.warnings.filter(warning => expected.has(warning))
}

function sourceWarningFields(
  summary: BrowserShellProfileImportSummary,
): Pick<BrowserImportWarningDetail, 'sourceBrowser' | 'sourceProfileName' | 'sourceWorkspaceName'> {
  return {
    sourceBrowser: summary.sourceBrowser,
    sourceProfileName: summary.sourceProfileName,
    sourceWorkspaceName: summary.sourceWorkspaceName,
  }
}

function addImportWarningDetail(
  summary: BrowserShellProfileImportSummary,
  detail: Omit<BrowserImportWarningDetail, 'sourceBrowser' | 'sourceProfileName' | 'sourceWorkspaceName'>,
  fallbackWarning: string,
): void {
  summary.warningDetails = [
    ...(summary.warningDetails ?? []),
    {
      ...sourceWarningFields(summary),
      ...detail,
    },
  ]
  summary.warnings.push(fallbackWarning)
}

function mergeSecretWarningDetails(
  summary: BrowserShellProfileImportSummary,
  details: readonly BrowserImportWarningDetail[] | undefined,
): void {
  if (!details?.length) return
  summary.warningDetails = [
    ...(summary.warningDetails ?? []),
    ...details.map((detail) => ({
      ...sourceWarningFields(summary),
      ...detail,
    })),
  ]
}

function mergeElectronImportSummary(
  summary: BrowserShellProfileImportSummary,
  profile: BrowserShellProfileRecord,
): BrowserShellProfileImportSummary {
  const importSummary = profile.importSummary
  if (!importSummary) return summary
  return {
    ...summary,
    targetPath: importSummary.targetPath ?? summary.targetPath,
    imported: [...new Set([...summary.imported, ...importSummary.imported])],
    warnings: [...summary.warnings, ...importSummary.warnings],
    counts: { ...summary.counts, ...importSummary.counts },
    stores: {
      ...summary.stores,
      ...importSummary.stores,
      cookies: summary.stores?.cookies,
      passwords: summary.stores?.passwords,
      creditCards: summary.stores?.creditCards,
      tabs: summary.stores?.tabs,
      tabGroups: summary.stores?.tabGroups,
      bookmarks: summary.stores?.bookmarks,
    },
  }
}

async function importCookies(
  input: ImportBrowserProfileInput,
  profile: BrowserShellProfileRecord,
  summary: BrowserShellProfileImportSummary,
  deps: BrowserImportOrchestratorDeps,
): Promise<boolean> {
  const { getChromiumCookiePathForProfile, importCookiesToProfile } = deps
  if (!summary.stores?.cookies) return true

  let cookieDbPath: string | null = null
  if (isChromiumSource(input.sourceBrowser)) {
    cookieDbPath = getChromiumCookiePathForProfile(input.sourceProfilePath)
  } else if (input.sourceBrowser === 'firefox') {
    const candidate = join(input.sourceProfilePath, 'cookies.sqlite')
    cookieDbPath = existsSync(candidate) ? candidate : null
  } else if (input.sourceBrowser === 'safari') {
    cookieDbPath = input.sourceUserDataPath ?? input.sourceProfilePath
  }

  if (!cookieDbPath) {
    summary.warnings.push('Cookie database was not found for this browser profile.')
    summary.counts = { ...summary.counts, cookies: 0 }
    return false
  }

  const result = await importCookiesToProfile({
    sourceBrowser: input.sourceBrowser,
    sourceProfilePath: input.sourceProfilePath,
    cookieDbPath,
    profile,
  })

  if (result.importedCount > 0) summary.imported.push('cookies')
  summary.counts = { ...summary.counts, cookies: result.importedCount }
  summary.warnings.push(...result.warnings)
  if (result.skippedCount > 0) {
    addImportWarningDetail(
      summary,
      {
        surface: 'cookies',
        count: result.skippedCount,
        reason: 'Chromium rejected them or they were malformed',
      },
      `Cookie import skipped ${result.skippedCount} entries because Chromium rejected them or they were malformed.`,
    )
  }
  return Number.isSafeInteger(result.importedCount) && result.importedCount >= 0 &&
    result.skippedCount === 0 && result.warnings.length === 0 && !(result.warningDetails?.length)
}

async function importBrowserSecrets(
  input: ImportBrowserProfileInput,
  profile: BrowserShellProfileRecord,
  summary: BrowserShellProfileImportSummary,
  context: ImportContext | undefined,
  stores: BrowserShellProfileImportStores = summary.stores ?? {},
  deps: BrowserImportOrchestratorDeps,
): Promise<boolean> {
  const { importBrowserSecretsToProfile } = deps
  if (!stores.cookies && !stores.passwords && !stores.creditCards) return true

  if (input.sourceBrowser === 'firefox') {
    const cookieReady = stores.cookies ? await importCookies(input, profile, summary, deps) : true
    if (stores.passwords) {
      summary.counts = { ...summary.counts, passwords: 0 }
      summary.warnings.push('Firefox password import requires NSS/key4.db support and is reported as skipped in this build.')
    }
    return cookieReady
  }

  const result = await importBrowserSecretsToProfile({
    sourceBrowser: input.sourceBrowser,
    sourceProfilePath: input.sourceProfilePath,
    profile,
    stores: {
      cookies: stores.cookies,
      passwords: stores.passwords,
      creditCards: stores.creditCards,
    },
    allowKeychainPrompt: true,
    conflictPolicy: 'skip',
    context,
  })

  summary.imported = [...new Set([...summary.imported, ...result.imported])]
  summary.counts = { ...summary.counts, ...result.counts }
  summary.warnings.push(...result.warnings)
  markExpectedWarnings(summary, result.expectedWarnings)
  mergeSecretWarningDetails(summary, result.warningDetails)
  // Duplicates and entries Radius never stores are skipped by design. Refused
  // cookies are always a loss, so cookies have no by-design count.
  const skippedByDesign = (surface: 'passwords' | 'creditCards'): boolean =>
    (result.skippedByDesign?.[surface] ?? 0) >= (result.skipped[surface] ?? 0)
  const hasCookieWarningDetail = result.warningDetails?.some((detail) => detail.surface === 'cookies') ?? false
  const hasPasswordWarningDetail = result.warningDetails?.some((detail) => detail.surface === 'passwords') ?? false
  const hasCreditCardWarningDetail = result.warningDetails?.some((detail) => detail.surface === 'creditCards') ?? false
  if ((result.skipped.cookies ?? 0) > 0) {
    if (hasCookieWarningDetail) {
      summary.warnings.push(`Cookie import skipped ${result.skipped.cookies} entries.`)
    } else {
      addImportWarningDetail(
        summary,
        {
          surface: 'cookies',
          count: result.skipped.cookies,
          reason: 'skipped by the browser import API',
        },
        `Cookie import skipped ${result.skipped.cookies} entries.`,
      )
    }
  }
  if ((result.skipped.passwords ?? 0) > 0) {
    if (hasPasswordWarningDetail) {
      summary.warnings.push(`Password import skipped ${result.skipped.passwords} entries.`)
    } else {
      addImportWarningDetail(
        summary,
        {
          surface: 'passwords',
          count: result.skipped.passwords,
          reason: 'skipped by the browser import API',
        },
        `Password import skipped ${result.skipped.passwords} entries.`,
      )
    }
    if (skippedByDesign('passwords')) markExpectedWarnings(summary, [`Password import skipped ${result.skipped.passwords} entries.`])
  }
  if ((result.skipped.creditCards ?? 0) > 0) {
    if (hasCreditCardWarningDetail) {
      summary.warnings.push(`Credit card import skipped ${result.skipped.creditCards} entries.`)
    } else {
      addImportWarningDetail(
        summary,
        {
          surface: 'creditCards',
          count: result.skipped.creditCards,
          reason: 'destination autofill-card writer is unavailable',
        },
        `Credit card import skipped ${result.skipped.creditCards} entries.`,
      )
    }
    if (skippedByDesign('creditCards')) markExpectedWarnings(summary, [`Credit card import skipped ${result.skipped.creditCards} entries.`])
  }
  const cookieCount = result.counts.cookies
  return !stores.cookies || (Number.isSafeInteger(cookieCount) && (cookieCount ?? -1) >= 0 &&
    (result.skipped.cookies ?? 0) === 0 && result.warnings.length === 0 &&
    !(result.warningDetails?.length))
}

async function importSafariArchive(
  input: ImportBrowserProfileInput,
  profile: BrowserShellProfileRecord,
  summary: BrowserShellProfileImportSummary,
  deps: BrowserImportOrchestratorDeps,
): Promise<boolean> {
  const { captureBrowserImportFailure, captureBrowserImportStage, importSafariArchiveToProfile, importSafariDirectToProfile } = deps
  if (input.sourceBrowser !== 'safari') return true

  const stores = summary.stores ?? {}

  captureBrowserImportStage(input.sourceBrowser, 'archive-import', stores)
  let result: Awaited<ReturnType<typeof importSafariArchiveToProfile>>
  try {
    result = input.sourceFormat !== 'safari-export' && statSync(input.sourceProfilePath).isDirectory()
      ? await importSafariDirectToProfile({ sourceProfilePath: input.sourceProfilePath, profile, stores })
      : await importSafariArchiveToProfile({ archivePath: input.sourceProfilePath, profile, stores })
  } catch (error) {
    captureBrowserImportFailure(input.sourceBrowser, 'archive-import', stores, error, {
      sensitivePaths: sensitiveImportPaths(input),
    })
    throw error
  }

  summary.imported = [...new Set([...summary.imported, ...result.imported])]
  summary.counts = { ...summary.counts, ...result.counts }
  summary.warnings.push(...result.warnings)

  captureBrowserImportStage(input.sourceBrowser, 'cookies-import', stores)
  try {
    return await importCookies(input, profile, summary, deps)
  } catch (error) {
    captureBrowserImportFailure(input.sourceBrowser, 'cookies-import', stores, error, {
      sensitivePaths: sensitiveImportPaths(input),
    })
    throw error
  }
}

async function importBrowserExtensions(
  input: ImportBrowserProfileInput,
  profile: BrowserShellProfileRecord,
  summary: BrowserShellProfileImportSummary,
  deps: BrowserImportOrchestratorDeps,
): Promise<void> {
  const { importBrowserExtensionsToProfile } = deps
  if (summary.stores?.extensions !== true) return
  if (!isChromiumSource(input.sourceBrowser)) return

  const result = await importBrowserExtensionsToProfile({
    sourceBrowser: input.sourceBrowser,
    sourceProfilePath: input.sourceProfilePath,
    profile,
  })

  summary.counts = { ...summary.counts, extensions: result.importedCount }
  if (result.importedCount > 0) summary.imported.push('extensions')
  summary.warnings.push(...result.warnings)
  markExpectedWarnings(summary, result.expectedWarnings)
  if (result.skippedCount > 0) {
    const skipSummary = `Extension import skipped ${result.skippedCount} extension${result.skippedCount === 1 ? '' : 's'}.`
    addImportWarningDetail(
      summary,
      {
        surface: 'extensions',
        count: result.skippedCount,
        reason: 'extension load failed',
      },
      skipSummary,
    )
    // Every skip was an extension this profile already has.
    if (result.alreadyInstalledCount === result.skippedCount) markExpectedWarnings(summary, [skipSummary])
  }
}

export async function runSingleBrowserImport(input: ImportBrowserProfileInput, context?: ImportContext,
  registry: ProfileRegistry = getProfileRegistry(), identity?: { id: string; operationId: string },
  deps: BrowserImportOrchestratorDeps = defaultDeps): Promise<BrowserImportProfileResult> {
  return observeOperation('browser.import', () => runSingleBrowserImportImpl(input, context, registry, identity, deps), {}, {
    isSuccess: result => result.profile !== null,
  })
}

async function runSingleBrowserImportImpl(input: ImportBrowserProfileInput, context: ImportContext | undefined,
  registry: ProfileRegistry, identity: { id: string; operationId: string } | undefined,
  deps: BrowserImportOrchestratorDeps): Promise<BrowserImportProfileResult> {
  const {
    captureBrowserImportFailure,
    captureBrowserImportStage,
    importBrowserProfile,
    importChromiumBookmarksToProfile,
    importFirefoxProfileToProfile,
    prepareProfileBuiltIns,
    publishDeferredImportedStartupTabs,
    registerDownloadsForSession,
    waitForImportedStartupTabs,
  } = deps
  const options = defaultImportOptions(input)
  const summary = buildInitialSummary(input, options)
  let importStage: BrowserImportTelemetryStage = 'profile-create'

  const electronImportOptions: BrowserShellProfileImportStores = {
    ...options,
    // Secrets are imported after profile creation through Electron's profile-data
    // import API so they are converted and re-encrypted for Radius's profile.
    cookies: false,
    passwords: false,
    creditCards: false,
    extensions: false,
    // The semantic writer reads both Bookmarks and AccountBookmarks exactly once.
    ...((input.sourceBrowser === 'chrome' || input.sourceBrowser === 'brave') ? { bookmarks: false } : {}),
  }

  try {
    captureBrowserImportStage(input.sourceBrowser, importStage, options)
    let profile = importBrowserProfile({
      ...input,
      importOptions: electronImportOptions,
    }, registry, { deferStartupTabs: options.cookies === true, ...identity })
    importStage = 'startup-tabs'
    captureBrowserImportStage(input.sourceBrowser, importStage, options)
    await waitForImportedStartupTabs(profile.id)
    importStage = 'profile-built-ins'
    captureBrowserImportStage(input.sourceBrowser, importStage, options)
    await prepareProfileBuiltIns(profile)
    const mergedSummary = mergeElectronImportSummary(summary, profile)
    let cookiesReady = options.cookies !== true
    let tabsPublished = options.cookies !== true

    if (input.sourceBrowser === 'firefox') {
      const imported = await importFirefoxProfileToProfile({ sourceProfilePath: input.sourceProfilePath, profile, stores: options })
      mergedSummary.counts = { ...mergedSummary.counts, ...imported.counts }
      mergedSummary.imported.push(...imported.imported)
      mergedSummary.warnings.push(...imported.warnings)
    }

    if ((input.sourceBrowser === 'chrome' || input.sourceBrowser === 'brave') && options.bookmarks) {
      const imported = await importChromiumBookmarksToProfile(input.sourceProfilePath,
        session.fromPartition(profile.partition))
      mergedSummary.counts = { ...mergedSummary.counts, bookmarks: imported.count }
      mergedSummary.warnings.push(...imported.warnings)
      markExpectedWarnings(mergedSummary, imported.expectedWarnings)
    }

    if (input.sourceBrowser === 'safari') {
      importStage = 'archive-import'
      try { cookiesReady = await importSafariArchive(input, profile, mergedSummary, deps) }
      catch (error) {
        if (!options.cookies) throw error
        mergedSummary.warnings.push('The archive or website sign-ins could not be fully imported.')
      }
    } else {
      const importsSecrets = mergedSummary.stores?.cookies === true ||
        mergedSummary.stores?.passwords === true ||
        mergedSummary.stores?.creditCards === true
      if (importsSecrets) {
        importStage = 'secrets-import'
        captureBrowserImportStage(input.sourceBrowser, importStage, options)
      }
      // Isolate the cookie result: a password/card warning cannot certify or
      // invalidate website-session readiness. Keep summary.stores unchanged.
      if (options.cookies) {
        try { cookiesReady = await importBrowserSecrets(input, profile, mergedSummary, context, { cookies: true }, deps) }
        catch { mergedSummary.warnings.push('Website sign-ins could not be fully imported.') }
      }
      try {
        await importBrowserSecrets(input, profile, mergedSummary, context, {
          passwords: options.passwords, creditCards: options.creditCards,
        }, deps)
      } catch (error) {
        if (!options.cookies) throw error
        mergedSummary.warnings.push('Some selected passwords or cards could not be imported.')
      }
    }
    if (options.cookies) {
      // Wait for the sign-in attempt, not perfect cookie fidelity. A rejected
      // or duplicate cookie must not discard unrelated tabs or entire Spaces.
      // Keep the partial sign-in facts; pages may require signing in again.
      if (!cookiesReady) {
        mergedSummary.warnings.push('Some website sign-ins could not be verified. You may need to sign in again on those sites.')
      }
      importStage = 'startup-tabs'
      captureBrowserImportStage(input.sourceBrowser, importStage, options)
      try {
        profile = await publishDeferredImportedStartupTabs(profile,
          selectedImportedTabsSnapshot(input.pendingImportedTabsSnapshot, options), registry)
        tabsPublished = true
      } catch {
        mergedSummary.warnings.push('Startup-tab publication did not finish. Some imported tabs may already be saved; completion counts are unavailable. The original tabs remain in the recovery archive.')
      }
    }
    if (mergedSummary.stores?.extensions === true && isChromiumSource(input.sourceBrowser)) {
      importStage = 'extensions-import'
      captureBrowserImportStage(input.sourceBrowser, importStage, options)
    }
    await importBrowserExtensions(input, profile, mergedSummary, deps)

    const importedSurfaces: BrowserImportSurface[] = []
    if ((mergedSummary.counts?.cookies ?? 0) > 0) importedSurfaces.push('cookies')
    if ((mergedSummary.counts?.passwords ?? 0) > 0) importedSurfaces.push('passwords')
    if ((mergedSummary.counts?.creditCards ?? 0) > 0) importedSurfaces.push('creditCards')
    if ((mergedSummary.counts?.bookmarks ?? 0) > 0) importedSurfaces.push('bookmarks')
    if ((mergedSummary.counts?.history ?? 0) > 0) importedSurfaces.push('history')
    if ((mergedSummary.counts?.extensions ?? 0) > 0) importedSurfaces.push('extensions')
    const importedTabs = options.tabs !== false ? profile.pendingImportedTabsSnapshot : undefined
    if (tabsPublished && importedTabs?.tabs.length) {
      importedSurfaces.push('tabs')
      mergedSummary.counts = {
        ...mergedSummary.counts,
        tabs: importedTabs.tabs.length,
      }
    }
    if (tabsPublished && options.tabGroups !== false && importedTabs?.groups.length) {
      importedSurfaces.push('tabGroups')
      mergedSummary.counts = {
        ...mergedSummary.counts,
        tabGroups: importedTabs.groups.length,
      }
    }
    mergedSummary.imported = [...new Set([...mergedSummary.imported, ...importedSurfaces])]
    mergedSummary.success = true
    mergedSummary.status = mergedSummary.warnings.length ? 'partial' : 'complete'
    importStage = 'profile-persist'
    captureBrowserImportStage(input.sourceBrowser, importStage, options)
    const persistedProfile = registry.upsertProfile({
      ...profile,
      importSummary: mergedSummary,
    })
    registerDownloadsForSession(session.fromPartition(persistedProfile.partition), persistedProfile)
    captureBrowserImportStage(input.sourceBrowser, 'complete', options, {
      importedSurfaces: mergedSummary.imported.slice().sort().join(',') || 'none',
      warningCount: mergedSummary.warnings.length,
    })

    return {
      sourceBrowser: input.sourceBrowser,
      sourceProfilePath: input.sourceProfilePath,
      profile: persistedProfile,
      summary: mergedSummary,
      tabsReady: tabsPublished,
    }
  } catch (error) {
    captureBrowserImportFailure(input.sourceBrowser, importStage, options, error, {
      sensitivePaths: sensitiveImportPaths(input),
    })
    summary.warnings.push(error instanceof Error ? error.message : String(error))
    return {
      sourceBrowser: input.sourceBrowser,
      sourceProfilePath: input.sourceProfilePath,
      profile: null,
      summary,
    }
  }
}

/** The Electron app owns one user-data directory. Prevent overlapping async
 * import runs from issuing writes into that directory in this process. */
let importRunning = false

export function findMatchingBrowserImport(input: BrowserImportRunInput, deps: BrowserImportOrchestratorDeps = defaultDeps) {
  const { fingerprintBrowserImport, getBrowserImportReceiptStore, prepareBrowserImportSource } = deps
  const profiles = input.profiles.map(member => prepareBrowserImportSource({ ...member, importOptions: defaultImportOptions(member) }))
  if (!profiles.length) return null
  const store = getBrowserImportReceiptStore()
  const exact = store.matching(fingerprintBrowserImport(profiles))
  const receipt = exact ?? store.related(planBrowserImport({ profiles }).map(account => account.sourceKey))
  return receipt ? { operationId: receipt.id, state: receipt.state,
    matchesPlan: exact !== null,
    recoveryRequired: receipt.accounts.some(account => account.phase === 'applying' || account.phase === 'attention'),
  } : null
}

export async function runBrowserImport(input: BrowserImportRunInput, sharedContext?: ImportContext,
  prepared?: PreparedBrowserImport, deps: BrowserImportOrchestratorDeps = defaultDeps): Promise<BrowserImportRunResult> {
  const { getBrowserImportReceiptStore, getProfileRegistry, getSpaceRegistry } = deps
  if (importRunning) throw new Error('A browser import is already running. Wait for it to finish before retrying.')
  importRunning = true
  let release: (() => void) | undefined
  const context = sharedContext ?? new ImportContext()
  try {
    const store = prepared?.receipts ?? getBrowserImportReceiptStore()
    release = store.acquireLease()
    return await runJournaledBrowserImport(input, store, context,
      prepared?.registry ?? getProfileRegistry(), prepared?.spaces ?? getSpaceRegistry(), deps)
  } finally {
    try { release?.(); if (!sharedContext) await context.dispose() } finally { importRunning = false }
  }
}

async function runJournaledBrowserImport(input: BrowserImportRunInput, store: BrowserImportReceiptStore,
  context: ImportContext, registry: ProfileRegistry, spaces: SpaceRegistry,
  deps: BrowserImportOrchestratorDeps): Promise<BrowserImportRunResult> {
  const {
    attachImportedSpace,
    fingerprintBrowserImport,
    fingerprintImportedNativeSession,
    orderImportedSpaces,
    prepareBrowserImportSource,
    waitForImportProfileStageYield,
  } = deps
  const selectedInputs = input.profiles.map(member => prepareBrowserImportSource({ ...member, importOptions: defaultImportOptions(member) }))
  const plan = planBrowserImport({ profiles: selectedInputs })
  // Validate every selected Space before the first account is copied.
  for (const member of selectedInputs) {
    planImportedTabsForStartup(selectedImportedTabsSnapshot(member.pendingImportedTabsSnapshot, member.importOptions))
  }
  if (!selectedInputs.length) return { profiles: [], warnings: [] }
  const receipt = store.open(plan, fingerprintBrowserImport(selectedInputs), input.operationId)
  const checkpoint = () => { receipt.updatedAtMs = Date.now(); store.save(receipt) }
  const profiles: BrowserImportProfileResult[] = new Array(input.profiles.length)
  const spaceIds = new Map<number, string>()
  let resumedAccount = false
  let recoveryRequired = false
  for (const [accountIndex, group] of plan.entries()) {
    const account = receipt.accounts[accountIndex]
    if (account.phase !== 'planned') {
      resumedAccount = true
      let currentNativeFingerprint: string | undefined
      for (const member of group.members) {
        try {
          if (account.phase !== 'committed') throw new Error('This account may have unfinished writes from an earlier attempt. Its destination was retained for recovery and was not imported again.')
          const stored = account.members.find(entry => entry.index === member.index)?.result
          if (!stored) throw new Error('The saved import result is missing. The destination was not changed.')
          profiles[member.index] = reuseImportResult(stored, receipt.id,
            id => registry.getProfile(id),
            (id, profileId) => spaces.get(id)?.profileId === profileId,
          )
          currentNativeFingerprint ??= fingerprintImportedNativeSession(account.destinationProfileId, registry)
          if (currentNativeFingerprint !== account.nativeSessionFingerprint) {
            profiles[member.index].summary = { ...profiles[member.index].summary, status: 'partial', warnings: [
              ...profiles[member.index].summary.warnings,
              'The destination tab session has changed since import. Its current state was kept; the saved import counts describe the original import, not the current session.',
            ] }
          }
          if (stored.spaceId) spaceIds.set(member.index, stored.spaceId)
        } catch (error) {
          recoveryRequired = true
          const summary = buildInitialSummary(member.input, member.input.importOptions ?? defaultImportOptions(member.input))
          summary.warnings.push(error instanceof Error ? error.message : String(error))
          profiles[member.index] = { sourceBrowser: member.input.sourceBrowser, sourceProfilePath: member.input.sourceProfilePath, profile: null, summary }
        }
      }
      continue
    }
    // Write-ahead ownership: a crash from this point must never replay the
    // account copy, credentials, or extension installation automatically.
    account.phase = 'applying'
    checkpoint()
    await waitForImportProfileStageYield()
    const first = group.members[0]
    const result = await runSingleBrowserImport(first.input, context, registry, { id: account.destinationProfileId, operationId: receipt.id }, deps)
    profiles[first.index] = result
    for (const [offset, member] of group.members.entries()) {
      if (!result.profile) {
        profiles[member.index] = { ...result, sourceProfilePath: member.input.sourceProfilePath,
          summary: { ...result.summary, sourceWorkspaceName: member.input.sourceWorkspaceName },
        }
        continue
      }
      try {
        // This flag reflects native tab publication, never cookie fidelity.
        // Do not advertise a Space whose native startup session failed to save.
        if (result.tabsReady === false && member.input.importOptions?.tabs !== false) {
          throw new Error('The imported tab session could not be saved. Your source browser is unchanged.')
        }
        const spaceInput = member.input
        const spaceId = spaceInput.importOptions?.tabs === false ? null
          : attachImportedSpace(result.profile, spaceInput, offset === 0, spaces, registry)
        if (spaceId) spaceIds.set(member.index, spaceId)
        const selected = selectedImportedTabsSnapshot(spaceInput.pendingImportedTabsSnapshot, spaceInput.importOptions)
        const restored = planImportedTabsForStartup(selected).startupSnapshot
        const fidelity = classifyBrowserImportFidelityWarnings(member.input)
        const memberWarnings = [...new Set([...result.summary.warnings, ...fidelity.warnings])]
        profiles[member.index] = offset === 0 ? result : {
          ...result,
          summary: {
            ...result.summary,
            sourceWorkspaceName: member.input.sourceWorkspaceName,
            warnings: memberWarnings,
            expectedWarnings: [...new Set([...(result.summary.expectedWarnings ?? []), ...fidelity.expected])],
            status: memberWarnings.length ? 'partial' : result.summary.status,
            // Account-level data was imported once, not once per Space.
            counts: { tabs: restored?.tabs.length ?? 0, tabGroups: restored?.groups.length ?? 0 },
            imported: [...(restored?.tabs.length ? ['tabs'] : []), ...(restored?.groups.length ? ['tabGroups'] : [])],
          },
        }
        profiles[member.index] = { ...profiles[member.index], ...(spaceId ? { spaceId } : {}) }
      } catch (error) {
        profiles[member.index] = { ...result, profile: null, summary: {
          ...result.summary, success: false, status: 'failed',
          ...(offset > 0 ? { counts: {}, imported: [] } : {}),
          sourceWorkspaceName: member.input.sourceWorkspaceName,
          warnings: [...result.summary.warnings, error instanceof Error ? error.message : String(error)],
        } }
      }
    }
    for (const member of account.members) {
      member.result = storeImportResult(profiles[member.index], spaceIds.get(member.index))
    }
    account.phase = group.members.every(member => profiles[member.index].profile) ? 'committed' : 'attention'
    if (account.phase === 'committed') account.nativeSessionFingerprint = fingerprintImportedNativeSession(account.destinationProfileId, registry)
    if (account.phase === 'attention') recoveryRequired = true
    checkpoint()
    await waitForImportProfileStageYield()
  }
  if (receipt.ordering !== 'committed') try {
    if (resumedAccount) throw new Error('Resumed imports keep your current Space order; the original source order was not reapplied.')
    orderImportedSpaces([...spaceIds].sort(([a], [b]) => a - b).map(([, id]) => id), spaces)
    receipt.ordering = 'committed'
  } catch (error) {
    receipt.ordering = 'attention'
    // Account/session writes already happened. Retain their receipts and make
    // the ordering failure visible instead of losing the whole run result.
    const warning = `Imported Space order could not be saved: ${error instanceof Error ? error.message : String(error)}`
    for (const index of spaceIds.keys()) {
      profiles[index].summary = { ...profiles[index].summary, status: 'partial',
        warnings: [...profiles[index].summary.warnings, warning],
      }
    }
  }
  receipt.state = recoveryRequired || receipt.ordering === 'attention' ? 'attention' : 'complete'
  checkpoint()
  return {
    operationId: receipt.id,
    recoveryRequired,
    profiles,
    warnings: profiles.flatMap((profile) => profile.summary.warnings),
    expectedWarnings: profiles.flatMap((profile) => expectedWarningOccurrences(profile.summary)),
    warningDetails: profiles.flatMap((profile) => profile.summary.warningDetails ?? []),
  }
}
