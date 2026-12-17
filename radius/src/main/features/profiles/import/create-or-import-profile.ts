import { isChromiumImportSource } from '@shared/profiles/import-sources'
import { basename } from 'node:path'
import { randomUUID } from 'node:crypto'

import { session } from 'electron'
import type { ImportResult, Session, StartupTabsSnapshot } from 'electron'

import type {
  BrowserImportSource,
  BrowserShellProfileImportStores,
  BrowserShellProfileImportSummary,
  BrowserShellImportedTabsSnapshot,
  BrowserShellProfileRecord,
  CreateProfileInput,
  ImportBrowserProfileInput,
  ImportChromeProfileInput,
} from '@shared/profiles/contracts'
import {
  IMPORTED_STARTUP_WINDOW_ID,
  importedTabsSnapshotToTabSessionSnapshot,
} from '@shared/profiles/imported-tabs-session'
import { planImportedTabsForStartup, selectedImportedTabsSnapshot } from '@shared/profiles/imported-tabs-startup'
import { DEFAULT_PROFILE_COLOR_ID, isProfileColorId } from '@shared/profiles/palette'
import { DEFAULT_SEARCH_PROVIDER, type SearchProvider } from '@shared/navigation/intent'

import { getProfileRegistry, type ProfileRegistry } from '@main/features/profiles/registry/profile-registry'
import { buildProfilePartition } from '@main/features/profiles/registry/partition'
import { registerDownloadsForSession } from '@main/features/downloads/session'
import { registerFilePreviewProtocolForProfile } from '@main/features/files/file-preview-protocol'
import { registerDisplayMediaForSession } from '@main/features/profiles/session/display-media'
import { registerWebAuthnAccountSelectionForSession } from '@main/features/profiles/session/webauthn-accounts'
import { loadRadiusCoreExtensionForProfile } from '@main/features/radius-core-surfaces/loader'
import { registerRadiusWebUiResourceBundlesForProfile } from '@main/features/radius-webui-resource-bundles/loader'
import { readTabSessionProfile, writeTabSessionProfileSnapshot } from '@main/features/tabs/tab-session-store'
import { writeImportedTabsArchive } from './imported-tabs-archive-store'
import { sanitizeImportedChromiumPreferences } from './sanitize-imported-chromium-preferences'

type BrowserProfileMetadata = {
  name?: string
  avatar?: string
  storagePath?: string
  persistent?: boolean
  importedFrom?: string
  importedFromBrowser?: BrowserImportSource
  importedFromProfileName?: string
  importedFromWorkspaceName?: string
  pendingImportedTabsSnapshot?: BrowserShellImportedTabsSnapshot
  searchProvider?: SearchProvider
  allowChromeHistory?: boolean
  allowChromeSettings?: boolean
  allowChromeWebUI?: boolean
  import?: {
    success?: boolean
    sourceBrowser?: BrowserImportSource
    sourceProfileName?: string
    sourceWorkspaceName?: string
    sourcePath?: string
    targetPath?: string
    importedAtMs?: number
    imported?: string[]
    warnings?: string[]
    counts?: Partial<Record<string, number>>
    stores?: BrowserShellProfileImportStores
  }
}

type CreateOrImportOptions = {
  deferStartupTabs?: boolean
  id?: string
  importOperationId?: string
  name?: string
  avatar?: string
  color?: string
  chromeProfilePath?: string
  browserProfilePath?: string
  importedFrom?: string
  sourceBrowser?: BrowserImportSource
  sourceProfileName?: string
  sourceWorkspaceName?: string
  pendingImportedTabsSnapshot?: BrowserShellImportedTabsSnapshot
  importOptions?: BrowserShellProfileImportStores
  searchProvider?: SearchProvider
}

type BrowserProfileSession = Session & {
  getBrowserProfile?: () => BrowserProfileMetadata
  setSearchProviderPrefs?: (patch: { searchProvider?: SearchProvider }) => boolean
  setChromeHistoryEnabled?: (enabled: boolean) => void
  setChromeSettingsEnabled?: (enabled: boolean) => void
  setChromeWebUIEnabled?: (enabled: boolean) => void
  importStartupTabs?: (snapshot: StartupTabsSnapshot) => Promise<ImportResult>
}

