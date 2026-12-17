import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import test from 'node:test'
import '../helpers/electron.ts'
import { BrowserImportReceiptStore, importPlanFingerprint, reuseImportResult, storeImportResult } from '../../src/main/features/profiles/import/browser-import-receipts'
import { planBrowserImport } from '../../src/main/features/profiles/import/browser-import-plan'
import { CHROMIUM_IMPORT_SOURCES } from '../../src/shared/profiles/import-sources'
import type { ImportBrowserProfileInput, BrowserImportProfileResult } from '../../src/shared/profiles/contracts'

const { fingerprintBrowserImport: fingerprint } = await import('../../src/main/features/profiles/import/browser-import-receipts-runtime.ts')

const directories: string[] = []
test.after(() => directories.forEach(dir => rmSync(dir, { recursive: true, force: true })))
function fixture() {
  const directory = mkdtempSync(path.join(tmpdir(), 'radius-import-receipts-'))
  directories.push(directory)
  const source = path.join(directory, 'source')
  mkdirSync(source)
  const profiles: ImportBrowserProfileInput[] = [{ sourceBrowser: 'arc', sourceProfilePath: source,
    sourceWorkspaceId: 'a', sourceWorkspaceName: 'Work', importOptions: { tabs: true },
    pendingImportedTabsSnapshot: { version: 1, tabs: [{ url: 'https://private-canary.test/' }], groups: [], activeTabIndex: 0 },
  }]
  const store = new BrowserImportReceiptStore(path.join(directory, 'operations'))
  return { directory, source, profiles, plan: planBrowserImport({ profiles }), store }
}

test('write-ahead receipt survives a new store instance with private permissions and no tab contents', () => {
  const f = fixture()
  const receipt = f.store.open(f.plan, importPlanFingerprint(f.profiles))
  const file = path.join(f.store.directory, `${receipt.id}.json`)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(statSync(f.store.directory).mode & 0o777, 0o700)
  const reopened = new BrowserImportReceiptStore(f.store.directory).open(f.plan, receipt.fingerprint, receipt.id)
  assert.deepEqual(reopened, receipt)
  assert.equal(reopened.accounts[0].phase, 'planned')
  assert.match(reopened.accounts[0].destinationProfileId, /^import-/)
  assert.doesNotMatch(readFileSync(file, 'utf8'), /private-canary/)
})

test('plan fingerprint ignores object key order but preserves array order and changed selections', () => {
  assert.equal(importPlanFingerprint({ a: 1, b: 2 }), importPlanFingerprint({ b: 2, a: 1, absent: undefined }))
  assert.notEqual(importPlanFingerprint([1, 2]), importPlanFingerprint([2, 1]))
  assert.notEqual(importPlanFingerprint({ cookies: true }), importPlanFingerprint({ cookies: false }))
})

for (const sourceBrowser of [...Object.keys(CHROMIUM_IMPORT_SOURCES), 'safari', 'firefox', 'zen'] as Array<BrowserImportProfileResult['sourceBrowser']>) {
  test(`${sourceBrowser} results survive receipt save, reload and explicit retry`, () => {
    const f = fixture()
    const profiles = f.profiles.map(profile => ({ ...profile, sourceBrowser }))
    const plan = planBrowserImport({ profiles }), fingerprint = importPlanFingerprint(profiles)
    const receipt = f.store.open(plan, fingerprint), account = receipt.accounts[0]
    const profile = { id: account.destinationProfileId, partition: `persist:${account.destinationProfileId}`,
      createdAtMs: 1, name: 'Imported', avatar: '', importOperationId: receipt.id }
    const result: BrowserImportProfileResult = { sourceBrowser, sourceProfilePath: f.source, profile,
      summary: { success: true, status: 'complete', imported: ['tabs'], warnings: [], counts: { tabs: 1 } } }
    account.phase = 'committed'
    account.nativeSessionFingerprint = importPlanFingerprint(null)
    account.members[0].result = storeImportResult(result, 'space-a')
    receipt.ordering = 'committed'
    receipt.state = 'complete'
    f.store.save(receipt)
    const reopened = new BrowserImportReceiptStore(f.store.directory).open(plan, fingerprint, receipt.id)
    assert.equal(reopened.accounts[0].members[0].result?.sourceBrowser, sourceBrowser)
    assert.equal(reuseImportResult(reopened.accounts[0].members[0].result!, receipt.id, () => profile, () => true).reused, true)
    const invalid = structuredClone(receipt)
    ;(invalid.accounts[0].members[0].result as unknown as { sourceBrowser: string }).sourceBrowser = 'not-a-browser'
    assert.throws(() => f.store.save(invalid), /invalid/)
    assert.equal(f.store.load(receipt.id).state, 'complete')
  })
}

