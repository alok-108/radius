import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import '../helpers/electron.ts'
import { browserImportWindowRestore } from '../../src/main/features/profiles/import/browser-import-window-restore'
import type { BrowserImportOrchestratorDeps } from '../../src/main/features/profiles/import/browser-import-orchestrator'
import type { BrowserSecretImportResult } from '../../src/main/features/profiles/import/browser-secret-import'
import type { ProfileCreationDeps } from '../../src/main/features/profiles/import/create-or-import-profile'
import type { ProfileRegistry } from '../../src/main/features/profiles/registry/profile-registry'
import type { BrowserShellProfileRecord, BrowserShellImportedTabsSnapshot, ImportBrowserProfileInput } from '../../src/shared/profiles/contracts'
import type { BrowserShellProfileTabSessionSnapshot } from '../../src/shared/tabs/tab-session'

// The real profile-creation and import modules, with injected IO. All
// Profile/session/archive data stays in memory.
const profileCreation = await import('../../src/main/features/profiles/import/create-or-import-profile')
const importOrchestrator = await import('../../src/main/features/profiles/import/browser-import-orchestrator')

const original: BrowserShellImportedTabsSnapshot = {
  version: 1,
  sourceIsAuthoritative: true, warnings: ['Synthetic source metadata'],
  tabs: [{ url: 'https://synthetic.invalid/pinned', pinned: true, sourceId: 'source-tab', sourceSection: 'favorites' }],
  groups: [], activeTabIndex: 0,
}
function input(cookies = true): ImportBrowserProfileInput {
  return { name: 'Synthetic', sourceBrowser: 'chrome', sourceProfileName: 'Original account',
    sourceWorkspaceName: 'Original Space', sourceProfilePath: '/synthetic/profile',
    pendingImportedTabsSnapshot: structuredClone(original),
    importOptions: { cookies, passwords: false, creditCards: false, tabs: true, tabGroups: true, extensions: false },
  }
}
function complete(count = 0): BrowserSecretImportResult {
  return { imported: count ? ['cookies'] : [], counts: { cookies: count }, skipped: { cookies: 0 }, warnings: [], warningDetails: [] }
}