const pendingStartupTabsImports = new Map<string, Promise<void>>()
const BROWSER_IMPORT_SOURCE_LABELS: Record<BrowserImportSource, string> = {
  aside: 'Aside', comet: 'Comet', edge: 'Edge', vivaldi: 'Vivaldi', chromium: 'Chromium', helium: 'Helium', zen: 'Zen',
  arc: 'Arc',
  dia: 'Dia',
  chrome: 'Chrome',
  brave: 'Brave',
  safari: 'Safari',
  firefox: 'Firefox',
}

const defaultDeps = {
  loadRadiusCoreExtensionForProfile,
  readTabSessionProfile,
  registerDisplayMediaForSession,
  registerDownloadsForSession,
  registerFilePreviewProtocolForProfile,
  registerRadiusWebUiResourceBundlesForProfile,
  registerWebAuthnAccountSelectionForSession,
  sanitizeImportedChromiumPreferences,
  session,
  startPreparingProfileBuiltIns,
  writeImportedTabsArchive,
  writeTabSessionProfileSnapshot,
}

/** What creating a profile touches outside this file. The app uses the defaults; a test passes its own. */
export type ProfileCreationDeps = typeof defaultDeps

export async function prepareProfileBuiltIns(
  profile: BrowserShellProfileRecord,
  deps: ProfileCreationDeps = defaultDeps,
): Promise<void> {
  const {
    loadRadiusCoreExtensionForProfile,
    registerFilePreviewProtocolForProfile,
    registerRadiusWebUiResourceBundlesForProfile,
  } = deps
  await registerFilePreviewProtocolForProfile(profile)
  await registerRadiusWebUiResourceBundlesForProfile(profile)
  await loadRadiusCoreExtensionForProfile(profile)
}

function startPreparingProfileBuiltIns(profile: BrowserShellProfileRecord): void {
  void prepareProfileBuiltIns(profile).catch((error) => {
    console.warn('[browser-shell:profiles] failed to prepare built-in Radius pages', error)
  })
}

function normalizeProfileName(name?: string, fallback = 'Profile'): string {
  const trimmed = name?.trim()
  return trimmed ? trimmed : fallback
}

function slugifyProfileName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug || 'profile'
}

function buildUniqueProfileId(name: string, registry: ProfileRegistry): string {
  const base = slugifyProfileName(name)
  let candidate = base
  while (registry.getProfile(candidate)) {
    candidate = `${base}-${randomUUID().slice(0, 8)}`
  }
  return candidate
}

function importedTabsSourceLabel(options: CreateOrImportOptions): string {
  if (options.sourceBrowser) return BROWSER_IMPORT_SOURCE_LABELS[options.sourceBrowser]
  if (options.chromeProfilePath) return BROWSER_IMPORT_SOURCE_LABELS.chrome
  return 'Browser'
}

function importOptionsWithoutNativeTabs(
  importOptions: BrowserShellProfileImportStores | undefined,
): BrowserShellProfileImportStores {
  return {
    ...importOptions,
    tabs: false,
    tabGroups: false,
  }
}

function toImportSummary(metadata: BrowserProfileMetadata): BrowserShellProfileImportSummary | undefined {
  if (!metadata.import) {
    return undefined
  }

  return {
    success: Boolean(metadata.import.success),
    sourceBrowser: metadata.import.sourceBrowser,
    sourceProfileName: metadata.import.sourceProfileName,
    sourceWorkspaceName: metadata.import.sourceWorkspaceName,
    sourcePath: metadata.import.sourcePath,
    targetPath: metadata.import.targetPath,
    importedAtMs: metadata.import.importedAtMs,
    imported: Array.isArray(metadata.import.imported) ? metadata.import.imported.map(String) : [],
    warnings: Array.isArray(metadata.import.warnings) ? metadata.import.warnings.map(String) : [],
    counts: metadata.import.counts as BrowserShellProfileImportSummary['counts'],
    stores: metadata.import.stores,
  }
}

