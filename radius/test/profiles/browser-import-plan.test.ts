import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import '../helpers/electron.ts'
import { planBrowserImport } from '../../src/main/features/profiles/import/browser-import-plan.ts'
import * as startup from '../../src/shared/profiles/imported-tabs-startup.ts'
import type { BrowserImportRunInput, BrowserImportSource, BrowserShellProfileRecord, ImportBrowserProfileInput } from '../../src/shared/profiles/contracts.ts'
import type { BrowserImportOrchestratorDeps } from '../../src/main/features/profiles/import/browser-import-orchestrator.ts'
import { BrowserImportReceiptStore, importPlanFingerprint } from '../../src/main/features/profiles/import/browser-import-receipts.ts'
import { browserImportOutcomeFromRun, countBrowserImportWarnings, nuxImportResultMessage } from '../../src/main/features/nux/nux-import-outcome'
import { diaOutcomeFixture, DIA_COMPATIBILITY_NOTE } from './fixtures/dia-import-outcomes'

const orchestrator = await import('../../src/main/features/profiles/import/browser-import-orchestrator.ts')

const temporaryDirectories: string[] = []
test.after(() => temporaryDirectories.forEach(directory => rmSync(directory, { recursive: true, force: true })))

const input = (overrides: Partial<ImportBrowserProfileInput> = {}): ImportBrowserProfileInput => ({
  sourceBrowser: 'arc', sourceProfilePath: '/fixture/Arc/Default', sourceProfileName: 'Personal',
  sourceWorkspaceId: 'space-a', sourceWorkspaceName: 'Work',
  pendingImportedTabsSnapshot: { version: 1, tabs: [{ url: 'https://example.test/' }], groups: [], activeTabIndex: 0 },
  importOptions: { cookies: true, extensions: false }, ...overrides,
})

test('same-account spaces share a destination while different source accounts and browsers do not', () => {
  const inputs = [input(), input({ sourceWorkspaceId: 'space-b', sourceWorkspaceName: 'Work' }),
    input({ sourceProfilePath: '/fixture/Arc/Profile 1' }), input({ sourceBrowser: 'dia' })]
  const plan = planBrowserImport({ profiles: inputs })
  assert.deepEqual(plan.map(group => group.members.map(member => member.index)), [[0, 1], [2], [3]])
  assert.notEqual(plan[0].sourceKey, plan[1].sourceKey)
})

test('all six supported sources use source paths, never display names, as account identity', () => {
  const browsers: BrowserImportSource[] = ['arc', 'dia', 'chrome', 'brave', 'safari', 'firefox']
  const profiles = browsers.flatMap(sourceBrowser => [input({ sourceBrowser, sourceWorkspaceId: undefined }),
    input({ sourceBrowser, sourceWorkspaceId: undefined, sourceProfilePath: '/fixture/Other' })])
  assert.equal(planBrowserImport({ profiles }).length, 12)
})

test('duplicate selections and conflicting same-account selections fail before mutation', () => {
  assert.throws(() => planBrowserImport({ profiles: [input(), input()] }), /more than once/)
  assert.throws(() => planBrowserImport({ profiles: [input({ sourceWorkspaceName: 'x'.repeat(81) })] }), /No names were truncated/)
  assert.throws(() => planBrowserImport({ profiles: [input(), input({ sourceWorkspaceId: undefined })] }), /twice/)
  assert.throws(() => planBrowserImport({ profiles: [input(), input({ sourceWorkspaceId: 'b', importOptions: { cookies: false } })] }), /same data-import selection/)
  assert.throws(() => planBrowserImport({ profiles: Array.from({ length: 51 }, (_, i) => input({ sourceWorkspaceId: String(i) })) }), /50-space/)
})