function fixture() {
  const events: string[] = []
  const records = new Map<string, BrowserShellProfileRecord>()
  const archives = new Map<string, BrowserShellImportedTabsSnapshot>()
  const sessions = new Map<string, BrowserShellProfileTabSessionSnapshot>()
  let archiveWorks = true, seedWorks = true, pendingProfileWorks = true
  let createOptions: Record<string, unknown> | undefined
  let cookies: () => Promise<BrowserSecretImportResult> = async () => complete()
  let passwords: () => Promise<BrowserSecretImportResult> = async () => ({ imported: [], counts: {}, skipped: {}, warnings: [] })
  const registry = {
    getProfile: (id: string) => records.get(id),
    upsertProfile(profile: BrowserShellProfileRecord) {
      if (profile.pendingImportedTabsSnapshot) events.push('pending')
      if (profile.pendingImportedTabsSnapshot && !pendingProfileWorks) throw new Error('Synthetic Profile persistence failure')
      records.set(profile.id, structuredClone(profile))
      return structuredClone(profile)
    },
  } as unknown as ProfileRegistry
  const browserSession = {
    getBrowserProfile: () => ({ name: 'Synthetic', import: {
      success: true, imported: [], warnings: [], stores: createOptions?.importOptions,
    } }),
    importStartupTabs: async () => { events.push('preload'); return { success: true } },
  }
  const creationDeps = {
    loadRadiusCoreExtensionForProfile() {},
    readTabSessionProfile: (id: string) => sessions.get(id) ?? null,
    registerDisplayMediaForSession() {},
    registerDownloadsForSession() {},
    registerFilePreviewProtocolForProfile() {},
    registerRadiusWebUiResourceBundlesForProfile() {},
    registerWebAuthnAccountSelectionForSession() {},
    sanitizeImportedChromiumPreferences() {},
    session: {
      createBrowserProfile(options: Record<string, unknown>) { events.push('create'); createOptions = options; return browserSession },
      fromPartition: () => browserSession,
    },
    startPreparingProfileBuiltIns() {},
    writeImportedTabsArchive(id: string, snapshot?: BrowserShellImportedTabsSnapshot) {
      if (!snapshot) return false
      events.push('archive')
      if (!archiveWorks) return false
      archives.set(id, structuredClone(snapshot)); return true
    },
    writeTabSessionProfileSnapshot(id: string, snapshot: BrowserShellProfileTabSessionSnapshot) {
      events.push('seed')
      if (!seedWorks) return false
      sessions.set(id, structuredClone(snapshot)); return true
    },
  } as unknown as ProfileCreationDeps
  const unused = (name: string) => () => { throw new Error(`${name} is not part of a single-account import`) }
  const orchestratorDeps = {
    attachImportedSpace: unused('attachImportedSpace'),
    captureBrowserImportFailure() {},
    captureBrowserImportStage() {},
    fingerprintBrowserImport: unused('fingerprintBrowserImport'),
    fingerprintImportedNativeSession: unused('fingerprintImportedNativeSession'),
    getBrowserImportReceiptStore: unused('getBrowserImportReceiptStore'),
    getChromiumCookiePathForProfile: () => '/synthetic/cookies',
    getProfileRegistry: () => registry,
    getSpaceRegistry: unused('getSpaceRegistry'),
    importBrowserExtensionsToProfile: async () => ({ importedCount: 0, skippedCount: 0, warnings: [] }),
    importBrowserProfile: (request: ImportBrowserProfileInput, profiles: ProfileRegistry, options: Parameters<typeof profileCreation.importBrowserProfile>[2]) =>
      profileCreation.importBrowserProfile(request, profiles, options, creationDeps),
    async importBrowserSecretsToProfile(options: { stores: { cookies?: boolean; passwords?: boolean } }) {
      if (options.stores.cookies) {
        assert.equal(options.stores.passwords, undefined, 'cookie evidence must be isolated from other secret categories')
        events.push('cookies-start'); const result = await cookies(); events.push('cookies-complete'); return result
      }
      events.push('passwords'); return passwords()
    },
    importChromiumBookmarksToProfile: async () => ({ count: 0, warnings: [] }),
    async importCookiesToProfile() {
      events.push('cookies-start'); const result = await cookies(); events.push('cookies-complete')
      return { importedCount: result.counts.cookies, skippedCount: result.skipped.cookies ?? 0, warnings: result.warnings, warningDetails: result.warningDetails }
    },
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
    createProfile: (request: Parameters<typeof profileCreation.createProfile>[0]) => profileCreation.createProfile(request, registry, creationDeps),
    enableChromeInternalPagesForProfile: (id: string) => profileCreation.enableChromeInternalPagesForProfile(id, registry, creationDeps),
  }
  const orchestrator = {
    runSingleBrowserImport: (request: ImportBrowserProfileInput) =>
      importOrchestrator.runSingleBrowserImport(request, undefined, registry, undefined, orchestratorDeps),
  }
  return { events, records, archives, sessions, creation, orchestrator,
    createOptions: () => createOptions,
    cookies: (run: typeof cookies) => { cookies = run },
    passwords: (run: typeof passwords) => { passwords = run },
    failArchive: () => { archiveWorks = false }, failSeed: () => { seedWorks = false },
    failPendingProfile: () => { pendingProfileWorks = false },
  }
}