function toProfileRecord(
  metadata: BrowserProfileMetadata,
  fallback: {
    id: string
    name: string
    avatar: string
    color: string
    partition: string
    createdAtMs: number
    importedFrom?: string
    importedFromBrowser?: BrowserImportSource
    importedFromProfileName?: string
    importedFromWorkspaceName?: string
    pendingImportedTabsSnapshot?: BrowserShellImportedTabsSnapshot
    searchProvider?: SearchProvider
  },
): BrowserShellProfileRecord {
  return {
    id: fallback.id,
    name: normalizeProfileName(metadata.name, fallback.name),
    avatar: metadata.avatar ?? fallback.avatar,
    partition: fallback.partition,
    createdAtMs: fallback.createdAtMs,
    importedFrom: metadata.importedFrom ?? fallback.importedFrom,
    importedFromBrowser: metadata.importedFromBrowser ?? fallback.importedFromBrowser,
    importedFromProfileName: metadata.importedFromProfileName ?? fallback.importedFromProfileName,
    importedFromWorkspaceName: metadata.importedFromWorkspaceName ?? fallback.importedFromWorkspaceName,
    storagePath: metadata.storagePath,
    allowChromeHistory: metadata.allowChromeHistory ?? true,
    allowChromeSettings: metadata.allowChromeSettings ?? true,
    allowChromeWebUI: metadata.allowChromeWebUI ?? true,
    importSummary: toImportSummary(metadata),
    pendingImportedTabsSnapshot: metadata.pendingImportedTabsSnapshot ?? fallback.pendingImportedTabsSnapshot,
    color: fallback.color,
    searchProvider: metadata.searchProvider ?? fallback.searchProvider,
  }
}

function createElectronProfileSession(options: {
  id: string
  name: string
  avatar: string
  chromeProfilePath?: string
  browserProfilePath?: string
  sourceBrowser?: BrowserImportSource
  sourceProfileName?: string
  sourceWorkspaceName?: string
  pendingImportedTabsSnapshot?: BrowserShellImportedTabsSnapshot
  importOptions?: BrowserShellProfileImportStores
  searchProvider?: SearchProvider
}, deps: ProfileCreationDeps): BrowserProfileSession {
  const { session } = deps
  const profileSessionFactory: typeof session & {
    createBrowserProfile?: (options: Record<string, unknown>) => BrowserProfileSession
  } = session
  const createBrowserProfile = profileSessionFactory.createBrowserProfile

  if (!createBrowserProfile) {
    throw new Error('This Electron build does not expose session.createBrowserProfile().')
  }

  return createBrowserProfile({
    id: options.id,
    name: options.name,
    avatar: options.avatar,
    metadata: {
      importedFromBrowser: options.sourceBrowser,
      importedFromProfileName: options.sourceProfileName,
      importedFromWorkspaceName: options.sourceWorkspaceName,
      pendingImportedTabsSnapshot: options.pendingImportedTabsSnapshot,
      searchProvider: options.searchProvider,
      import: options.sourceBrowser
        ? {
            sourceBrowser: options.sourceBrowser,
            sourceProfileName: options.sourceProfileName,
            sourceWorkspaceName: options.sourceWorkspaceName,
            stores: options.importOptions,
            imported: [],
            warnings: [],
          }
        : undefined,
    },
    sourceBrowser: options.sourceBrowser,
    browserProfilePath: options.browserProfilePath,
    chromeProfilePath: options.chromeProfilePath,
    importOptions: options.importOptions,
    allowChromeHistory: true,
    allowChromeSettings: true,
    allowChromeWebUI: true,
  })
}

function enableChromeInternalPages(
  browserSession: BrowserProfileSession,
  profileOrPartition: BrowserShellProfileRecord | string,
  deps: ProfileCreationDeps,
): BrowserProfileMetadata {
  const { registerDisplayMediaForSession, registerDownloadsForSession, registerWebAuthnAccountSelectionForSession } = deps
  browserSession.setChromeHistoryEnabled?.(true)
  browserSession.setChromeSettingsEnabled?.(true)
  browserSession.setChromeWebUIEnabled?.(true)
  registerDisplayMediaForSession(browserSession)
  registerWebAuthnAccountSelectionForSession(browserSession)
  registerDownloadsForSession(browserSession, profileOrPartition)
  return browserSession.getBrowserProfile?.() ?? {}
}

function applyDefaultSearchProvider(
  browserSession: BrowserProfileSession,
  searchProvider: SearchProvider | undefined,
): void {
  if (!searchProvider) return
  try {
    const applied = browserSession.setSearchProviderPrefs?.({ searchProvider })
    if (applied === false) {
      console.warn('[browser-shell:profiles] native default search provider was not changed')
    }
  } catch (error) {
    console.warn('[browser-shell:profiles] failed to set native default search provider', error)
  }
}

