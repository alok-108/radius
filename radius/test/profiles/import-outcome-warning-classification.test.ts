import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { discoverBrowserProfiles } from '../../../packages/profile-extractor/src/profile-extractor'
import { browserImportOutcomeFromRun, nuxImportResultMessage } from '../../src/main/features/nux/nux-import-outcome'
import { diaOutcomeFixture, DIA_COMPATIBILITY_NOTE } from './fixtures/dia-import-outcomes'
import { toRadiusDiscoveredBrowserImportProfile, toRadiusImportBrowserProfileInput } from '../../src/main/features/profiles/import/lib/profile-extractor-radius-adapter'
import { classifyBrowserImportFidelityWarnings, prepareBrowserImportSource } from '../../src/main/features/profiles/import/browser-import-source-read'
import { importChromiumBookmarksToProfile } from '../../src/main/features/profiles/import/chromium-bookmark-import'
import '../helpers/electron.ts'
import type { BrowserSecretImportDeps } from '../../src/main/features/profiles/import/browser-secret-import'

const { ChromiumDestinationWriter } = await import('../../src/main/features/settings/import-data/writer')
const { importBrowserSecretsToProfile } = await import('../../src/main/features/profiles/import/browser-secret-import')

/** The source reader, destination writer and run context of a Chromium secret import; nothing else is reached. */
function secretImportDeps(parts: Pick<BrowserSecretImportDeps, 'ChromiumDestinationWriter'> & {
  ChromiumImportReader: unknown; ImportContext: unknown; session?: unknown
}): BrowserSecretImportDeps {
  const notPartOfAChromiumImport = (name: string) => () => { throw new Error(`${name} is not part of a Chromium secret import`) }
  return {
    app: { on: notPartOfAChromiumImport('app'), removeListener: notPartOfAChromiumImport('app') },
    extractBrowserProfiles: notPartOfAChromiumImport('extractBrowserProfiles'),
    extractChromiumCookiesFromProfile: notPartOfAChromiumImport('extractChromiumCookiesFromProfile'),
    getChromiumSafeStoragePassword: notPartOfAChromiumImport('getChromiumSafeStoragePassword'),
    querySqliteSnapshot: notPartOfAChromiumImport('querySqliteSnapshot'),
    ...parts,
    session: { fromPartition: () => parts.session ?? {} },
  } as unknown as BrowserSecretImportDeps
}

test('cookie fixture diagnostics come from the actual writer and Chromium secret-import adapter', async () => {
  const session = { cookies: { async get() { return [] }, async set() { throw new Error('Synthetic destination rejection') }, async flushStore() {} } }
  let contextDisposed = false
  const deps = secretImportDeps({
    session,
    ImportContext: class { async dispose() { contextDisposed = true } },
    ChromiumDestinationWriter,
    ChromiumImportReader: class {
      async read() { return { skipped: 0, batch: { kind: 'cookies', entries: [{ url: 'https://fixture.invalid', name: 'test', value: 'synthetic' }] } } }
    },
  })
  const fixture = diaOutcomeFixture('cookie-warning')
  const profile = fixture.profiles[0].profile
  assert.ok(profile)
  const result = await importBrowserSecretsToProfile({ sourceBrowser: 'dia', sourceProfilePath: '/synthetic/dia',
    profile, stores: { cookies: true, passwords: false, creditCards: false }, allowKeychainPrompt: true }, deps)
  assert.equal(result.skipped.cookies, 1)
  assert.equal(result.expectedWarnings, undefined, 'a refused cookie is a loss')
  assert.equal(result.skippedByDesign, undefined)
  assert.deepEqual(Array.from(result.warnings), [fixture.profiles[0].summary.warnings[1]])
  assert.deepEqual(JSON.parse(JSON.stringify(result.warningDetails)), fixture.profiles[0].summary.warningDetails)
  assert.equal(contextDisposed, true)
})