function harness(options: { failSpace?: string; failProfile?: string; failOrder?: boolean; partialCookies?: boolean; failTabs?: boolean
  passwordSkips?: { skipped: number; byDesign: number }; extensionSkips?: { skipped: number; alreadyInstalled: number } } = {}) {
  const creates: ImportBrowserProfileInput[] = []
  const cookies: string[] = []
  const spaces: Array<{ profile: string; workspace?: string; first: boolean }> = []
  let orderedSpaces: string[] = []
  const directory = mkdtempSync(path.join(tmpdir(), 'radius-import-plan-'))
  temporaryDirectories.push(directory)
  const store = new BrowserImportReceiptStore(directory)
  const profileRecords = new Map<string, BrowserShellProfileRecord>()
  const spaceOwners = new Map<string, string>()
  let nativeFingerprint = importPlanFingerprint('initial native snapshot')
  const unused = (name: string) => () => { throw new Error(`${name} is not part of these imports`) }
  const deps = {
    attachImportedSpace: (profile: BrowserShellProfileRecord, request: ImportBrowserProfileInput, first: boolean) => {
      if (request.sourceWorkspaceId === options.failSpace) throw new Error('Space session write failed')
      spaces.push({ profile: profile.id, workspace: request.sourceWorkspaceId, first })
      spaceOwners.set(`${profile.id}:${request.sourceWorkspaceId}`, profile.id)
      return `${profile.id}:${request.sourceWorkspaceId}`
    },
    captureBrowserImportFailure() {},
    captureBrowserImportStage() {},
    fingerprintBrowserImport: importPlanFingerprint,
    fingerprintImportedNativeSession: () => nativeFingerprint,
    getBrowserImportReceiptStore: () => store,
    getChromiumCookiePathForProfile: unused('getChromiumCookiePathForProfile'),
    getProfileRegistry: () => ({
      upsertProfile: (profile: BrowserShellProfileRecord) => { profileRecords.set(profile.id, profile); return profile },
      getProfile: (id: string) => profileRecords.get(id) ?? null,
    }),
    getSpaceRegistry: () => ({ get: (id: string) => ({ profileId: spaceOwners.get(id) }) }),
    importBrowserExtensionsToProfile: async () => ({ importedCount: 0, warnings: [],
      skippedCount: options.extensionSkips?.skipped ?? 0, alreadyInstalledCount: options.extensionSkips?.alreadyInstalled }),
    importBrowserProfile: (request: ImportBrowserProfileInput, _registry: unknown, identity: { id: string; operationId: string }) => {
      creates.push(request)
      if (request.sourceProfilePath === options.failProfile) throw new Error('Profile copy failed')
      return { id: identity.id, partition: `persist:${identity.id}`, name: request.sourceProfileName,
        createdAtMs: 1, importOperationId: identity.operationId,
        pendingImportedTabsSnapshot: startup.selectedImportedTabsSnapshot(request.pendingImportedTabsSnapshot, request.importOptions),
      }
    },
    importBrowserSecretsToProfile: async (request: { profile: BrowserShellProfileRecord; stores: { passwords?: boolean } }) => {
      if (request.stores.passwords && options.passwordSkips) return { imported: ['passwords'], counts: { passwords: 4 }, warnings: [],
        skipped: { passwords: options.passwordSkips.skipped }, skippedByDesign: { passwords: options.passwordSkips.byDesign },
        warningDetails: [{ surface: 'passwords', count: options.passwordSkips.skipped, reason: 'Entries were duplicates, unreadable, or rejected by the destination.' }] }
      cookies.push(request.profile.id)
      if (options.partialCookies) return { imported: ['cookies'], counts: { cookies: 879 },
        skipped: { cookies: 1 }, warnings: ['Some sign-ins were rejected by the browser.'],
        warningDetails: [{ surface: 'cookies', count: 1, reason: 'Entries were duplicates, unreadable, or rejected by the destination.' }] }
      return { imported: ['cookies'], counts: { cookies: 3 }, warnings: [], skipped: {} }
    },
    importChromiumBookmarksToProfile: async () => ({ count: 0, warnings: [] }),
    importCookiesToProfile: unused('importCookiesToProfile'),
    importFirefoxProfileToProfile: async () => ({ imported: [], counts: {}, warnings: [] }),
    importSafariArchiveToProfile: unused('importSafariArchiveToProfile'),
    importSafariDirectToProfile: unused('importSafariDirectToProfile'),
    orderImportedSpaces: (ids: string[]) => {
      if (options.failOrder) throw new Error('Catalog write failed')
      orderedSpaces = [...ids]
    },
    prepareBrowserImportSource: (request: ImportBrowserProfileInput) => request,
    prepareProfileBuiltIns: async () => {},
    publishDeferredImportedStartupTabs: async (profile: BrowserShellProfileRecord) => {
      if (options.failTabs) throw new Error('Native tab write failed')
      return profile
    },
    registerDownloadsForSession() {},
    waitForImportProfileStageYield: async () => {},
    waitForImportedStartupTabs: async () => {},
  } as unknown as BrowserImportOrchestratorDeps
  return { creates, cookies, spaces, store, profileRecords, spaceOwners, changeNative: () => { nativeFingerprint = importPlanFingerprint('edited native snapshot') },
    order: () => orderedSpaces,
    run: (request: BrowserImportRunInput) => orchestrator.runBrowserImport(request, undefined, undefined, deps),
    find: (request: BrowserImportRunInput) => orchestrator.findMatchingBrowserImport(request, deps) }
}

