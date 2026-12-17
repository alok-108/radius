import assert from 'node:assert/strict'
import test from 'node:test'
import '../helpers/electron.ts'
import * as sources from '../../src/shared/profiles/import-sources'
import { DEFAULT_PROFILE_COLOR_ID } from '../../src/shared/profiles/palette'
import { DEFAULT_SEARCH_PROVIDER, getSearchProviderById, type SearchProvider } from '../../src/shared/navigation/intent'
import type { BrowserImportOrchestratorDeps } from '../../src/main/features/profiles/import/browser-import-orchestrator'
import type { ProfileCreationDeps } from '../../src/main/features/profiles/import/create-or-import-profile'
import type { ProfileRegistry } from '../../src/main/features/profiles/registry/profile-registry'
import type { BrowserShellImportedTabsSnapshot, BrowserShellProfileRecord, ImportBrowserProfileInput } from '../../src/shared/profiles/contracts'

// The real profile-creation and import modules, with injected IO (same approach
// as deferred-startup-publication.test.ts). Nothing touches Electron or disk.
const profileCreation = await import('../../src/main/features/profiles/import/create-or-import-profile')
const importOrchestrator = await import('../../src/main/features/profiles/import/browser-import-orchestrator')

function input(): ImportBrowserProfileInput {
  return { name: 'Synthetic', sourceBrowser: 'chrome', sourceProfileName: 'Original account',
    sourceProfilePath: '/synthetic/profile',
    pendingImportedTabsSnapshot: { version: 1, tabs: [{ url: 'https://synthetic.invalid/', pinned: false }], groups: [], activeTabIndex: 0 },
    importOptions: { cookies: false, passwords: false, creditCards: false, tabs: true, tabGroups: true, extensions: false },
  }
}