test('receipt stores separate account destinations and stable same-name Space identities', () => {
  const f = fixture()
  const inputs = [f.profiles[0], { ...f.profiles[0], sourceWorkspaceId: 'b' }, { ...f.profiles[0], sourceProfilePath: '/different-account' }]
  const receipt = f.store.open(planBrowserImport({ profiles: inputs }), importPlanFingerprint(inputs))
  assert.equal(receipt.accounts.length, 2)
  assert.notEqual(receipt.accounts[0].destinationProfileId, receipt.accounts[1].destinationProfileId)
  assert.deepEqual(receipt.accounts[0].members.map(member => member.sourceWorkspaceId), ['a', 'b'])
})

test('committed results omit full Profile/tab snapshots and reject removed or reassigned destinations', () => {
  const f = fixture()
  const receipt = f.store.open(f.plan, importPlanFingerprint(f.profiles))
  const account = receipt.accounts[0]
  const result: BrowserImportProfileResult = { sourceBrowser: 'arc', sourceProfilePath: f.source,
    summary: { success: true, status: 'complete', imported: ['tabs'], warnings: [], counts: { tabs: 1, cookies: undefined } },
    profile: { id: account.destinationProfileId, partition: `persist:${account.destinationProfileId}`, createdAtMs: 1,
      name: 'Work', avatar: '', importOperationId: receipt.id, pendingImportedTabsSnapshot: f.profiles[0].pendingImportedTabsSnapshot },
  }
  const stored = storeImportResult(result, 'space-a')
  assert.doesNotMatch(JSON.stringify(stored), /private-canary|pendingImportedTabs/)
  assert.equal(reuseImportResult(stored, receipt.id, () => result.profile, () => true).reused, true)
  assert.throws(() => reuseImportResult(stored, receipt.id, () => null, () => true), /not recreated/)
  assert.throws(() => reuseImportResult(stored, receipt.id, () => result.profile, () => false), /ownership changed/)
  account.phase = 'committed'
  account.nativeSessionFingerprint = importPlanFingerprint(null)
  account.members[0].result = stored
  receipt.ordering = 'committed'
  receipt.state = 'complete'
  f.store.save(receipt)
  assert.equal(f.store.load(receipt.id).state, 'complete')
  stored.summary.counts = { tabs: Number.NaN }
  assert.throws(() => f.store.save(receipt), /invalid/)
  assert.equal(f.store.load(receipt.id).accounts[0].members[0].result?.summary.counts?.tabs, 1)
})

test('invalid versions, truncated JSON, incomplete commits, and duplicate members fail closed', () => {
  const f = fixture()
  const receipt = f.store.open(f.plan, importPlanFingerprint(f.profiles))
  const file = path.join(f.store.directory, `${receipt.id}.json`)
  for (const mutation of [
    { ...receipt, version: 99 },
    { ...receipt, state: 'complete' },
    { ...receipt, accounts: [{ ...receipt.accounts[0], phase: 'committed' }] },
    { ...receipt, accounts: [{ ...receipt.accounts[0], members: [receipt.accounts[0].members[0], receipt.accounts[0].members[0]] }] },
  ]) {
    writeFileSync(file, JSON.stringify(mutation))
    assert.throws(() => f.store.load(receipt.id), /invalid|unsupported/)
    assert.throws(() => f.store.matching(receipt.fingerprint), /invalid|unsupported/)
  }
  writeFileSync(file, '{"version":')
  assert.throws(() => f.store.load(receipt.id))
})

test('receipt lookup does not follow symlinks or accept path traversal', () => {
  const f = fixture()
  const receipt = f.store.open(f.plan, importPlanFingerprint(f.profiles))
  const file = path.join(f.store.directory, `${receipt.id}.json`)
  const other = path.join(f.directory, 'other.json')
  writeFileSync(other, readFileSync(file))
  rmSync(file)
  symlinkSync(other, file)
  assert.throws(() => f.store.load(receipt.id))
  assert.throws(() => f.store.load('../other'), /operation ID/)
})