test('orchestrator imports account data once and preserves interleaved source-space results', async () => {
  const h = harness()
  const result = await h.run({ profiles: [input(), input({ sourceProfilePath: '/fixture/Work' }), input({ sourceWorkspaceId: 'b' })] })
  assert.equal(h.creates.length, 2)
  const [first, second] = h.cookies
  assert.notEqual(first, second)
  assert.deepEqual(Array.from(result.profiles, p => p.profile?.id), [first, second, first])
  assert.deepEqual(h.spaces, [
    { profile: first, workspace: 'space-a', first: true },
    { profile: first, workspace: 'b', first: false },
    { profile: second, workspace: 'space-a', first: true },
  ])
  assert.equal(result.profiles[2].summary.counts?.cookies, undefined, 'Account totals must not be double-counted')
  assert.deepEqual(h.order(), [`${first}:space-a`, `${second}:space-a`, `${first}:b`])
})

test('actual single-account orchestrator produces the filmed cookie diagnostics without a false unknown reason', async () => {
  const h = harness({ partialCookies: true })
  const result = await h.run({ profiles: [input({ sourceBrowser: 'dia' })] })
  const fixture = diaOutcomeFixture('cookie-warning')
  assert.deepEqual(Array.from(result.profiles[0].summary.warnings), fixture.profiles[0].summary.warnings.filter(w => w !== DIA_COMPATIBILITY_NOTE))
  const outcome = browserImportOutcomeFromRun(result, 1)
  assert.equal(outcome.status, 'partial')
  assert.equal(outcome.warningCount, 3, 'three diagnostic messages about one affected cookie')
  const message = nuxImportResultMessage(outcome, 'settings')
  assert.match(message.detail, /Cookies: 1 reported item needs review/)
  assert.match(message.detail, /Skipped or rejected records:/)
  assert.match(message.detail, /Saving not confirmed:/)
  assert.doesNotMatch(message.detail, /Other warning:/)
})

test('17 Arc Spaces survive one skipped cookie out of 880 in their shared account', async () => {
  const h = harness({ partialCookies: true })
  const inputs = Array.from({ length: 17 }, (_, i) => input({ sourceWorkspaceId: `arc-${i}`, sourceWorkspaceName: `Space ${i}` }))
  const result = await h.run({ profiles: inputs })
  assert.equal(h.creates.length, 1)
  assert.equal(h.cookies.length, 1)
  assert.equal(h.spaces.length, 17)
  assert.equal(new Set(result.profiles.map(p => p.spaceId)).size, 17)
  assert.ok(result.profiles.every(p => p.profile && p.spaceId && p.tabsReady && p.summary.status === 'partial'))
  assert.equal(result.profiles[0].summary.counts?.cookies, 879)
  assert.ok(result.profiles.slice(1).every(p => p.summary.counts?.cookies === undefined && p.summary.counts?.tabs === 1))
  assert.equal(h.order().length, 17)
  const receipt = h.store.load(result.operationId!)!
  assert.equal(receipt.accounts[0].members.filter(member => member.result?.spaceId).length, 17)
})