function toStartupTabsSnapshot(
  snapshot: BrowserShellImportedTabsSnapshot | undefined,
): StartupTabsSnapshot | null {
  if (!snapshot?.tabs.length) return null
  return {
    activeTabIndex: snapshot.activeTabIndex ?? undefined,
    tabs: snapshot.tabs.map((tab) => ({
      groupId: tab.groupId,
      pinned: tab.pinned,
      title: tab.title,
      url: tab.url,
      ...(tab.discarded === true ? { discarded: true } : {}),
      ...(tab.frozen === true ? { frozen: true } : {}),
      ...(typeof tab.autoDiscardable === 'boolean' ? { autoDiscardable: tab.autoDiscardable } : {}),
    })),
    groups: snapshot.groups.map((group) => ({
      collapsed: group.collapsed,
      id: group.id,
      name: group.name,
      pinned: group.pinned,
      tabIndexes: group.tabIndexes,
    })),
  }
}

function preloadStartupTabsForProfile(
  profileId: string,
  browserSession: BrowserProfileSession,
  snapshot: StartupTabsSnapshot | null,
): void {
  if (!snapshot) return
  if (typeof browserSession.importStartupTabs !== 'function') {
    throw new Error('This Electron build cannot import startup tabs. The import was not completed.')
  }

  const importPromise = browserSession
    .importStartupTabs(snapshot)
    .then((result) => {
      if (result.success === false) throw new Error('Native startup tab import failed. The import was not completed.')
    })
  // Keep the result until the orchestrator observes it, including a rejection
  // that settles before profile setup finishes. Legacy callers may not await it.
  void importPromise.catch(() => undefined)
  pendingStartupTabsImports.set(profileId, importPromise)
}

function seedImportedTabSessionForProfile(
  profileId: string,
  snapshot: BrowserShellImportedTabsSnapshot | undefined,
  registry: ProfileRegistry = getProfileRegistry(),
  deps: ProfileCreationDeps,
): void {
  const { writeTabSessionProfileSnapshot } = deps
  const tabSession = importedTabsSnapshotToTabSessionSnapshot(snapshot)
  if (!tabSession) return
  const written = writeTabSessionProfileSnapshot(profileId, {
    version: 3,
    windows: [{
      id: IMPORTED_STARTUP_WINDOW_ID,
      updatedAt: Date.now(),
      tabs: tabSession.tabs,
      groups: tabSession.groups,
      activeTabId: tabSession.activeTabId,
      ...(tabSession.layout ? { layout: tabSession.layout } : {}),
    }],
    lastActiveWindowId: IMPORTED_STARTUP_WINDOW_ID,
  }, registry)
  if (!written) throw new Error('The browser engine could not preserve all imported tabs.')
}

