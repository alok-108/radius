import { existsSync, readFileSync } from 'node:fs'
import { dirname, basename, join } from 'node:path'
import { app, BrowserWindow, session, type ImportedFavicon } from 'electron'
import { isChromiumImportSource } from '@shared/profiles/import-sources'
import { createSourceFaviconLookup, faviconForImportedTab } from '@main/features/profiles/import/lib/source-favicon-maps'
import { ChromiumImportReader } from './chromium-reader'
import { ChromiumDestinationWriter } from './writer'
import { readDiaEncryptedTabTree } from '@main/features/profiles/import/dia-sqlcipher-tabs'
import { mergePinnedTabsByUrl } from '@main/features/profiles/import/browser-import-discovery'
import type { ImportContext } from './context'
import { getProfileRegistry } from '@main/features/profiles/registry/profile-registry'
import { runBrowserImport } from '@main/features/profiles/import/browser-import-orchestrator'
import { createProfile } from '@main/features/profiles/import/create-or-import-profile'
import { getSpaceRegistry } from '@main/features/profiles/registry/space-store'
import { readChromiumLastTabsSnapshot } from '@main/features/profiles/import/chromium-session-import'
import { getTabSessionWindowId, readTabSessionProfile, writeTabSessionProfileSnapshot } from '@main/features/tabs/tab-session-store'
import { importedTabsSnapshotToTabSessionSnapshot } from '@shared/profiles/imported-tabs-session'
import type {
  BrowserShellProfileRecord,
  DiscoveredBrowserImportProfile,
  BrowserImportSource,
} from '@shared/profiles/contracts'
import type { ImportJob } from './flow'
import { tabsForImport } from './plan'
import { diaSpaceLook } from './appearance'
import { assertSingleSpaceImportProfile, commitImportedSpaceCatalog, type PreparedSpaceImport } from './space-catalog-transaction'
import { recordedSpaceImportProfile, settingsSpaceImportJournal, syncSettingsSpaceCatalog } from './space-import-recovery'
import { addTabsToLiveSpace } from './space-live-tabs'
import { importedProfileForSource } from './import-identity'

const defaultDeps = {
  addTabsToLiveSpace,
  app,
  BrowserWindow,
  ChromiumDestinationWriter,
  ChromiumImportReader,
  createProfile,
  createSourceFaviconLookup,
  faviconForImportedTab,
  getProfileRegistry,
  getSpaceRegistry,
  getTabSessionWindowId,
  readChromiumLastTabsSnapshot,
  readDiaEncryptedTabTree,
  readTabSessionProfile,
  recordedSpaceImportProfile,
  runBrowserImport,
  session,
  settingsSpaceImportJournal,
  syncSettingsSpaceCatalog,
  writeTabSessionProfileSnapshot,
}

/** What a Space import reaches outside this file. The app uses the defaults; a test passes its own. */
export type SpaceWriterDeps = typeof defaultDeps

const profiles = new WeakMap<ImportJob, BrowserShellProfileRecord>()
const spaces = new WeakMap<ImportJob, Map<string, string>>()

/** A space keeps its source profile's website sessions. This stage runs before
 * the tabs are published so their first request can carry cookies.
 * The flow tracks it separately: retrying sign-ins must not recreate spaces. */
export async function importSpaceProfileSession(job: ImportJob, context: ImportContext, deps: SpaceWriterDeps = defaultDeps) {
  const { ChromiumDestinationWriter, ChromiumImportReader, session } = deps
  const profile = await ensureImportedProfile(job, deps)
  if (!isChromiumImportSource(job.candidate.source)) return {
    label: 'Sign-ins', count: 0, warnings: [],
    notes: ['This source’s website sessions are not imported with its tabs.'],
  }
  // A destination that was imported before is topped up, not skipped: the
  // writer only adds sign-ins this profile does not have yet.
  const reader = new ChromiumImportReader(job.candidate.source, job.candidate.profilePath, context)
  const { batch, skipped } = await reader.read('cookies')
  const writer = new ChromiumDestinationWriter(session.fromPartition(profile.partition))
  try {
    const result = await writer.write(batch)
    return { ...result, label: 'Sign-ins', skipped: result.skipped + skipped,
      warnings: [...result.warnings, ...(skipped ? [`${skipped} sign-in records could not be read.`] : [])],
      // Unreadable source records stay unreadable; only the writer can ask for a retry.
      ...(skipped && !result.warnings.length ? { retryable: false } : {}) }
  } finally { await writer.close() }
}