test('actual native tab-publication failure is not advertised as imported Spaces', async () => {
  const h = harness({ failTabs: true })
  const result = await h.run({ profiles: [input(), input({ sourceWorkspaceId: 'b' })] })
  assert.equal(h.spaces.length, 0)
  assert.ok(result.profiles.every(p => p.profile === null && !p.summary.success))
  assert.equal(result.recoveryRequired, true)
})

test('space write failure is not success and cannot copy credentials into a substitute account', async () => {
  const h = harness({ failSpace: 'b' })
  const result = await h.run({ profiles: [input(), input({ sourceWorkspaceId: 'b' })] })
  assert.equal(h.creates.length, 1)
  assert.equal(h.cookies.length, 1)
  assert.ok(result.profiles[0].profile)
  assert.equal(result.profiles[1].profile, null)
  assert.equal(result.profiles[1].summary.success, false)
  assert.match(result.warnings[0], /Space session write failed/)
})

test('later Spaces retain their own diagnostics and preserve supported empty native groups', async () => {
  const h = harness()
  const later = input({ sourceWorkspaceId: 'b', sourceWarnings: ['An empty source folder cannot be restored.'],
    pendingImportedTabsSnapshot: { version: 1, tabs: [{ url: 'https://example.test/' }],
      groups: [{ id: 'empty', name: 'Empty', collapsed: false, createdAt: 0, tabIndexes: [] }], activeTabIndex: 0 } })
  const result = await h.run({ profiles: [input(), later] })
  assert.equal(result.profiles[1].summary.status, 'partial')
  assert.ok(result.profiles[1].summary.warnings.includes(later.sourceWarnings![0]))
  assert.equal(result.profiles[1].summary.counts?.tabGroups, 1)
  assert.ok(result.profiles[1].summary.imported.includes('tabGroups'))
})

test('each Space keeps the kind its warnings were given; a refused cookie is never an expected note', async () => {
  const note = 'arc_folder_flattened: Folder f flattened into favorite tiles; descendant tab order retained.'
  const missing = 'arc_missing_item: Referenced item x is missing.'
  const first = input({ sourceWarnings: [note], sourceExpectedWarnings: [note] })
  const request = { profiles: [first, input({ sourceWorkspaceId: 'b', sourceWarnings: [note, missing], sourceExpectedWarnings: [note] })] }
  const h = harness()
  const clean = await h.run(request)
  assert.deepEqual(Array.from(clean.warnings), [note, note, missing])
  assert.deepEqual(Array.from(clean.expectedWarnings ?? []), [note, note])
  assert.deepEqual(countBrowserImportWarnings(clean), { total: 3, expected: 2, loss: 1, unique: 2, uniqueLoss: 1 })
  const retried = await h.run({ ...request, operationId: clean.operationId })
  assert.ok(retried.profiles.every(result => result.reused))
  assert.deepEqual(countBrowserImportWarnings(retried), countBrowserImportWarnings(clean), 'a saved result keeps its kinds')
  const refused = await harness({ partialCookies: true }).run({ profiles: [first, input({ sourceWorkspaceId: 'b', sourceWarnings: [note], sourceExpectedWarnings: [note] })] })
  assert.deepEqual(Array.from(refused.expectedWarnings ?? []), [note, note])
  assert.deepEqual(countBrowserImportWarnings(refused), { total: 8, expected: 2, loss: 6, unique: 4, uniqueLoss: 3 },
    'the account-level cookie warnings repeat for both Spaces')
})