function createOrImportProfileInternal(
  options: CreateOrImportOptions,
  registry: ProfileRegistry = getProfileRegistry(),
  deps: ProfileCreationDeps,
): BrowserShellProfileRecord {
  const {
    registerDownloadsForSession,
    sanitizeImportedChromiumPreferences,
    startPreparingProfileBuiltIns,
    writeImportedTabsArchive,
  } = deps
  const createdAtMs = Date.now()
  const importPath = options.browserProfilePath ?? options.chromeProfilePath ?? options.importedFrom
  const fallbackName = importPath ? basename(importPath) : 'Profile'
  const name = normalizeProfileName(options.name, fallbackName)
  const avatar = options.avatar?.trim() ?? ''
  const id = options.id ?? buildUniqueProfileId(name, registry)
  if (options.importOperationId && registry.getProfile(id)) {
    throw new Error('The reserved import destination already exists. It was not overwritten.')
  }
  const partition = buildProfilePartition(id)
  // Reuse an explicit color when provided, otherwise use the shared profile
  // default. Existing persisted profiles without a color use the same fallback
  // at read time too, see resolveProfileColor().
  const color = options.color && isProfileColorId(options.color)
    ? options.color
    : DEFAULT_PROFILE_COLOR_ID
  const searchProvider = options.searchProvider ??
    (importPath ? undefined : DEFAULT_SEARCH_PROVIDER)
  const importedTabsPlan = planImportedTabsForStartup(options.pendingImportedTabsSnapshot, {
    createdAtMs,
    sourceLabel: importedTabsSourceLabel(options),
  })
  // Recovery data is not a restore trigger. Archive the complete source before
  // creating a cookie-gated Profile, never put it in pending/native metadata.
  if (options.deferStartupTabs && importedTabsPlan.archiveSnapshot &&
    !writeImportedTabsArchive(id, options.pendingImportedTabsSnapshot)) {
    throw new Error('Couldn’t preserve the original tabs for recovery. The import was not started.')
  }
  const startupImportedTabsSnapshot = options.deferStartupTabs ? undefined : importedTabsPlan.startupSnapshot
  const importOptions = importPath
    ? importOptionsWithoutNativeTabs(options.importOptions)
    : options.importOptions

  const browserSession = createElectronProfileSession({
    id,
    name,
    avatar,
    browserProfilePath: options.browserProfilePath,
    chromeProfilePath: options.chromeProfilePath,
    sourceBrowser: options.sourceBrowser,
    sourceProfileName: options.sourceProfileName,
    sourceWorkspaceName: options.sourceWorkspaceName,
    pendingImportedTabsSnapshot: startupImportedTabsSnapshot,
    importOptions,
    searchProvider,
  }, deps)
  if (importPath) {
    const importedStoragePath = browserSession.getBrowserProfile?.().storagePath
    if (importedStoragePath) {
      try {
        sanitizeImportedChromiumPreferences(importedStoragePath)
      } catch {
        console.warn('[browser-shell:profiles] failed to sanitize imported Chromium preferences')
      }
    }
  }
  applyDefaultSearchProvider(browserSession, searchProvider)

  const metadata = enableChromeInternalPages(browserSession, partition, deps)
  const startupTabsSnapshot = toStartupTabsSnapshot(startupImportedTabsSnapshot)
  preloadStartupTabsForProfile(id, browserSession, startupTabsSnapshot)
  const record = toProfileRecord(metadata, {
    id,
    name,
    avatar,
    color,
    partition,
    createdAtMs,
    importedFrom: importPath,
    importedFromBrowser: options.sourceBrowser,
    importedFromProfileName: options.sourceProfileName,
    importedFromWorkspaceName: options.sourceWorkspaceName,
    pendingImportedTabsSnapshot: startupImportedTabsSnapshot,
    searchProvider,
  })
  if (options.deferStartupTabs) delete record.pendingImportedTabsSnapshot
  if (options.importOperationId) record.importOperationId = options.importOperationId
  registerDownloadsForSession(browserSession, record)
  startPreparingProfileBuiltIns(record)

  const persistedProfile = registry.upsertProfile(record)
  if (!options.deferStartupTabs && importedTabsPlan.archiveSnapshot
    && !writeImportedTabsArchive(persistedProfile.id, importedTabsPlan.archiveSnapshot)) {
    throw new Error('The imported tab recovery archive could not be saved.')
  }
  seedImportedTabSessionForProfile(persistedProfile.id, startupImportedTabsSnapshot, registry, deps)
  return persistedProfile
}

export async function waitForImportedStartupTabs(profileId: string): Promise<void> {
  try {
    await pendingStartupTabsImports.get(profileId)
  } finally {
    pendingStartupTabsImports.delete(profileId)
  }
}

/** Called after the selected cookie import attempt settles. Uses the same native seed
 * and preload primitives as normal imports; no renderer restore simulation.
 * Native persistence precedes Profile persistence: a thrown error does not
 * imply that no tabs were saved, nor that native rollback was verified. */
export async function publishDeferredImportedStartupTabs(
  profile: BrowserShellProfileRecord,
  sourceSnapshot: BrowserShellImportedTabsSnapshot | undefined,
  registry: ProfileRegistry = getProfileRegistry(),
  deps: ProfileCreationDeps = defaultDeps,
): Promise<BrowserShellProfileRecord> {
  const { readTabSessionProfile, session } = deps
  const { startupSnapshot } = planImportedTabsForStartup(sourceSnapshot)
  if (!startupSnapshot) return profile
  const current = registry.getProfile(profile.id)
  if (!current) throw new Error('The imported Profile no longer exists. Its tab recovery archive was retained.')
  // Profile creation and secret import yield. A user may have opened this new
  // Profile meanwhile; never replace sessions they have already created.
  const previous = readTabSessionProfile(profile.id, true, registry)
  if (previous?.windows.length) throw new Error('This Profile already has browser tabs. Imported tabs remain in the recovery archive.')
  seedImportedTabSessionForProfile(profile.id, startupSnapshot, registry, deps)
  const published = registry.upsertProfile({ ...current, pendingImportedTabsSnapshot: startupSnapshot })
  preloadStartupTabsForProfile(profile.id, session.fromPartition(profile.partition) as BrowserProfileSession, toStartupTabsSnapshot(startupSnapshot))
  await waitForImportedStartupTabs(profile.id)
  return published
}