/** Registers a profile without selecting it, opening windows or restoring source tabs. */
export async function ensureImportedProfile(job: ImportJob, deps: SpaceWriterDeps = defaultDeps): Promise<BrowserShellProfileRecord> {
  const { createProfile, getProfileRegistry, recordedSpaceImportProfile, runBrowserImport } = deps
  // A selected export is read by runtime.ts, not by a live-browser importer.
  // File candidates have no source profile path: never stat it or use that
  // empty path as provenance to reuse another archive's destination.
  if (job.file) {
    let profile = profiles.get(job)
    if (!profile) {
      profile = createProfile({ name: job.candidate.name })
      profiles.set(job, profile)
    }
    return profile
  }
  assertSingleSpaceImportProfile(job.candidate, job.spaces ?? [job.candidate])
  let profile = recordedSpaceImportProfile(job.candidate) ?? profiles.get(job)
  if (!profile) {
    // One source profile has one destination. Creating another whenever the
    // match is ambiguous is how duplicates multiply: each extra copy makes
    // the next import ambiguous too.
    profile = importedProfileForSource(getProfileRegistry().listProfiles(), job.candidate.source, job.candidate.profilePath)
    if (profile) profiles.set(job, profile)
  }
  if (!profile) {
    const original = job.candidate.data as
      | DiscoveredBrowserImportProfile
      | undefined
    const result = await runBrowserImport({
      profiles: [
        {
          name: original?.profileName ?? job.candidate.name,
          sourceBrowser: job.candidate.source as BrowserImportSource,
          sourceProfilePath: job.candidate.profilePath,
          sourceProfileName: original?.profileName ?? job.candidate.name,
          sourceUserDataPath: original?.userDataPath,
          importOptions: {
            tabs: false,
            tabGroups: false,
            cookies: false,
            passwords: false,
            bookmarks: false,
            history: false,
            autofill: false,
            creditCards: false,
            extensions: false,
            preferences: false,
            siteStorage: false,
            downloadHistory: false,
            favicons: false,
          },
        },
      ],
    })
    profile = result.profiles[0]?.profile ?? undefined
    if (!profile) throw new Error('Couldn’t create the destination profile.')
    profiles.set(job, profile)
  }
  return profile
}