test('cookie-selected import archives the original but publishes nothing while cookies are pending', async () => {
  const f = fixture()
  let finish!: (result: BrowserSecretImportResult) => void
  f.cookies(() => new Promise(resolve => { finish = resolve }))
  const work = f.orchestrator.runSingleBrowserImport(input())
  await new Promise(setImmediate)
  assert.ok(f.events.includes('cookies-start'))
  assert.ok(!f.events.some(event => ['pending', 'seed', 'preload'].includes(event)))
  assert.equal((f.createOptions()?.metadata as Record<string, unknown>).pendingImportedTabsSnapshot, undefined)
  assert.deepEqual([...f.archives.values()], [original])
  assert.equal([...f.records.values()][0].pendingImportedTabsSnapshot, undefined)
  finish(complete(2))
  const result = await work
  assert.ok(result.profile?.pendingImportedTabsSnapshot)
  assert.ok(f.events.indexOf('cookies-complete') < f.events.indexOf('seed'))
  assert.ok(f.events.indexOf('cookies-complete') < f.events.indexOf('preload'))
  assert.ok(f.events.indexOf('cookies-complete') < f.events.indexOf('pending'))
  assert.equal(result.summary.counts?.tabs, 1)
  assert.equal(result.summary.counts?.cookies, 2)
  assert.equal(result.summary.stores?.cookies, true)
  assert.equal(result.summary.sourceProfileName, 'Original account')
  assert.equal(result.summary.sourceWorkspaceName, 'Original Space')
})

for (const cookies of [false, true]) test(`group-only imports archive and seed folders with cookies ${cookies ? 'selected' : 'deselected'}`, async () => {
  const f = fixture(), request = input(cookies)
  request.pendingImportedTabsSnapshot = { version: 1, tabs: [], activeTabIndex: null, groups: [
    { id: 'empty', name: 'Empty folder', collapsed: true, createdAt: 1, tabIndexes: [] },
  ] }
  const result = await f.orchestrator.runSingleBrowserImport(request)
  assert.equal(result.summary.success, true)
  assert.equal(result.summary.counts?.tabGroups, 1)
  assert.ok(result.summary.imported.includes('tabGroups'))
  assert.deepEqual([...f.archives.values()], [request.pendingImportedTabsSnapshot])
  const native = f.sessions.get(result.profile!.id)!.windows[0]
  assert.equal(native.tabs.length, 0)
  assert.equal(native.groups[0].id, 'empty')
  assert.equal(native.groups[0].preserveWhenEmpty, true)
  assert.equal(result.profile?.pendingImportedTabsSnapshot?.groups.length, 1)
  if (cookies) assert.ok(f.events.indexOf('cookies-complete') < f.events.indexOf('seed'))
  assert.ok(!f.events.includes('preload'), 'no phantom page should be loaded for empty folders')
})

test('group-only archive failure aborts a cookie-gated import before Profile creation', async () => {
  const f = fixture(), request = input()
  request.pendingImportedTabsSnapshot = { version: 1, tabs: [], activeTabIndex: null, groups: [
    { id: 'empty', name: 'Empty folder', collapsed: true, createdAt: 1, tabIndexes: [] },
  ] }
  f.failArchive()
  const result = await f.orchestrator.runSingleBrowserImport(request)
  assert.equal(result.summary.success, false)
  assert.equal(f.records.size, 0)
  assert.ok(!f.events.includes('create') && !f.events.includes('cookies-start'))
})

const unverifiedCookies: Array<[string, BrowserSecretImportResult]> = [
  ['missing verification count', { ...complete(), counts: {} }],
  ['rejected cookies', { ...complete(1), skipped: { cookies: 1 } }],
  ['warning', { ...complete(), warnings: ['Synthetic failure'] }],
  ['warning detail', { ...complete(), warningDetails: [{ surface: 'cookies' as const, reason: 'Synthetic failure' }] }],
]
for (const [name, cookieResult] of unverifiedCookies) {
  test(`${name} retains tabs after the cookie attempt and reports partial sign-in facts`, async () => {
    const f = fixture()
    f.cookies(async () => cookieResult)
    const result = await f.orchestrator.runSingleBrowserImport(input())
    assert.ok(result.profile)
    assert.equal(result.summary.success, true, 'profile exists, but warnings make the outcome partial')
    assert.ok(result.summary.warnings.some(w => w.includes('sign in again')))
    assert.equal(result.summary.status, 'partial')
    assert.equal(result.tabsReady, true)
    assert.equal(result.summary.imported.includes('tabs'), true)
    assert.equal(result.summary.counts?.tabs, 1)
    assert.ok(f.events.indexOf('cookies-complete') < f.events.indexOf('seed'))
    assert.equal(f.sessions.get(result.profile.id)?.windows[0].tabs.length, 1)
    assert.deepEqual([...f.archives.values()], [original])
  })
}

