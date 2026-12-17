import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test as nodeTest } from 'node:test'
import { createHash } from 'node:crypto'
import { generateSyncSecret, syncKeyId, decryptSyncMap, encryptSyncMap } from '../../src/main/features/sync/sync-crypto'
import { editSyncMap, readSyncMap } from '../../src/main/features/sync/sync-model'
import type { BrowserSyncService } from '../../src/main/features/sync/sync-service'
import type { SyncAccount } from '../../../website/src/lib/browser-sync-store'

const syncStoreUrl = new URL('../../../website/src/lib/browser-sync-store.ts', import.meta.url)
const hasSyncStore = existsSync(syncStoreUrl)
const require = createRequire(import.meta.url)
const { build } = hasSyncStore
  ? createRequire(new URL('../../../website/package.json', import.meta.url))('esbuild')
  : { build: null as never }
const { transactSync } = hasSyncStore
  ? (require('../../../website/src/lib/browser-sync-store.ts') as typeof import('../../../website/src/lib/browser-sync-store'))
  : { transactSync: null as never }
const test: typeof nodeTest = ((name: string, fnOrOpts: unknown, maybeFn?: unknown) =>
  typeof fnOrOpts === 'function'
    ? nodeTest(name, { skip: !hasSyncStore && 'Requires private website/ browser-sync-store outside standalone OSS repo' }, fnOrOpts as never)
    : nodeTest(name, { skip: !hasSyncStore && 'Requires private website/ browser-sync-store outside standalone OSS repo', ...(fnOrOpts as object) }, maybeFn as never)) as typeof nodeTest
type Timer = { fn: () => void; delay: number }
type Fixture = { directory: string; user?: string; failedSessionReads?: number; timers: Set<Timer>; keys: Map<string, unknown>; profile: { id: string; name: string; color: string; searchProvider?: { id: string; searchUrlTemplate?: string } } }
type FixtureBuilder = {
  onResolve(options: { filter: RegExp }, callback: (args: { path: string }) => { path: string; namespace: string } | undefined): void
  onLoad(options: { filter: RegExp; namespace: string }, callback: (args: { path: string }) => { contents: string; loader: string }): void
}
const globals = globalThis as typeof globalThis & { __radiusSyncFixture?: Fixture }