export async function writeImportedSpaces(
  job: ImportJob,
  context: ImportContext,
  deps: SpaceWriterDeps = defaultDeps,
): Promise<{ profile: BrowserShellProfileRecord; count: number; warnings: string[]; notes: string[] }> {
  const {
    addTabsToLiveSpace,
    BrowserWindow,
    createSourceFaviconLookup,
    faviconForImportedTab,
    getSpaceRegistry,
    getTabSessionWindowId,
    readChromiumLastTabsSnapshot,
    readDiaEncryptedTabTree,
    readTabSessionProfile,
    recordedSpaceImportProfile,
    session,
    settingsSpaceImportJournal,
    syncSettingsSpaceCatalog,
    writeTabSessionProfileSnapshot,
  } = deps
  let candidates = job.spaces ?? [job.candidate]
  assertSingleSpaceImportProfile(job.candidate, candidates)
  // Reconcile interrupted publication before hydration can read source data.
  recordedSpaceImportProfile(job.candidate)
  const hydrated: typeof candidates = []
  // Only hydrate encrypted Dia structure after Bring In, using the same key as credentials.
  for (const candidate of candidates) {
    if (
      candidate.source !== 'dia' ||
      !existsSync(join(candidate.profilePath, 'tabs.db'))
    ) {
      hydrated.push(candidate)
      continue
    }
    const original = candidate.data as
      | DiscoveredBrowserImportProfile
      | undefined
    const root = original?.userDataPath ?? dirname(candidate.profilePath)
    const tree = await readDiaEncryptedTabTree(
      root,
      basename(candidate.profilePath),
      await context.key('dia'),
    )
    const current = original?.pendingImportedTabsSnapshot ??
      readChromiumLastTabsSnapshot(candidate.profilePath) ?? {
        version: 1 as const,
        tabs: [],
        groups: [],
        activeTabIndex: null,
      }
    if (!tree) throw new Error('Dia’s tab database disappeared. Try bringing in the space again.')
    const sourceSpaces = original?.workspaceId
      ? tree.spaces.filter(space => space.id === original.workspaceId)
      : tree.spaces
    if (!sourceSpaces.length) throw new Error('The selected Dia space is no longer available.')
    for (const space of sourceSpaces) hydrated.push({
      ...candidate,
      id: space.id ? `${candidate.id}:space:${space.id}` : candidate.id,
      name: space.name || candidate.name,
      look: diaSpaceLook(space.theme),
      data: {
        ...original,
        profileName: original?.profileName ?? candidate.name,
        workspaceId: space.id,
        workspaceName: space.name || candidate.name,
        pendingImportedTabsSnapshot: mergePinnedTabsByUrl(current, space.snapshot),
      },
    })
  }
  candidates = hydrated

  const profile = await ensureImportedProfile(job, deps)
  const warnings = new Set<string>()
  const faviconLookups = new Map<string, ReturnType<typeof createSourceFaviconLookup>>()
  const faviconEntries = new Map<string, ImportedFavicon>()
  // Encrypted Dia hydration supplies its own tab tree, bypassing discovery's
  // favicon adapter. Attach cached images to the final source-authoritative tree.
  candidates = candidates.map(candidate => {
    const original = candidate.data as DiscoveredBrowserImportProfile | undefined
    const snapshot = original?.pendingImportedTabsSnapshot ?? readChromiumLastTabsSnapshot(candidate.profilePath)
    if (!snapshot) return candidate
    let lookup = faviconLookups.get(candidate.profilePath)
    if (!lookup) {
      lookup = createSourceFaviconLookup({ browser: candidate.source, profilePath: candidate.profilePath, userDataPath: original?.userDataPath })
      faviconLookups.set(candidate.profilePath, lookup)
    }
    return { ...candidate, data: { ...original, pendingImportedTabsSnapshot: {
      ...snapshot, tabs: snapshot.tabs.map(tab => {
        const favicon = faviconForImportedTab(tab, lookup) ?? tab.favicons?.[0]
        if (!favicon) return tab
        const png = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(favicon)
        if (png) faviconEntries.set(tab.url, { pageUrl: tab.url, pngData: Buffer.from(png[1], 'base64') })
        return { ...tab, favicons: [favicon] }
      }),
    } } }
  })
  if (faviconEntries.size) {
    try {
      const result = await session.fromPartition(profile.partition).importFavicons([...faviconEntries.values()])
      if (!result.success || result.warnings.length) warnings.add('Some site icons could not be saved in the browser cache.')
    } catch { warnings.add('Site icons are included with the tabs, but could not be saved in the browser cache.') }
  }
  let mapped = spaces.get(job)
  if (!mapped) {
    mapped = new Map()
    spaces.set(job, mapped)
  }
  const imports: PreparedSpaceImport[] = []
  for (const candidate of candidates) {
    const original = candidate.data as
      | DiscoveredBrowserImportProfile
      | undefined
    const snapshot = tabsForImport(
      original?.pendingImportedTabsSnapshot ??
        readChromiumLastTabsSnapshot(candidate.profilePath) ??
        undefined,
      job.includeOpenTabs,
    )
    for (const warning of snapshot?.warnings ?? []) warnings.add(warning)
    if (snapshot?.groups.some(group => group.parentId)) warnings.add('Nested folders are saved as separate groups. Their original parent links are retained.')
    const sections = new Set(snapshot?.tabs.map(tab => tab.sourceSection))
    if (sections.has('favorites') && sections.has('pinned')) warnings.add('Favorites and individual pinned tabs currently share Radius’s pinned section.')
    const native = importedTabsSnapshotToTabSessionSnapshot(snapshot)
    imports.push({ candidate, native })
  }
  const committed = commitImportedSpaceCatalog(profile.id, imports, mapped, {
    registry: getSpaceRegistry(),
    readSession: readTabSessionProfile,
    writeSession: writeTabSessionProfileSnapshot,
    journal: settingsSpaceImportJournal(),
    syncCatalog: syncSettingsSpaceCatalog,
    isSessionLive: sessionId => BrowserWindow.getAllWindows()
      .some(window => !window.isDestroyed() && getTabSessionWindowId(window.id) === sessionId),
    hasSessionAssociation: spaceId => spaceHasVisitedSession(spaceId, deps),
    addToLiveSpace: addTabsToLiveSpace,
  })
  const notes: string[] = []
  if (committed.added) notes.push(committed.added === 1
    ? '1 new tab was added to a Space that was already here.'
    : `${committed.added} new tabs were added to Spaces that were already here.`)
  if (committed.inUse.length) {
    notes.push(`New tabs for ${committed.inUse.map(name => `“${name}”`).join(', ')} were not added because ${
      committed.inUse.length === 1 ? 'that Space is' : 'those Spaces are'} open in a window. Current tabs were kept.`)
  }
  if (committed.topUpFailed) warnings.add('Couldn’t add new tabs to a Space that was already here. Its current tabs were kept.')
  return { profile, count: committed.count, warnings: [...warnings], notes }
}

/** Reads the persisted Space/session associations. Unknown means visited: a
 * surface that already chose a session for the Space would not adopt a seed. */
function spaceHasVisitedSession(spaceId: string, deps: SpaceWriterDeps): boolean {
  const { app } = deps
  try {
    const path = join(app.getPath('userData'), 'browser-shell-space-sessions.json')
    if (!existsSync(path)) return false
    const state = JSON.parse(readFileSync(path, 'utf8')) as { surfaces?: Array<Array<{ spaceId?: string }>> }
    return (state.surfaces ?? []).some(surface => surface.some(reference => reference.spaceId === spaceId))
  } catch {
    return true
  }
}
