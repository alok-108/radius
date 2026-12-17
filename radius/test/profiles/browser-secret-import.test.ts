import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test, { mock } from 'node:test'

import type { ExtractedCookie } from '@inspector/profile-extractor'
import '../helpers/electron.ts'
import type { BrowserSecretImportDeps } from '../../src/main/features/profiles/import/browser-secret-import.ts'

const { importCookiesToProfile } = await import('../../src/main/features/profiles/import/browser-secret-import.ts')

// Each cookie write and flush is given this long before the import gives up.
const COOKIE_STORE_TIMEOUT_MS = 15_000
const now = Date.now()
test.beforeEach(() => { mock.timers.enable({ apis: ['setTimeout', 'Date'], now }) })
test.afterEach(() => { mock.timers.reset() })

const fixture = (overrides: Partial<ExtractedCookie> = {}): ExtractedCookie => ({
  host: '.fixture.test', name: 'fixture', value: 'synthetic', path: '/',
  secure: true, httpOnly: true, expiresAt: now + 86_400_000, ...overrides,
})
const notPartOfACookieImport = (name: string) => class {
  constructor() { throw new Error(`${name} is not part of a cookie import`) }
}

function harness(entries: ExtractedCookie[], options: {
  set?: () => Promise<void>
  flush?: () => Promise<void>
  firefoxRows?: Array<Record<string, unknown>>
} = {}) {
  const app = new EventEmitter()
  const writes: Array<Record<string, unknown>> = []
  let flushes = 0
  const deps = {
    ChromiumDestinationWriter: notPartOfACookieImport('ChromiumDestinationWriter'),
    ChromiumImportReader: notPartOfACookieImport('ChromiumImportReader'),
    ImportContext: notPartOfACookieImport('ImportContext'),
    app,
    extractBrowserProfiles: () => ({ profiles: [{ cookies: { entries } }], warnings: [] }),
    extractChromiumCookiesFromProfile: () => ({ count: entries.length, entries }),
    getChromiumSafeStoragePassword: async () => 'fixture',
    querySqliteSnapshot: () => options.firefoxRows ?? entries.map(cookie => ({
      ...cookie, expiry: cookie.expiresAt! / 1000, isSecure: 1, isHttpOnly: 1, originAttributes: '',
    })),
    session: { fromPartition: () => ({ cookies: {
      set: async (details: Record<string, unknown>) => { writes.push(details); await options.set?.() },
      flushStore: async () => { flushes++; await options.flush?.() },
    } }) },
  } as unknown as BrowserSecretImportDeps
  return {
    app, writes,
    get flushes() { return flushes },
    run: (sourceBrowser: 'chrome' | 'safari' | 'firefox' = 'chrome') => importCookiesToProfile({
      sourceBrowser, sourceProfilePath: '/synthetic/Default', cookieDbPath: '/synthetic/Default/Cookies',
      profile: { partition: 'synthetic' } as Parameters<typeof importCookiesToProfile>[0]['profile'],
    }, deps),
    /** True while a cookie write or flush is still waiting on the cookie store. */
    get waiting() { return app.listenerCount('child-process-gone') === 1 },
    assertClean: () => { assert.equal(app.listenerCount('child-process-gone'), 0) },
  }
}

test('Firefox container, private, partitioned and unknown cookie identities never enter the default jar', async () => {
  const attributes = ['', '^userContextId=1', '^privateBrowsingId=1', '^partitionKey=%28https%2Cexample.test%29', '^futureIdentity=1', null]
  const h = harness([], { firefoxRows: attributes.map((originAttributes, index) => ({
    name: 'session', value: `account-${index}`, host: '.fixture.test', path: '/',
    expiry: Math.floor(now / 1000) + 86400, isSecure: 1, isHttpOnly: 1, originAttributes,
    sameSite: 2, creationTime: (now - 1000) * 1000, lastAccessed: now * 1000,
  })) })
  const result = await h.run('firefox')
  assert.equal(result.importedCount, 1)
  assert.equal(result.skippedCount, 5)
  assert.equal(h.writes[0].value, 'account-0')
  assert.equal(h.writes[0].sameSite, 'strict')
  assert.equal(h.writes[0].creationDate, (now - 1000) / 1000)
  assert.match(result.warnings[0], /5 Firefox cookies/)
  assert.ok(!JSON.stringify(result).includes('account-'))
  h.assertClean()
})