test('skip summaries are expected notes only when every skip was by design', async () => {
  const selection = { profiles: [input({ importOptions: { cookies: false, passwords: true, extensions: true } })] }
  const byDesign = await harness({ passwordSkips: { skipped: 5, byDesign: 5 }, extensionSkips: { skipped: 2, alreadyInstalled: 2 } }).run(selection)
  assert.deepEqual(Array.from(byDesign.warnings), ['Password import skipped 5 entries.', 'Extension import skipped 2 extensions.'])
  assert.deepEqual(Array.from(byDesign.expectedWarnings ?? []), Array.from(byDesign.warnings), 'duplicates, app sign-ins and installed extensions')
  assert.equal(browserImportOutcomeFromRun(byDesign, 1).status, 'partial', 'the user-facing status is unchanged')
  const lossy = await harness({ passwordSkips: { skipped: 5, byDesign: 4 }, extensionSkips: { skipped: 2, alreadyInstalled: 1 } }).run(selection)
  assert.deepEqual(Array.from(lossy.warnings), Array.from(byDesign.warnings))
  assert.deepEqual(Array.from(lossy.expectedWarnings ?? []), [], 'one unread password or one failed extension is a loss')
})

test('an account-copy failure retains each Space identity and does not prevent an independent account import', async () => {
  const h = harness({ failProfile: '/fixture/Arc/Default' })
  const result = await h.run({ profiles: [input(), input({ sourceWorkspaceId: 'b', sourceWorkspaceName: 'Personal' }),
    input({ sourceProfilePath: '/fixture/Other', sourceWorkspaceName: 'Other account' })] })
  assert.equal(h.creates.length, 2)
  assert.deepEqual(h.cookies, [result.profiles[2].profile?.id])
  assert.deepEqual(Array.from(result.profiles, p => p.summary.sourceWorkspaceName), ['Work', 'Personal', 'Other account'])
  assert.deepEqual(Array.from(result.profiles, p => p.summary.status), ['failed', 'failed', 'complete'])
  assert.equal(h.spaces.length, 1)
})

test('catalog ordering failure retains imported accounts and reports partial success', async () => {
  const h = harness({ failOrder: true })
  const result = await h.run({ profiles: [input(), input({ sourceWorkspaceId: 'b' })] })
  assert.equal(h.creates.length, 1)
  assert.ok(result.profiles.every(p => p.profile?.id === h.cookies[0] && p.summary.status === 'partial'))
  assert.ok(result.profiles.every(p => p.summary.warnings.some(warning => /Space order could not be saved/.test(warning))))
  assert.equal(result.profiles[0].summary.counts?.cookies, 3)
})

test('preflight validates later spaces before any account is created', async () => {
  const h = harness()
  const tooLarge = input({ sourceWorkspaceId: 'b', pendingImportedTabsSnapshot: {
    version: 1, tabs: Array.from({ length: 501 }, () => ({ url: 'https://example.test/' })), groups: [], activeTabIndex: 0,
  } })
  await assert.rejects(h.run({ profiles: [input(), tooLarge] }), /501 tabs/)
  assert.equal(h.creates.length, 0)
})

test('deselected tabs and groups are not counted as imported from discovery snapshots', async () => {
  const h = harness()
  const result = await h.run({ profiles: [input({ importOptions: { tabs: false, tabGroups: false, extensions: false } })] })
  assert.equal(result.profiles[0].summary.counts?.tabs, undefined)
  assert.equal(result.profiles[0].summary.imported.includes('tabs'), false)
  assert.equal(h.spaces.length, 0, 'profile-only setup does not attach a blank Space')
  assert.equal(result.profiles[0].spaceId, undefined)
  assert.equal(result.recoveryRequired, false)
})

test('explicit retry reuses committed destinations without replaying cookies, Space writes, or destination renames', async () => {
  const h = harness()
  const request = { profiles: [input(), input({ sourceWorkspaceId: 'b' })] }
  const first = await h.run(request)
  const profile = first.profiles[0].profile!
  h.profileRecords.set(profile.id, { ...profile, name: 'Renamed in Radius' })
  const second = await h.run({ ...request, operationId: first.operationId })
  assert.equal(second.operationId, first.operationId)
  assert.equal(h.creates.length, 1)
  assert.equal(h.cookies.length, 1)
  assert.equal(h.spaces.length, 2)
  assert.ok(second.profiles.every(result => result.reused && result.profile?.name === 'Renamed in Radius'))
  assert.equal(second.recoveryRequired, false)
})