test('new operations never merge with matching old operations without an explicit operation ID', () => {
  const f = fixture()
  const hash = importPlanFingerprint(f.profiles)
  const first = f.store.open(f.plan, hash)
  const second = f.store.open(f.plan, hash)
  assert.notEqual(first.id, second.id)
  assert.notEqual(first.accounts[0].destinationProfileId, second.accounts[0].destinationProfileId)
  assert.ok(f.store.related([f.plan[0].sourceKey]))
  assert.equal(f.store.related(['unrelated source account']), null)
  assert.throws(() => f.store.open(f.plan, importPlanFingerprint('different selection'), first.id), /no longer matches/)
})

test('leases exclude concurrent owners, release idempotently, and retain corrupt lease evidence', () => {
  const f = fixture()
  const release = f.store.acquireLease()
  assert.throws(() => new BrowserImportReceiptStore(f.store.directory).acquireLease(), /Another process owns/)
  release()
  release()
  f.store.acquireLease()()
  const file = path.join(f.store.directory, 'leases', '000000000002.json')
  writeFileSync(file, '{}')
  assert.throws(() => f.store.acquireLease(), /incomplete or invalid/)
  assert.equal(readFileSync(file, 'utf8'), '{}')
})

test('a separate live process owns the lease; a SIGKILLed owner permits a new sequence without stale-file deletion', { timeout: 15_000 }, async t => {
  const f = fixture()
  const worker = fileURLToPath(new URL('./fixtures/browser-import-lease-worker.ts', import.meta.url))
  const child = spawn(process.execPath, ['--import', 'tsx', worker, f.store.directory], {
    env: { ...process.env, TSX_TSCONFIG_PATH: fileURLToPath(new URL('../../tsconfig.test.json', import.meta.url)) },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') })
  let errors = ''
  child.stderr.on('data', chunk => { errors += chunk })
  const exited = once(child, 'exit')
  await Promise.race([once(child.stdout, 'data'), exited.then(() => { throw new Error(`Lease worker exited: ${errors}`) })])
  assert.throws(() => f.store.acquireLease(), /Another process owns/)
  child.kill('SIGKILL')
  await exited
  const release = f.store.acquireLease()
  assert.equal(JSON.parse(readFileSync(path.join(f.store.directory, 'leases', '000000000001.json'), 'utf8')).released, false)
  assert.equal(JSON.parse(readFileSync(path.join(f.store.directory, 'leases', '000000000002.json'), 'utf8')).pid, process.pid)
  release()
})

test('declaring which warnings are expected notes does not change what an import matches', () => {
  const f = fixture()
  const selected = { ...f.profiles[0], sourceWarnings: ['Session command 42 is not supported.', 'Some cookies were refused.'] }
  const saved = fingerprint([selected])
  // A receipt saved before the field existed must still match the same selection.
  assert.equal(fingerprint([{ ...selected, sourceExpectedWarnings: ['Session command 42 is not supported.'] }]), saved)
  // The warnings themselves are still part of the selection's identity.
  assert.notEqual(fingerprint([{ ...selected, sourceWarnings: ['Some cookies were refused.'] }]), saved)
})

test('source fingerprint detects retargeted source paths, but ignores synthetic group timestamps and deselected tabs', () => {
  const f = fixture()
  const other = path.join(f.directory, 'other-source')
  mkdirSync(other)
  const alias = path.join(f.directory, 'alias')
  symlinkSync(f.source, alias)
  const selected = { ...f.profiles[0], sourceProfilePath: alias }
  const first = fingerprint([selected])
  rmSync(alias)
  symlinkSync(other, alias)
  assert.notEqual(fingerprint([selected]), first)
  const snapshot = { ...f.profiles[0].pendingImportedTabsSnapshot!, groups: [{ id: 'g', name: 'Work', createdAt: 1, collapsed: true, tabIndexes: [0] }] }
  const a = { ...f.profiles[0], pendingImportedTabsSnapshot: snapshot }
  const b = { ...a, pendingImportedTabsSnapshot: { ...snapshot, groups: [{ ...snapshot.groups[0], createdAt: 999 }] } }
  assert.equal(fingerprint([a]), fingerprint([b]))
  assert.equal(fingerprint([{ ...a, importOptions: { tabs: false } }]), fingerprint([{ ...b, importOptions: { tabs: false }, pendingImportedTabsSnapshot: undefined }]))
})