function fixture(nativeSearchProvider?: SearchProvider) {
  const events: string[] = []
  const stages: string[] = []
  const failures: Array<{ source: string; stage: string; message: string }> = []
  const searchPrefs: unknown[] = []
  const createOptions: Array<Record<string, unknown>> = []
  const records = new Map<string, BrowserShellProfileRecord>()
  let releasePreload: () => void = () => {}
  let builtInsFail = false
  const registry = {
    getProfile: (id: string) => records.get(id),
    upsertProfile(profile: BrowserShellProfileRecord) {
      records.set(profile.id, structuredClone(profile)); return structuredClone(profile)
    },
  } as unknown as ProfileRegistry
  const browserSession = {
    getBrowserProfile: () => ({ name: 'Synthetic', searchProvider: nativeSearchProvider,
      import: { success: true, imported: [], warnings: [] } }),
    setSearchProviderPrefs: (patch: unknown) => { searchPrefs.push(patch); return true },
    importStartupTabs: () => {
      events.push('preload-start')
      return new Promise<{ success: boolean }>((done) => {
        releasePreload = () => { events.push('preload-done'); done({ success: true }) }
      })
    },
  }
  const creationDeps = {
    loadRadiusCoreExtensionForProfile() { if (builtInsFail) throw new Error('synthetic built-ins failure') },
    readTabSessionProfile: () => null,
    registerDisplayMediaForSession() {},
    registerDownloadsForSession() {},
    registerFilePreviewProtocolForProfile() {},
    registerRadiusWebUiResourceBundlesForProfile() {},
    registerWebAuthnAccountSelectionForSession() {},
    sanitizeImportedChromiumPreferences() {},
    session: {
      createBrowserProfile(options: Record<string, unknown>) { createOptions.push(options); return browserSession },
      fromPartition: () => browserSession,
    },
    startPreparingProfileBuiltIns() {},
    writeImportedTabsArchive: () => true,
    writeTabSessionProfileSnapshot: () => true,
  } as unknown as ProfileCreationDeps
  const unused = (name: string) => () => { throw new Error(`${name} is not part of a single-account import`) }
  const orchestratorDeps = {
    attachImportedSpace: unused('attachImportedSpace'),
    captureBrowserImportFailure(source: string, stage: string, _stores: unknown, error: unknown) {
      failures.push({ source, stage, message: error instanceof Error ? error.message : String(error) })
    },
    captureBrowserImportStage(source: string, stage: string) { stages.push(`${source}:${stage}`) },
    fingerprintBrowserImport: unused('fingerprintBrowserImport'),
    fingerprintImportedNativeSession: unused('fingerprintImportedNativeSession'),
    getBrowserImportReceiptStore: unused('getBrowserImportReceiptStore'),
    getChromiumCookiePathForProfile: () => '/synthetic/cookies',
    getProfileRegistry: () => registry,
    getSpaceRegistry: unused('getSpaceRegistry'),
    importBrowserExtensionsToProfile: async () => ({ importedCount: 0, skippedCount: 0, warnings: [] }),
    importBrowserProfile: (request: ImportBrowserProfileInput, profiles: ProfileRegistry, options: Parameters<typeof profileCreation.importBrowserProfile>[2]) =>
      profileCreation.importBrowserProfile(request, profiles, options, creationDeps),
    importBrowserSecretsToProfile: async () => ({ imported: [], counts: {}, skipped: {}, warnings: [] }),
    importChromiumBookmarksToProfile: async () => ({ count: 0, warnings: [] }),
    importCookiesToProfile: async () => ({ importedCount: 0, skippedCount: 0, warnings: [] }),
    importFirefoxProfileToProfile: async () => ({ imported: [], counts: {}, warnings: [] }),
    importSafariArchiveToProfile: async () => ({ imported: [], counts: {}, warnings: [] }),
    importSafariDirectToProfile: async () => ({ imported: [], counts: {}, warnings: [] }),
    orderImportedSpaces: unused('orderImportedSpaces'),
    prepareBrowserImportSource: unused('prepareBrowserImportSource'),
    prepareProfileBuiltIns: (profile: BrowserShellProfileRecord) => profileCreation.prepareProfileBuiltIns(profile, creationDeps),
    publishDeferredImportedStartupTabs: (profile: BrowserShellProfileRecord, snapshot: BrowserShellImportedTabsSnapshot | undefined, profiles: ProfileRegistry) =>
      profileCreation.publishDeferredImportedStartupTabs(profile, snapshot, profiles, creationDeps),
    registerDownloadsForSession() {},
    waitForImportProfileStageYield: async () => {},
    waitForImportedStartupTabs: profileCreation.waitForImportedStartupTabs,
  } as unknown as BrowserImportOrchestratorDeps
  const creation = {
    createProfile: (request: Parameters<typeof profileCreation.createProfile>[0]) =>
      profileCreation.createProfile(request, registry, creationDeps),
    importBrowserProfile: (request: ImportBrowserProfileInput) =>
      profileCreation.importBrowserProfile(request, registry, {}, creationDeps),
    ensureProfileRecord: (options: Parameters<typeof profileCreation.ensureProfileRecord>[0]) =>
      profileCreation.ensureProfileRecord(options, registry, creationDeps),
    enableChromeInternalPagesForProfile: (id: string) =>
      profileCreation.enableChromeInternalPagesForProfile(id, registry, creationDeps),
  }
  const orchestrator = {
    runSingleBrowserImport: (request: ImportBrowserProfileInput) =>
      importOrchestrator.runSingleBrowserImport(request, undefined, registry, undefined, orchestratorDeps),
  }
  return { events, stages, failures, searchPrefs, createOptions, creation, orchestrator,
    releasePreload: () => releasePreload(), failBuiltIns: () => { builtInsFail = true } }
}

const tick = () => new Promise((done) => setTimeout(done, 0))

test('a new blank profile uses Google search, both in its record and in the engine preferences', () => {
  const f = fixture()
  const profile = f.creation.createProfile({ name: 'Blank' })
  assert.deepEqual(profile.searchProvider, DEFAULT_SEARCH_PROVIDER)
  assert.deepEqual(JSON.parse(JSON.stringify(f.searchPrefs)), [{ searchProvider: DEFAULT_SEARCH_PROVIDER }])
})

test('a new profile keeps a valid chosen color and otherwise gets the shared default color', () => {
  const f = fixture()
  assert.equal(f.creation.createProfile({ name: 'Chosen', color: 'purple' }).color, 'purple')
  assert.equal(f.creation.createProfile({ name: 'Unknown', color: 'not-a-profile-color' }).color, DEFAULT_PROFILE_COLOR_ID)
  assert.equal(f.creation.createProfile({ name: 'Unset' }).color, DEFAULT_PROFILE_COLOR_ID)
  assert.equal(f.creation.importBrowserProfile(input()).color, DEFAULT_PROFILE_COLOR_ID)
})

test('an imported profile keeps the search engine it brought instead of being forced to Google', () => {
  const f = fixture()
  const profile = f.creation.importBrowserProfile(input())
  assert.equal(profile.searchProvider, undefined)
  assert.deepEqual(f.searchPrefs, [])
})