export function enableChromeInternalPagesForProfile(
  profileId: string,
  registry: ProfileRegistry = getProfileRegistry(),
  deps: ProfileCreationDeps = defaultDeps,
): BrowserShellProfileRecord | null {
  const { registerDownloadsForSession, session, startPreparingProfileBuiltIns } = deps
  const profile = registry.getProfile(profileId)
  if (!profile) {
    return null
  }

  const browserSession = session.fromPartition(profile.partition) as BrowserProfileSession
  const metadata = enableChromeInternalPages(browserSession, profile, deps)
  registerDownloadsForSession(browserSession, profile)
  startPreparingProfileBuiltIns(profile)
  return registry.upsertProfile({
    ...profile,
    allowChromeHistory: metadata.allowChromeHistory ?? true,
    allowChromeSettings: metadata.allowChromeSettings ?? true,
    storagePath: metadata.storagePath ?? profile.storagePath,
  })
}

export function enableChromeInternalPagesForAllProfiles(
  registry: ProfileRegistry = getProfileRegistry(),
  deps: ProfileCreationDeps = defaultDeps,
): BrowserShellProfileRecord[] {
  return registry
    .listProfiles()
    .map((profile) => enableChromeInternalPagesForProfile(profile.id, registry, deps))
    .filter((profile): profile is BrowserShellProfileRecord => profile !== null)
}

export function createProfile(
  input: CreateProfileInput = {},
  registry: ProfileRegistry = getProfileRegistry(),
  deps: ProfileCreationDeps = defaultDeps,
): BrowserShellProfileRecord {
  return createOrImportProfileInternal(
    {
      name: input.name,
      avatar: input.avatar,
      color: input.color,
      searchProvider: DEFAULT_SEARCH_PROVIDER,
    },
    registry,
    deps,
  )
}

export function importChromeProfile(
  input: ImportChromeProfileInput,
  registry: ProfileRegistry = getProfileRegistry(),
  deps: ProfileCreationDeps = defaultDeps,
): BrowserShellProfileRecord {
  return createOrImportProfileInternal(
    {
      name: input.name,
      avatar: input.avatar,
      chromeProfilePath: input.chromeProfilePath,
      importOptions: input.importOptions,
    },
    registry,
    deps,
  )
}

export function importBrowserProfile(
  input: ImportBrowserProfileInput,
  registry: ProfileRegistry = getProfileRegistry(),
  options: { deferStartupTabs?: boolean; id?: string; operationId?: string } = {},
  deps: ProfileCreationDeps = defaultDeps,
): BrowserShellProfileRecord {
  const chromiumCompatible = isChromiumImportSource(input.sourceBrowser)
  const safeImportOptions: BrowserShellProfileImportStores = {
    ...input.importOptions,
    tabs: false,
    tabGroups: false,
    cookies: false,
    passwords: false,
    extensions: false,
  }
  return createOrImportProfileInternal(
    {
      deferStartupTabs: options.deferStartupTabs,
      id: options.id,
      importOperationId: options.operationId,
      name: input.name ?? input.sourceWorkspaceName ?? input.sourceProfileName,
      avatar: input.avatar,
      browserProfilePath: chromiumCompatible ? input.sourceProfilePath : undefined,
      importedFrom: input.sourceProfilePath,
      sourceBrowser: input.sourceBrowser,
      // Safari imports create a fresh engine profile: they do not import search
      // preferences. Initialize it like a blank profile, not the engine fallback.
      searchProvider: input.sourceBrowser === 'safari' ? DEFAULT_SEARCH_PROVIDER : undefined,
      sourceProfileName: input.sourceProfileName,
      sourceWorkspaceName: input.sourceWorkspaceName,
      pendingImportedTabsSnapshot: selectedImportedTabsSnapshot(input.pendingImportedTabsSnapshot, input.importOptions),
      importOptions: safeImportOptions,
    },
    registry,
    deps,
  )
}

export function consumePendingImportedTabs(
  profileId: string,
  registry: ProfileRegistry = getProfileRegistry(),
): void {
  const profile = registry.getProfile(profileId)
  if (!profile?.pendingImportedTabsSnapshot) return
  const { pendingImportedTabsSnapshot: _pendingImportedTabsSnapshot, ...rest } = profile
  registry.upsertProfile(rest)
}

export function ensureProfileRecord(
  options: CreateOrImportOptions,
  registry: ProfileRegistry = getProfileRegistry(),
  deps: ProfileCreationDeps = defaultDeps,
): BrowserShellProfileRecord {
  return createOrImportProfileInternal(options, registry, deps)
}