test('cookie import preserves source timestamps, partitioning, and security attributes', async () => {
  const h = harness([fixture({ createdAt: now - 200_000, lastAccessedAt: now - 100_000,
    partitionKey: { topLevelSite: 'https://top.test', hasCrossSiteAncestor: true }, sameSite: 0 })])
  const result = await h.run()
  assert.equal(result.importedCount, 1)
  assert.equal(h.writes[0].creationDate, (now - 200_000) / 1000)
  assert.equal(h.writes[0].lastAccessDate, (now - 100_000) / 1000)
  assert.equal(h.writes[0].expirationDate, Math.floor((now + 86_400_000) / 1000))
  assert.equal(h.writes[0].httpOnly, true)
  assert.equal(h.writes[0].secure, true)
  assert.equal(h.writes[0].sameSite, 'no_restriction')
  assert.equal(JSON.stringify(h.writes[0].partitionKey), JSON.stringify({ topLevelSite: 'https://top.test', hasCrossSiteAncestor: true }))
  assert.equal(h.flushes, 1)
  h.assertClean()
})

test('missing, zero, invalid, and future timestamps always produce valid non-null cookie times', async () => {
  for (const value of [undefined, 0, -1, NaN, Infinity, now + 86_400_000]) {
    const h = harness([fixture({ createdAt: value, lastAccessedAt: value })])
    await h.run()
    assert.equal(h.writes[0].creationDate, now / 1000)
    assert.equal(h.writes[0].lastAccessDate, now / 1000)
    h.assertClean()
  }
})

test('Safari preserves source times and Firefox without timestamps gets valid fallbacks', async () => {
  for (const browser of ['safari', 'firefox'] as const) {
    const h = harness([fixture({ createdAt: now - 200_000, lastAccessedAt: now - 100_000 })])
    await h.run(browser)
    assert.equal(h.writes[0].lastAccessDate, (browser === 'safari' ? now - 100_000 : now) / 1000)
    h.assertClean()
  }
})

test('an ordinary rejected cookie is skipped and later cookies still import', async () => {
  let calls = 0
  const h = harness([fixture(), fixture({ name: 'second' })], {
    set: async () => { if (++calls === 1) throw new Error('rejected cookie') },
  })
  const result = await h.run()
  assert.equal(result.importedCount, 1)
  assert.equal(result.skippedCount, 1)
  assert.equal(h.flushes, 1)
  h.assertClean()
})

test('a network-service crash stops writes promptly and propagates to the import failure UI', async () => {
  let rejectWrite!: (error: Error) => void
  const h = harness([fixture(), fixture({ name: 'second' })], {
    set: () => new Promise((_, reject) => { rejectWrite = reject }),
  })
  const run = h.run()
  await new Promise(setImmediate)
  h.app.emit('child-process-gone', {}, { type: 'Utility', serviceName: 'unrelated.service' })
  await new Promise(setImmediate)
  assert.equal(h.waiting, true)
  h.app.emit('child-process-gone', {}, { type: 'Utility', serviceName: 'network.mojom.NetworkService' })
  await assert.rejects(run, /network service exited/)
  assert.equal(h.writes.length, 1)
  assert.equal(h.flushes, 0)
  h.assertClean()
  rejectWrite(new Error('late rejection'))
  await new Promise(setImmediate)
})

for (const stage of ['set', 'flush'] as const) {
  test(`a lost ${stage} callback times out once and cleans up the crash listener`, async () => {
    const h = harness([fixture(), fixture({ name: 'second' })], {
      [stage]: () => new Promise<void>(() => {}),
    })
    const run = h.run()
    await new Promise(setImmediate)
    mock.timers.tick(COOKIE_STORE_TIMEOUT_MS - 1)
    await new Promise(setImmediate)
    assert.equal(h.waiting, true)
    mock.timers.tick(1)
    await assert.rejects(run, /cookie store did not respond/)
    assert.equal(h.writes.length, stage === 'set' ? 1 : 2)
    h.assertClean()
  })
}