// These are production-module unit regressions, not packaged-app/UI evidence.
for (const sourceProfilePath of ['/synthetic/Library/Safari', '/synthetic/Safari Export.zip']) {
  test(`a new Safari import defaults to Google without imported search preferences (${sourceProfilePath})`, () => {
    const f = fixture()
    const profile = f.creation.importBrowserProfile({ ...input(), sourceBrowser: 'safari', sourceProfilePath })
    assert.equal(f.createOptions[0].browserProfilePath, undefined,
      'Safari does not copy a Chromium profile containing a selected search engine')
    assert.deepEqual(profile.searchProvider, DEFAULT_SEARCH_PROVIDER)
    assert.deepEqual(JSON.parse(JSON.stringify(f.searchPrefs)), [{ searchProvider: DEFAULT_SEARCH_PROVIDER }])
  })
}

for (const sourceBrowser of Object.keys(sources.CHROMIUM_IMPORT_SOURCES) as sources.ChromiumImportSource[]) {
  test(`${sourceBrowser} import retains an explicitly imported DuckDuckGo selection`, () => {
    const provider = getSearchProviderById('duckduckgo')!
    const f = fixture(provider)
    const profile = f.creation.importBrowserProfile({ ...input(), sourceBrowser })
    assert.deepEqual(profile.searchProvider, provider)
    assert.deepEqual(f.searchPrefs, [], 'an imported choice must not be replaced with a default')
  })
}

test('an explicit provider supplied when ensuring a Safari profile is not replaced with Google', () => {
  const provider = getSearchProviderById('bing')!
  const f = fixture()
  const profile = f.creation.ensureProfileRecord({ name: 'Explicit', sourceBrowser: 'safari',
    importedFrom: '/synthetic/Library/Safari', searchProvider: provider })
  assert.deepEqual(profile.searchProvider, provider)
  assert.deepEqual(JSON.parse(JSON.stringify(f.searchPrefs)), [{ searchProvider: provider }])
})

test('reopening a Safari profile preserves a user-selected search provider without resetting native preferences', () => {
  const provider = getSearchProviderById('duckduckgo')!
  const f = fixture(provider)
  const profile = f.creation.ensureProfileRecord({ name: 'Existing', sourceBrowser: 'safari',
    importedFrom: '/synthetic/Library/Safari', searchProvider: provider })
  f.searchPrefs.length = 0
  const reopened = f.creation.enableChromeInternalPagesForProfile(profile.id)
  assert.deepEqual(reopened?.searchProvider, provider)
  assert.deepEqual(f.searchPrefs, [])
})

test('a Chromium import that names no stores asks the engine to copy history from the source profile', async () => {
  const f = fixture()
  const run = f.orchestrator.runSingleBrowserImport({ ...input(), importOptions: undefined })
  for (let i = 0; i < 5; i += 1) await tick()
  f.releasePreload()
  await run
  assert.equal(f.createOptions.length, 1)
  assert.equal(f.createOptions[0].browserProfilePath, '/synthetic/profile')
  assert.equal((f.createOptions[0].importOptions as { history?: boolean }).history, true)
})

test('an import does not finish until its startup tabs have been preloaded into the engine', async () => {
  const f = fixture()
  let finished = false
  const run = f.orchestrator.runSingleBrowserImport(input()).then((result) => { finished = true; return result })
  for (let i = 0; i < 5; i += 1) await tick()
  assert.ok(f.events.includes('preload-start'))
  assert.equal(finished, false, 'the wizard must not close while startup tabs are still loading')
  f.releasePreload()
  const result = await run
  assert.ok(result.profile)
  assert.deepEqual(f.events, ['preload-start', 'preload-done'])
})

test('a successful import reports every lifecycle stage for its source, ending in complete', async () => {
  const f = fixture()
  const run = f.orchestrator.runSingleBrowserImport(input())
  for (let i = 0; i < 5; i += 1) await tick()
  f.releasePreload()
  await run
  assert.deepEqual(f.stages.slice(0, 3), ['chrome:profile-create', 'chrome:startup-tabs', 'chrome:profile-built-ins'])
  assert.equal(f.stages.at(-1), 'chrome:complete')
  assert.deepEqual(f.failures, [])
})

test('an import failure is reported once with the stage it failed in', async () => {
  const f = fixture()
  f.failBuiltIns()
  const run = f.orchestrator.runSingleBrowserImport(input())
  for (let i = 0; i < 5; i += 1) await tick()
  f.releasePreload()
  await run.catch(() => undefined)
  assert.deepEqual(f.failures.map(({ source, stage }) => `${source}:${stage}`), ['chrome:profile-built-ins'])
  assert.equal(f.stages.includes('chrome:complete'), false)
})