test('service stages failed recovery separately and resumes saved enrollment without auto-uploading profiles', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'radius-sync-service-'))
  const originalFetch = globalThis.fetch
  let service: BrowserSyncService | undefined
  let stored: SyncAccount | null = null
  const fixture = globals.__radiusSyncFixture = { directory, user: 'user_a', keys: new Map(), timers: new Set<Timer>(), profile: { id: 'work', name: 'Work', color: 'blue', searchProvider: { id: 'google' } } } as Fixture
  const modules: Record<string, string> = {
    electron: `export const app = { isPackaged: false, getPath: () => globalThis.__radiusSyncFixture.directory }; export const session = {}; export const net = { fetch: (...args) => globalThis.fetch(...args) };`,
    '@main/lib/workos-auth': `export async function getWorkOSAuthSession(options = {}) {
      const f = globalThis.__radiusSyncFixture;
      if (f.failedSessionReads > 0) { f.failedSessionReads--; if (options.rejectIfUnavailable) throw new Error('Transient keychain read'); return { authenticated: false }; }
      return f.user ? { authenticated: true, user: { id: f.user } } : { authenticated: false };
    } export async function getWorkOSAuthAccessToken() { return 'fixture-token'; }`,
    '@main/lib/storage/secure-json-store': `export class SecureJsonStore { constructor(options) { this.name = options.fileName; } async load() { return structuredClone(globalThis.__radiusSyncFixture.keys.get(this.name) ?? null); } async save(value) { globalThis.__radiusSyncFixture.keys.set(this.name, structuredClone(value)); } async clear() { globalThis.__radiusSyncFixture.keys.delete(this.name); } }`,
    '@main/features/profiles/registry/profile-registry': `export function getProfileRegistry() { return { getProfile: () => globalThis.__radiusSyncFixture.profile, listProfiles: () => [globalThis.__radiusSyncFixture.profile] }; }`,
    '@main/features/settings/radius-config': `export function getRadiusConfig() { return { update(changes) { for (const change of changes) { const key = change.path[2]; globalThis.__radiusSyncFixture.profile[key === 'search_provider' ? 'searchProvider' : key] = change.value; } } }; }`,
    '@main/features/profiles/import/create-or-import-profile': `export function createProfile() { throw new Error('Not used'); } export async function prepareProfileBuiltIns() {}`,
    '@main/features/tabs/tab-session-store': `export function readTabSessionWindows() { return []; }`,
  }
  try {
    const outfile = join(directory, 'service.mjs')
    await build({ entryPoints: [resolve(import.meta.dirname, '../../src/main/features/sync/sync-service.ts')], bundle: true, platform: 'node', format: 'esm', outfile,
      banner: { js: `
        function setTimeout(fn, delay) { const timer = { fn, delay, unref() {} }; globalThis.__radiusSyncFixture.timers.add(timer); return timer; }
        function clearTimeout(timer) { globalThis.__radiusSyncFixture.timers.delete(timer); }
      ` },
      tsconfig: resolve(import.meta.dirname, '../../tsconfig.node.json'), logLevel: 'silent', define: { 'import.meta.env': JSON.stringify({ MAIN_VITE_INSPECTOR_API_BASE_URL: 'http://127.0.0.1:1234' }) },
      plugins: [{ name: 'service-boundaries', setup(builder: FixtureBuilder) {
        builder.onResolve({ filter: /.*/ }, (args: { path: string }) => Object.hasOwn(modules, args.path) ? { path: args.path, namespace: 'fixture' } : undefined)
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, (args: { path: string }) => ({ contents: modules[args.path], loader: 'js' }))
      } }],
    })
    globalThis.fetch = async (_url, init) => {
      try {
        const result = transactSync(stored, JSON.parse(String(init?.body)), Date.now())
        stored = result.account
        return Response.json(result.response)
      } catch (error) { return Response.json({ error: (error as Error).message }, { status: 403 }) }
    }
    const { BrowserSyncService } = await import(pathToFileURL(outfile).href)
    service = new BrowserSyncService()
    const current = service as BrowserSyncService
    current.start()
    const recovery = await current.recovery('create')
    await current.enroll('create', recovery)
    await current.syncNow()
    assert.deepEqual(current.status().state?.profiles, {})
    assert.equal(Object.keys(stored!.documents).filter(id => id.startsWith('profile:')).length, 0)
    await t.test('preserves initial and subsequently selected custom search providers without publishing a clear', async () => {
      const custom = { id: 'custom', searchUrlTemplate: 'https://private.example/search?q={searchTerms}' }
      fixture.profile.searchProvider = custom
      await current.publishProfile('work')
      await current.syncNow()
      assert.deepEqual(fixture.profile.searchProvider, custom)
      const id = `profile:${current.status().state!.profiles.work}`
      const shared = () => readSyncMap(decryptSyncMap(recovery.key, recovery.account, id, stored!.documents[id].ciphertext))
      assert.equal(shared().search_provider, undefined)
      assert.equal(JSON.stringify(shared()).indexOf('private.example'), -1)
      fixture.profile.searchProvider = { id: 'google' }
      await current.syncNow()
      fixture.profile.searchProvider = custom
      await current.syncNow()
      assert.deepEqual(fixture.profile.searchProvider, custom)
      assert.equal(shared().search_provider, 'google')
      // A remote built-in change advances the baseline but cannot replace the
      // excluded local provider or be echoed back as the old built-in.
      const deviceId = 'remote_device_123456', deviceSecret = generateSyncSecret()
      stored = transactSync(stored, { version: 1, action: 'join', deviceId, deviceSecret, keyId: syncKeyId(recovery.key) }, Date.now()).account
      const doc = stored.documents[id]
      const map = decryptSyncMap(recovery.key, recovery.account, id, doc.ciphertext)
      const edited = editSyncMap(map, readSyncMap(map), { ...readSyncMap(map), search_provider: 'bing' }, deviceId)
      stored = transactSync(stored, { version: 1, action: 'exchange', deviceId, deviceSecret,
        changes: [{ id, baseRevision: doc.revision, ciphertext: encryptSyncMap(recovery.key, recovery.account, id, edited) }] }, Date.now()).account
      const revision = stored.revision
      await current.syncNow(); await current.syncNow()
      assert.deepEqual(fixture.profile.searchProvider, custom)
      assert.equal(shared().search_provider, 'bing')
      assert.equal(stored.revision, revision)
      fixture.profile.searchProvider = { id: 'google' }
      await current.syncNow()
      assert.equal(shared().search_provider, 'google')
      fixture.profile.searchProvider = { ...custom, id: 'google' }
      await current.syncNow()
      assert.deepEqual(fixture.profile.searchProvider, { ...custom, id: 'google' })
      assert.equal(shared().search_provider, 'google')
      fixture.profile.searchProvider = undefined
      await current.syncNow()
      assert.equal(shared().search_provider, undefined)
      assert.equal(fixture.profile.searchProvider, undefined)
    })
    await current.publishProfile('work')
    await current.syncNow()
    const suffix = createHash('sha256').update(recovery.account).digest('hex')
    const before = await readFile(join(directory, `browser-sync-${suffix}.json`), 'utf8')
    const keyBefore = structuredClone(globals.__radiusSyncFixture.keys.get(`browser-sync-key-${suffix}.json`))
    await assert.rejects(current.enroll('join', { ...recovery, key: generateSyncSecret() }), /recovery file does not match/)
    assert.equal(await readFile(join(directory, `browser-sync-${suffix}.json`), 'utf8'), before)
    assert.deepEqual(globals.__radiusSyncFixture.keys.get(`browser-sync-key-${suffix}.json`), keyBefore)
    current.stop()
    service = new BrowserSyncService()
    const restarted = service as BrowserSyncService
    restarted.start()
    await restarted.recovery('join', recovery) // Wait for serialized startup load.
    assert.equal(restarted.status().enabled, true)
    assert.equal(restarted.status().state?.engine.deviceId, current.status().state?.engine.deviceId)
    globals.__radiusSyncFixture.user = 'user_b'
    restarted.accountChanged()
    await restarted.recovery('create')
    assert.equal(restarted.status().state, undefined)
    assert.equal(restarted.status().enabled, false)
    restarted.stop()
    await t.test('retries transient account discovery with backoff, but not sign-out or stop', async () => {
      const settle = async (value: BrowserSyncService) => { await (value as unknown as { tail: Promise<unknown> }).tail }
      const tick = async (value: BrowserSyncService) => {
        assert.equal(fixture.timers.size, 1)
        const timer = [...fixture.timers][0]
        fixture.timers.delete(timer); timer.fn(); await settle(value)
        return timer.delay
      }
      fixture.user = 'user_a'; fixture.failedSessionReads = 2
      service = new BrowserSyncService()
      const retrying = service as BrowserSyncService
      retrying.start(); await settle(retrying)
      assert.equal(retrying.status().signedIn, false)
      assert.equal(await tick(retrying), 1000)
      assert.equal(retrying.status().signedIn, false)
      assert.equal(await tick(retrying), 2000)
      assert.equal(retrying.status().enabled, true)
      assert.equal(retrying.status().state?.engine.deviceId, current.status().state?.engine.deviceId)
      fixture.failedSessionReads = 1
      retrying.accountChanged(); await settle(retrying)
      assert.equal(fixture.timers.size, 1)
      const pending = [...fixture.timers][0]
      retrying.stop(); pending.fn(); await settle(retrying)
      assert.equal(fixture.timers.size, 0)
      assert.equal(retrying.status().signedIn, false)
      fixture.failedSessionReads = 0; fixture.user = undefined
      retrying.start(); await settle(retrying)
      assert.equal(retrying.status().enabled, false)
      assert.equal(fixture.timers.size, 0)
      retrying.stop()
    })
  } finally {
    service?.stop(); globalThis.fetch = originalFetch; delete globals.__radiusSyncFixture
    await rm(directory, { recursive: true, force: true })
  }
})