test('the ignored compatibility note is produced by real Dia discovery against a synthetic profile', () => {
  const home = mkdtempSync(join(tmpdir(), 'dia-outcome-discovery-'))
  try {
    const root = join(home, 'Library/Application Support/Dia/User Data')
    mkdirSync(join(root, 'Default'), { recursive: true })
    writeFileSync(join(root, 'Local State'), JSON.stringify({ profile: { info_cache: { Default: { name: 'Synthetic' } } } }))
    writeFileSync(join(root, 'Default/Preferences'), '{}')
    const discovery = discoverBrowserProfiles({ homeDir: home, browsers: ['dia'], skipSurfaceProbes: true })
    assert.equal(discovery.profiles.length, 1)
    const warning = discovery.profiles[0].warnings.find(warning => warning.code === 'dia_compatibility')
    assert.ok(warning)
    assert.equal(`${warning.code}: ${warning.message}`, DIA_COMPATIBILITY_NOTE)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('successful Dia import is not partial merely because discovery supplies compatibility notes', () => {
  const run = diaOutcomeFixture()
  const original = structuredClone(run)
  const result = browserImportOutcomeFromRun(run, 5)
  assert.equal(result.status, 'completed')
  assert.equal(result.warningCount, 0)
  assert.deepEqual(run, original, 'retain original diagnostics in import receipts')
})

test('Settings success is compact and does not imply unknown totals or zero failures are errors', () => {
  const message = nuxImportResultMessage(browserImportOutcomeFromRun(diaOutcomeFixture(), 5), 'settings')
  assert.equal(message.message, 'Browser import completed')
  assert.match(message.detail, /5 profiles imported/)
  assert.doesNotMatch(message.detail, /unavailable|0 profiles could not|warnings|try another/i)
  assert.ok(message.detail.length < 250)
})

test('one rejected cookie keeps production diagnostics without inventing another unclassified issue', () => {
  const outcome = browserImportOutcomeFromRun(diaOutcomeFixture('cookie-warning'), 5)
  assert.equal(outcome.status, 'partial')
  assert.equal(outcome.warningCount, 3, 'rejection, skipped summary, and verification warning; not three affected cookies')
  const message = nuxImportResultMessage(outcome, 'settings')
  assert.match(message.detail, /Cookies: 1 .*review/)
  assert.match(message.detail, /sign in again/i)
  assert.match(message.detail, /Skipped or rejected records:/)
  assert.doesNotMatch(message.detail, /Other warning:|Destination rejected data:|Skipped records:/)
  assert.doesNotMatch(message.detail, /0 profiles could not|total unavailable|6 import warnings/)
  assert.doesNotMatch(message.detail, /Synthetic|fixture-|\/synthetic/)
})

test('counted summaries classify only with their exact known structured reason and matching count', () => {
  for (const [surface, label] of [['cookies', 'Cookie'], ['passwords', 'Password'], ['creditCards', 'Credit card']] as const) {
    const run = diaOutcomeFixture()
    run.profiles[0].summary.warnings.push(`${label} import skipped 2 entries.`)
    run.profiles[0].summary.warningDetails = [{ surface, count: 2, reason: 'skipped by the browser import API' }]
    run.warnings = run.profiles.flatMap(p => p.summary.warnings)
    run.warningDetails = run.profiles[0].summary.warningDetails
    let message = nuxImportResultMessage(browserImportOutcomeFromRun(run, 5), 'settings')
    assert.doesNotMatch(message.detail, /Other warning:/)
    run.profiles[0].summary.warningDetails[0].count = 3
    message = nuxImportResultMessage(browserImportOutcomeFromRun(run, 5), 'settings')
    assert.match(message.detail, /Other warning:/, 'mismatched counts are not paired')
    run.profiles[0].summary.warningDetails[0].count = 2
    run.profiles[0].summary.warningDetails[0].reason = 'New unknown reason'
    message = nuxImportResultMessage(browserImportOutcomeFromRun(run, 5), 'settings')
    assert.match(message.detail, /Other warning:/, 'unknown structured reasons remain visible')
  }
})

test('an independent unknown is never swallowed by a known rejected-cookie pair', () => {
  for (const level of ['same-profile', 'another-profile', 'top-level', 'structured-detail'] as const) {
    const run = diaOutcomeFixture('cookie-warning')
    if (level === 'structured-detail') run.profiles[0].summary.warningDetails!.push({ surface: 'cookies', reason: 'Unknown independent diagnostic' })
    else if (level === 'same-profile') run.profiles[0].summary.warnings.push('Unknown independent diagnostic')
    else if (level === 'another-profile') run.profiles[1].summary.warnings.push('Unknown independent diagnostic')
    else run.warnings.push('Unknown independent diagnostic')
    const outcome = browserImportOutcomeFromRun(run, 5)
    assert.equal(outcome.status, 'partial')
    const message = nuxImportResultMessage(outcome, 'settings')
    assert.match(message.detail, /Other warning:/, level)
    assert.match(message.detail, /Skipped or rejected records:/, level)
  }
})

test('counted-summary near matches and cross-profile borrowed details stay unclassified', () => {
  for (const text of ['Cookie import skipped 01 entries.', 'Cookie import skipped 1 entries. /private/extra', 'Cookie import skipped 1 entries.\n']) {
    const run = diaOutcomeFixture('cookie-warning')
    run.profiles[0].summary.warnings[2] = text
    run.warnings = run.profiles.flatMap(p => p.summary.warnings)
    assert.match(nuxImportResultMessage(browserImportOutcomeFromRun(run, 5), 'settings').detail, /Other warning:/)
  }
  const run = diaOutcomeFixture('cookie-warning')
  run.profiles[0].summary.warningDetails = []
  run.profiles[1].summary.warningDetails = [{ surface: 'cookies', count: 1, reason: 'skipped by the browser import API' }]
  run.warningDetails = run.profiles[1].summary.warningDetails
  assert.match(nuxImportResultMessage(browserImportOutcomeFromRun(run, 5), 'settings').detail, /Other warning:/)
})

test('unsupported, unknown, invalid, and no-op diagnostics are never broadly discarded', () => {
  for (const warning of ['selected store unsupported', 'source missing', 'source empty', 'disabled by policy',
    'duplicate or unreadable entries', `${DIA_COMPATIBILITY_NOTE} Read failed.`, 'dia_compatibility: different diagnostic']) {
    const run = diaOutcomeFixture()
    run.profiles[0].summary.warnings.push(warning)
    run.warnings.push(warning)
    assert.equal(browserImportOutcomeFromRun(run, 5).status, 'partial', warning)
  }
  const empty = browserImportOutcomeFromRun(diaOutcomeFixture('empty'), 5)
  assert.equal(empty.status, 'completed', 'empty/missing counts alone are not failed data')
  assert.equal(browserImportOutcomeFromRun(diaOutcomeFixture('unknown-warning'), 5).status, 'partial')
})

test('profile failures, additional warnings and structured affected items cannot be hidden by informational text', () => {
  const failure = browserImportOutcomeFromRun(diaOutcomeFixture('failed-profile'), 5)
  assert.equal(failure.status, 'partial')
  assert.equal(failure.failedProfileCount, 1)
  assert.match(nuxImportResultMessage(failure, 'settings').detail, /1 profile could not be imported/)
  assert.equal(browserImportOutcomeFromRun(diaOutcomeFixture(), 5, 1).status, 'partial')
  const run = diaOutcomeFixture()
  run.profiles[0].summary.warningDetails = [{ surface: 'tabs', count: 3, reason: DIA_COMPATIBILITY_NOTE }]
  run.warningDetails = run.profiles[0].summary.warningDetails
  assert.equal(browserImportOutcomeFromRun(run, 5).status, 'partial', 'never filter structured affected items by text')
})

test('top-level-only and unknown-count failures remain visible without inventing affected totals', () => {
  const run = diaOutcomeFixture()
  run.warnings.push('A final store flush could not be confirmed.')
  let outcome = browserImportOutcomeFromRun(run, 5)
  assert.equal(outcome.status, 'partial')
  assert.equal(outcome.warningCount, 1)
  run.profiles[0].summary.warningDetails = [
    { surface: 'passwords', count: 2, reason: 'Rejected entries' },
    { surface: 'passwords', reason: 'Unsupported entries without a supplied count' },
  ]
  run.warningDetails = run.profiles[0].summary.warningDetails
  outcome = browserImportOutcomeFromRun(run, 5)
  const message = nuxImportResultMessage(outcome, 'settings')
  assert.match(message.detail, /Passwords: At least 2 reported items need review/)
  assert.doesNotMatch(message.detail, /Passwords: 2 reported items need review/)
})

test('no committed profiles cannot become success when every diagnostic is informational', () => {
  const run = diaOutcomeFixture()
  for (const profile of run.profiles) { profile.profile = null; profile.summary.success = false }
  const outcome = browserImportOutcomeFromRun(run, 5)
  assert.equal(outcome.status, 'failed')
  assert.equal(outcome.failedProfileCount, 5)
  assert.equal(nuxImportResultMessage(outcome, 'settings').message, 'Browser import failed')
})

test('Settings exposes bounded reason categories and actions for exact production diagnostics', () => {
  for (const [reason, label, action] of [
    ['Some passwords could not be read from the source browser.', 'Source access:', 'Check access to the source browser'],
    ['Some sign-ins were rejected by the browser.', 'Destination rejected data:', 'Compare affected data with the source'],
    ['Entries were duplicates, unreadable, or rejected by the destination.', 'Skipped records:', 'Compare imported data with the source'],
    ['destination autofill-card writer is unavailable', 'Unsupported destination:', 'Keep the original data'],
    ['The browser could not finish saving sign-ins. Try again.', 'Saving not confirmed:', 'Check the imported data before retrying'],
  ]) {
    const run = diaOutcomeFixture()
    run.profiles[0].summary.warnings.push(reason)
    run.profiles[0].summary.warningDetails = [{ surface: 'passwords', count: 1, reason }]
    run.warnings.push(reason)
    run.warningDetails = run.profiles[0].summary.warningDetails
    const original = structuredClone(run)
    const outcome = browserImportOutcomeFromRun(run, 5)
    const message = nuxImportResultMessage(outcome, 'settings')
    assert.equal(outcome.status, 'partial')
    assert.equal(outcome.warningCount, 1)
    assert.ok(message.detail.includes(label), reason)
    assert.ok(message.detail.includes(action), reason)
    assert.deepEqual(run, original)
  }
})

test('unknown diagnostics give a private-safe next step and never become a success', () => {
  const run = diaOutcomeFixture()
  const privateReason = '/Users/private/person/Default/Login Data token=secret fixture-private'
  run.profiles[0].summary.warnings.push(privateReason)
  run.profiles[0].summary.warningDetails = [{ surface: 'passwords', reason: privateReason }]
  run.warnings.push(privateReason)
  const outcome = browserImportOutcomeFromRun(run, 5)
  assert.equal(outcome.status, 'partial')
  const message = nuxImportResultMessage(outcome, 'settings')
  assert.match(message.detail, /Other warning:.*unclassified issue/)
  assert.match(message.detail, /contact Radius support before retrying/)
  assert.doesNotMatch(JSON.stringify({ outcome, message }), /private|token=secret|Login Data|fixture-private/)
})

test('76 unknown warnings remain 76 warnings with one bounded reason row, not 76 claimed false positives', () => {
  const run = diaOutcomeFixture()
  const warnings = Array.from({ length: 76 }, (_, i) => `Unclassified diagnostic ${i}`)
  run.profiles[0].summary.warnings.push(...warnings)
  run.warnings.push(...warnings)
  const outcome = browserImportOutcomeFromRun(run, 5)
  const message = nuxImportResultMessage(outcome, 'settings')
  assert.equal(outcome.status, 'partial')
  assert.equal(outcome.warningCount, 76)
  assert.equal(message.detail.match(/Other warning:/g)?.length, 1)
  assert.match(message.detail, /76 import warnings require review/)
  assert.ok(message.detail.length < 600)
})

test('count-only legacy outcomes and additional warnings get the unclassified fallback', () => {
  const outcome = browserImportOutcomeFromRun(diaOutcomeFixture(), 5, 1)
  assert.match(nuxImportResultMessage(outcome, 'settings').detail, /Other warning:/)
  const legacy = { status: 'partial' as const, importedProfileIds: ['one'], importedProfileCount: 1,
    failedProfileCount: 0, warningCount: 1, categories: [] }
  assert.match(nuxImportResultMessage(legacy, 'settings').detail, /Other warning:/)
})

test('near-match diagnostics and structured compatibility text are not assigned a reassuring known category', () => {
  for (const reason of [DIA_COMPATIBILITY_NOTE, 'Some sign-ins were rejected by the browser. /private/new-detail', 'toString']) {
    const run = diaOutcomeFixture()
    run.profiles[0].summary.warningDetails = [{ surface: 'cookies', count: 1, reason }]
    const outcome = browserImportOutcomeFromRun(run, 5)
    const message = nuxImportResultMessage(outcome, 'settings')
    assert.equal(outcome.status, 'partial')
    assert.match(message.detail, /Other warning:/)
    assert.doesNotMatch(message.detail, /Destination rejected data:|\/private/)
  }
})

test('an extractor warning gets its kind from its code where discovery and source reads turn it into text', () => {
  const home = mkdtempSync(join(tmpdir(), 'import-warning-kinds-'))
  try {
    const root = join(home, 'Library/Application Support/Dia/User Data')
    mkdirSync(join(root, 'Default'), { recursive: true })
    writeFileSync(join(root, 'Local State'), JSON.stringify({ profile: { info_cache: { Default: { name: 'Synthetic' } } } }))
    writeFileSync(join(root, 'Default/Preferences'), '{}')
    const candidate = discoverBrowserProfiles({ homeDir: home, browsers: ['dia'], skipSurfaceProbes: true }).profiles[0]
    assert.deepEqual(toRadiusDiscoveredBrowserImportProfile(candidate).expectedWarnings, [DIA_COMPATIBILITY_NOTE])
    const mixed = { ...candidate, warnings: [
      { code: 'chromium-session-command-unsupported', message: 'Session command 14 is not supported; associated metadata may be absent.' },
      { code: 'chromium-session-truncated', message: 'Session ends inside a record length.' },
      { code: 'a-code-added-later', message: 'Unknown.' },
    ] }
    const expected = ['chromium-session-command-unsupported: Session command 14 is not supported; associated metadata may be absent.']
    assert.deepEqual(toRadiusDiscoveredBrowserImportProfile(mixed).expectedWarnings, expected)
    assert.deepEqual(toRadiusImportBrowserProfileInput(mixed).sourceExpectedWarnings, expected)
    assert.equal(toRadiusDiscoveredBrowserImportProfile({ ...candidate, warnings: [mixed.warnings[1]] }).expectedWarnings, undefined)

    // A saved session with one tab that has no page, and Chrome's window-bounds command 14.
    const profile = join(home, 'Chrome/Default')
    mkdirSync(join(profile, 'Sessions'), { recursive: true })
    const record = (command: number, payload: Buffer) => { const length = Buffer.alloc(2); length.writeUInt16LE(payload.length + 1); return Buffer.concat([length, Buffer.from([command]), payload]) }
    const ids = Buffer.alloc(8); ids.writeInt32LE(1, 0); ids.writeInt32LE(1, 4)
    const header = Buffer.alloc(8); header.write('SNSS', 'ascii'); header.writeUInt32LE(1, 4)
    writeFileSync(join(profile, 'Sessions/Session_1'), Buffer.concat([header, record(0, ids), record(14, Buffer.alloc(4))]))
    const prepared = prepareBrowserImportSource({ sourceBrowser: 'chrome', sourceProfilePath: profile })
    assert.deepEqual(prepared.sourceExpectedWarnings, ['Session command 14 is not supported; associated metadata may be absent.'])
    assert.ok(prepared.sourceWarnings?.some(warning => /no recoverable navigation/.test(warning)), 'a tab that could not be brought in stays a loss')
    const empty = join(home, 'Chrome/Empty')
    mkdirSync(empty, { recursive: true })
    const missing = prepareBrowserImportSource({ sourceBrowser: 'chrome', sourceProfilePath: empty })
    assert.deepEqual(missing.sourceExpectedWarnings, missing.sourceWarnings, 'a profile with no saved session lost nothing')
    assert.equal(missing.sourceWarnings?.length, 1)

    const windows = classifyBrowserImportFidelityWarnings({ ...prepared, pendingImportedTabsSnapshot: { version: 1, groups: [], activeTabIndex: 0,
      tabs: [{ url: 'https://one.invalid', windowId: 'w1' }, { url: 'https://two.invalid', windowId: 'w2' }] } })
    assert.deepEqual(windows.warnings.filter(warning => !windows.expected.includes(warning)), prepared.sourceWarnings?.filter(warning => /no recoverable navigation/.test(warning)))
    assert.ok(windows.expected.some(warning => /2 source windows will share one destination Space window/.test(warning)))
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('password skips are by design only when every one was a duplicate or a sign-in Radius never stores', async () => {
  for (const unreadable of [0, 1]) {
    const deps = secretImportDeps({
      ImportContext: class { async dispose() {} },
      ChromiumDestinationWriter: class {
        async write() { return { count: 4, skipped: 3, duplicates: 3, warnings: [] } }
        async close() {}
      } as unknown as BrowserSecretImportDeps['ChromiumDestinationWriter'],
      ChromiumImportReader: class {
        async read() { return { skipped: 2 + unreadable, unsupported: 2, batch: { kind: 'passwords', entries: [{}] } } }
      },
    })
    const profile = diaOutcomeFixture().profiles[0].profile
    assert.ok(profile)
    const result = await importBrowserSecretsToProfile({ sourceBrowser: 'chrome', sourceProfilePath: '/synthetic/chrome',
      profile, stores: { cookies: false, passwords: true, creditCards: false }, allowKeychainPrompt: true }, deps)
    assert.deepEqual(Array.from(result.warnings), ['Some passwords could not be read from the source browser.'], 'the user-facing warning is unchanged')
    assert.equal(result.skipped.passwords, 5 + unreadable)
    assert.equal(result.skippedByDesign?.passwords, 5)
    assert.deepEqual(Array.from(result.expectedWarnings ?? []), unreadable ? [] : Array.from(result.warnings))
  }
})

test('the writer reports how many skipped passwords were already here', async () => {
  const session = { importPasswords: async () => ({ success: true, counts: { passwords: 1 },
    skipped: [{ count: 3, reason: 'Duplicate credential' }, { count: 1, reason: 'Malformed origin' }] }) }
  const result = await new ChromiumDestinationWriter(session as never).write({ kind: 'passwords', entries: [{}] } as never)
  assert.equal(result.skipped, 4)
  assert.equal(result.duplicates, 3)
  assert.deepEqual(Array.from(result.warnings), ['Malformed origin'])
})

test('a profile without a bookmark file reports an expected note', async () => {
  const empty = mkdtempSync(join(tmpdir(), 'import-no-bookmarks-'))
  try {
    const result = await importChromiumBookmarksToProfile(empty, {})
    assert.deepEqual(result, { count: 0, warnings: ['No bookmark stores were found in the selected source profile.'],
      expectedWarnings: ['No bookmark stores were found in the selected source profile.'] })
  } finally { rmSync(empty, { recursive: true, force: true }) }
})