test('receipt is durable before account creation, and ambiguous writes are never replayed on retry', async () => {
  const h = harness()
  const save = h.store.save.bind(h.store)
  let commits = 0
  h.store.save = receipt => {
    // Initial reservation, then write-ahead applying state, then the commit.
    if (++commits === 3) throw new Error('simulated disk full after native writes')
    save(receipt)
  }
  const request = { profiles: [input(), input({ sourceProfilePath: '/fixture/Other' })] }
  await assert.rejects(h.run(request), /disk full/)
  const operationId = h.profileRecords.values().next().value?.importOperationId
  assert.ok(operationId)
  assert.equal(h.store.load(operationId).accounts[0].phase, 'applying')
  assert.equal(h.store.load(operationId).accounts[1].phase, 'planned')
  h.store.save = save
  const retry = await h.run({ ...request, operationId })
  assert.equal(h.creates.length, 2, 'Only the untouched second account can be imported')
  assert.equal(h.cookies.length, 2)
  assert.equal(retry.profiles[0].profile, null)
  assert.ok(retry.profiles[1].profile)
  assert.equal(retry.recoveryRequired, true)
})

test('failure to save the initial receipt or applying fence performs no account writes', async () => {
  for (const failingWrite of [1, 2]) {
    const h = harness()
    const save = h.store.save.bind(h.store)
    let writes = 0
    h.store.save = receipt => { if (++writes === failingWrite) throw new Error('disk full'); save(receipt) }
    await assert.rejects(h.run({ profiles: [input()] }), /disk full/)
    assert.equal(h.creates.length, 0)
    assert.equal(h.cookies.length, 0)
  }
})

test('changed selections cannot resume and removed or reassigned destinations are never recreated', async () => {
  const h = harness()
  const first = await h.run({ profiles: [input()] })
  await assert.rejects(h.run({ operationId: first.operationId, profiles: [input({ importOptions: { cookies: false } })] }), /no longer matches/)
  const profile = first.profiles[0].profile!
  h.profileRecords.set(profile.id, { ...profile, importOperationId: 'another-operation' })
  const second = await h.run({ profiles: [input()], operationId: first.operationId })
  assert.equal(second.recoveryRequired, true)
  assert.equal(second.profiles[0].profile, null)
  assert.equal(h.creates.length, 1)
  h.profileRecords.delete(profile.id)
  const third = await h.run({ profiles: [input()], operationId: first.operationId })
  assert.equal(third.profiles[0].profile, null)
  assert.equal(h.creates.length, 1)
})

test('overlapping runs cannot duplicate an operation while native work is in flight', async () => {
  const h = harness()
  const running = h.run({ profiles: [input()] })
  await assert.rejects(h.run({ profiles: [input()] }), /already running/)
  await running
  assert.equal(h.creates.length, 1)
})

test('retry reports changed native sessions without restoring the original imported tabs over user edits', async () => {
  const h = harness()
  const first = await h.run({ profiles: [input()] })
  h.changeNative()
  const retry = await h.run({ profiles: [input()], operationId: first.operationId })
  assert.equal(retry.profiles[0].reused, true)
  assert.equal(retry.profiles[0].summary.status, 'partial')
  assert.match(retry.warnings[0], /current state was kept/)
  assert.equal(h.creates.length, 1)
  assert.equal(h.spaces.length, 1)
})

test('discovery distinguishes exact retries from previously imported accounts whose selections changed', async () => {
  const h = harness()
  assert.equal(h.find({ profiles: [input()] }), null)
  const result = await h.run({ profiles: [input()] })
  assert.equal(h.find({ profiles: [input()] })?.operationId, result.operationId)
  assert.equal(h.find({ profiles: [input()] })?.matchesPlan, true)
  assert.equal(h.find({ profiles: [input({ importOptions: { tabs: false } })] })?.matchesPlan, false)
  assert.equal(h.find({ profiles: [input({ sourceProfilePath: '/different-source' })] }), null)
  assert.equal(h.creates.length, 1, 'Inspecting previous operations must not mutate accounts')
})