test('cookie exception is partial and other optional secrets cannot certify cookie success', async () => {
  const f = fixture()
  f.cookies(async () => { throw new Error('Synthetic key denial') })
  const selected = input(); selected.importOptions!.passwords = true
  const result = await f.orchestrator.runSingleBrowserImport(selected)
  assert.ok(result.profile)
  assert.ok(f.events.includes('passwords'))
  assert.equal(result.summary.stores?.passwords, true)
  assert.ok(f.events.includes('seed'))
  assert.equal(result.tabsReady, true)
  assert.deepEqual([...f.archives.values()], [original])
})

test('verified empty cookie source permits publication despite unrelated password warnings', async () => {
  const f = fixture()
  f.passwords(async () => ({ imported: [], counts: { passwords: 0 }, skipped: {}, warnings: ['Synthetic password denial'] }))
  const selected = input(); selected.importOptions!.passwords = true
  const result = await f.orchestrator.runSingleBrowserImport(selected)
  assert.ok(result.profile?.pendingImportedTabsSnapshot)
  assert.equal(result.summary.counts?.tabs, 1)
  assert.equal(result.summary.stores?.cookies, true)
  assert.equal(result.summary.stores?.passwords, true)
})

for (const browser of ['safari', 'firefox'] as const) {
  test(`${browser} cookie warnings preserve tabs and the original recovery archive`, async (t) => {
    const f = fixture()
    f.cookies(async () => ({ ...complete(), warningDetails: [{ surface: 'cookies', reason: 'Synthetic uncertainty' }] }))
    const source = mkdtempSync(join(tmpdir(), 'radius-import-source-'))
    t.after(() => rmSync(source, { recursive: true, force: true }))
    writeFileSync(join(source, 'cookies.sqlite'), '')
    const selected = input(); selected.sourceBrowser = browser; selected.sourceProfilePath = source
    const result = await f.orchestrator.runSingleBrowserImport(selected)
    assert.ok(result.profile)
    assert.ok(f.events.indexOf('cookies-complete') < f.events.indexOf('seed'))
    assert.ok(result.summary.warnings.some(w => w.includes('sign in again')))
    assert.deepEqual([...f.archives.values()], [original])
    assert.equal(result.summary.counts?.tabs, 1)
    assert.equal(result.tabsReady, true)
  })
}

test('optional-secret exceptions do not lose the cookie-gated Profile or falsify its source selection', async () => {
  const f = fixture()
  f.passwords(async () => { throw new Error('Synthetic password error') })
  const selected = input(); selected.importOptions!.passwords = true
  const result = await f.orchestrator.runSingleBrowserImport(selected)
  assert.ok(result.profile?.pendingImportedTabsSnapshot)
  assert.ok(result.summary.warnings.some(w => w.includes('passwords or cards')))
  assert.equal(result.summary.stores?.passwords, true)
  assert.equal(result.summary.stores?.cookies, true)
})

test('native seed failure does not publish pending tabs or preload; original remains recoverable', async () => {
  const f = fixture(); f.failSeed()
  const result = await f.orchestrator.runSingleBrowserImport(input())
  assert.ok(result.profile)
  assert.equal(result.profile.pendingImportedTabsSnapshot, undefined)
  assert.ok(!f.events.includes('pending') && !f.events.includes('preload'))
  assert.equal(result.summary.counts?.tabs, undefined)
  assert.equal(result.tabsReady, false, 'native write failure must not be mistaken for partial cookie success')
  assert.ok(result.summary.warnings.some(w => w.includes('recovery archive')))
  assert.deepEqual([...f.archives.values()], [original])
})

test('native seed success followed by Profile persistence failure reports uncertainty, not no saved tabs', async () => {
  const f = fixture(); f.failPendingProfile()
  const result = await f.orchestrator.runSingleBrowserImport(input())
  assert.ok(result.profile)
  assert.equal(f.sessions.get(result.profile.id)?.windows[0].tabs.length, 1, 'native publication already happened')
  assert.equal(result.profile.pendingImportedTabsSnapshot, undefined)
  assert.ok(!f.events.includes('preload'))
  assert.equal(result.summary.counts?.tabs, undefined, 'unknown completion is not a zero or full-success count')
  assert.ok(result.summary.warnings.some(w => w.includes('may already be saved') && w.includes('counts are unavailable')))
  assert.ok(!result.summary.warnings.some(w => w.includes('were not opened') || w.includes('could not be published')))
  assert.deepEqual([...f.archives.values()], [original])
})

test('failed cookies preserve a durable native tab session and do not require rereading recovery data on restart', async () => {
  const f = fixture()
  f.cookies(async () => { throw new Error('Synthetic cookie failure') })
  const result = await f.orchestrator.runSingleBrowserImport(input())
  assert.ok(result.profile)
  const persisted = structuredClone(f.records.get(result.profile.id)!)
  assert.ok(persisted.pendingImportedTabsSnapshot)
  assert.equal((f.createOptions()?.metadata as Record<string, unknown>).pendingImportedTabsSnapshot, undefined)
  assert.equal(f.sessions.size, 1)
  assert.deepEqual(f.archives.get(persisted.id), original)
  assert.ok(browserImportWindowRestore(persisted, f.sessions.get(persisted.id)!.windows))
  const refreshed = f.creation.enableChromeInternalPagesForProfile(persisted.id)!
  assert.ok(refreshed.pendingImportedTabsSnapshot)
  assert.ok(browserImportWindowRestore(refreshed, f.sessions.get(persisted.id)!.windows))
  assert.equal(f.events.filter(event => event === 'seed').length, 1)
})

test('archive failure aborts before Profile creation or secret access', async () => {
  const f = fixture(); f.failArchive()
  const result = await f.orchestrator.runSingleBrowserImport(input())
  assert.equal(result.profile, null)
  assert.deepEqual(f.events, ['archive'])
  assert.deepEqual(input().pendingImportedTabsSnapshot, original)
})

test('deferred publication never replaces a session created while cookies were importing', async () => {
  const f = fixture()
  f.cookies(async () => {
    const profile = [...f.records.values()][0]
    f.sessions.set(profile.id, { version: 3, windows: [{ id: 'user-window', updatedAt: 1,
      tabs: [{ id: 'user-tab', url: 'https://user.invalid/' }], groups: [], activeTabId: 'user-tab' }], lastActiveWindowId: 'user-window' })
    return complete()
  })
  const result = await f.orchestrator.runSingleBrowserImport(input())
  assert.ok(result.profile)
  assert.ok(!f.events.includes('seed'))
  assert.equal(f.sessions.get(result.profile.id)?.windows[0].id, 'user-window')
  assert.deepEqual([...f.archives.values()], [original])
})

test('imports with no selected cookies retain immediate startup behavior; blank profiles stay blank', async () => {
  const f = fixture()
  const result = await f.orchestrator.runSingleBrowserImport(input(false))
  assert.ok(result.profile?.pendingImportedTabsSnapshot)
  assert.ok(f.events.includes('seed') && f.events.includes('preload'))
  assert.ok(!f.events.includes('cookies-start'))
  const blank = fixture()
  blank.creation.createProfile({ name: 'Blank' })
  assert.ok(!blank.events.some(event => ['seed', 'preload', 'pending'].includes(event)))
})

test('cookie readiness cannot republish explicitly deselected tabs from discovery', async () => {
  const f = fixture(), request = input()
  request.importOptions = { ...request.importOptions, tabs: false, tabGroups: false }
  const result = await f.orchestrator.runSingleBrowserImport(request)
  assert.ok(result.profile)
  assert.ok(f.events.includes('cookies-complete'))
  assert.ok(!f.events.includes('seed') && !f.events.includes('preload'))
  assert.equal(result.profile.pendingImportedTabsSnapshot, undefined)
  assert.ok(!result.summary.imported.includes('tabs'))
})
