import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { test } from 'node:test'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, writeFile, rm, readdir, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { URL } from 'node:url'
import process from 'node:process'
import console from 'node:console'
import { launch, redisCommand, waitFor } from './full-stack-support.mjs'

const nativeBookmarks = process.env.RADIUS_SYNC_TEST_BOOKMARKS !== '0'
const root = resolve(import.meta.dirname, '../../..')
const websiteRequire = createRequire(new URL('../../../website/package.json', import.meta.url))
const { build } = websiteRequire('esbuild')

test(`two Electron services enroll, converge and recover through signed HTTP + durable Redis CAS (${nativeBookmarks ? 'with native bookmarks' : 'profiles and remote tabs'})`, {
  timeout: 180000,
}, async () => {
  assert(process.env.RADIUS_SYNC_REDIS_SERVER, 'Set RADIUS_SYNC_REDIS_SERVER to a local valkey-server or redis-server executable')
  const environment = spawnSync('make', ['--no-print-directory', 'radius-electron-env'], { cwd: root, encoding: 'utf8' })
  assert.equal(environment.status, 0, environment.stderr)
  const settings = Object.fromEntries(environment.stdout.split('\n').filter(line => /^[A-Z_]+=/.test(line)).map(line => { const i = line.indexOf('='); return [line.slice(0, i), line.slice(i + 1)] }))
  const executable = process.env.RADIUS_ELECTRON_EXEC_PATH || settings.RADIUS_ELECTRON_EXEC_PATH
  const version = process.env.RADIUS_SYNC_EXPECT_ELECTRON_VERSION || JSON.parse(await readFile(settings.LOCAL_ELECTRON_BUILD_RECEIPT, 'utf8')).binary.version.replace(/^v/, '')
  const directory = await mkdtemp(join(tmpdir(), 'radius-sync-stack-'))
  // macOS Unix-domain sockets have a short path limit.
  const socket = join(directory, 'redis.sock')
  const peers = [], databases = []
  let server
  const baseEnv = { ...process.env }
  delete baseEnv.ELECTRON_RUN_AS_NODE
  // Test backend configuration is assigned by the fixture, not inherited.
  for (const key of Object.keys(baseEnv)) if (/WORKOS|AUTH0|RADIUS_SYNC_/.test(key)) delete baseEnv[key]
  async function startDatabase() {
    await mkdir(join(directory, 'redis'), { recursive: true })
    const process = spawn(globalThis.process.env.RADIUS_SYNC_REDIS_SERVER, ['--port', '0', '--unixsocket', socket, '--unixsocketperm', '700', '--dir', join(directory, 'redis'), '--appendonly', 'yes', '--appendfsync', 'always', '--save', '', '--daemonize', 'no'], { stdio: ['ignore', 'pipe', 'pipe'] })
    databases.push(process)
    let output = ''
    process.stdout.on('data', value => { output += value }); process.stderr.on('data', value => { output += value })
    await waitFor(async () => { if (process.exitCode !== null) throw new Error(output); try { return await redisCommand(socket, ['PING']) === 'PONG' } catch { return false } }, 'Database did not start')
    return async () => { const exited = new Promise(resolve => process.once('exit', resolve)); await redisCommand(socket, ['SHUTDOWN', 'SAVE']).catch(() => {}); await exited }
  }
  try {
    let stopDatabase = await startDatabase()
    const josePath = websiteRequire.resolve('jose')
    const serverFile = join(directory, 'server.cjs')
    await build({ entryPoints: [join(root, 'website/test/browser-sync/full-stack-server.ts')], bundle: true, platform: 'node', format: 'cjs', outfile: serverFile,
      tsconfig: join(root, 'website/tsconfig.json'), logLevel: 'silent', plugins: [{ name: 'local-jwks-transport', setup(builder) {
        builder.onResolve({ filter: /^jose$/ }, () => ({ path: 'jose', namespace: 'test-jwks' }))
        builder.onLoad({ filter: /.*/, namespace: 'test-jwks' }, () => ({ loader: 'js', resolveDir: root, contents: `
          export * from ${JSON.stringify(josePath)};
          import * as actual from ${JSON.stringify(josePath)};
          export function createRemoteJWKSet(url, options) {
            return actual.createRemoteJWKSet(url, { ...options, [actual.customFetch]: async (input) => {
              if (String(input) !== 'https://api.workos.com/sso/jwks/client_sync_local_test') throw new Error('Unexpected JWKS URL');
              return Response.json(globalThis.__syncTestJwks());
            }});
          }` }))
      } }],
    })
    server = launch(process.execPath, [serverFile], { ...baseEnv, SYNC_TEST_REDIS_SOCKET: socket })
    const backend = await server.call('ready')
    const peerFile = join(directory, 'peer.cjs')
    const boundaries = {
      // Persistence remains real; keep unrelated production telemetry offline.
      '@main/lib/observability/sentry-runtime': 'export function withSentryMain() {}',
      '@main/lib/workos-auth': `export async function getWorkOSAuthSession() { return { authenticated: true, user: { id: process.env.SYNC_TEST_USER } }; } export async function getWorkOSAuthAccessToken() { return process.env.SYNC_TEST_TOKEN; }`,
      '@main/lib/agent-runtime/open-path': `export async function openFileInRadiusTab() { throw new Error('Not used in sync fixture'); }`,
      '@main/features/downloads/session': 'export function registerDownloadsForSession() {}',
      '@main/features/files/file-preview-protocol': 'export async function registerFilePreviewProtocolForProfile() {}',
      '@main/features/profiles/session/display-media': 'export function registerDisplayMediaForSession() {}',
      '@main/features/profiles/session/webauthn-accounts': 'export function registerWebAuthnAccountSelectionForSession() {}',
      '@main/features/radius-core-surfaces/loader': 'export async function loadRadiusCoreExtensionForProfile() {}',
      '@main/features/radius-webui-resource-bundles/loader': 'export async function registerRadiusWebUiResourceBundlesForProfile() {}',
    }
    await build({ entryPoints: [join(import.meta.dirname, 'full-stack-peer.electron.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: peerFile,
      tsconfig: join(root, 'radius/tsconfig.node.json'), logLevel: 'silent', define: { 'import.meta.env': JSON.stringify({ MAIN_VITE_INSPECTOR_API_BASE_URL: backend.url }) },
      plugins: [{ name: 'identity-and-unrelated-boot-services', setup(builder) {
        builder.onResolve({ filter: /.*/ }, args => Object.hasOwn(boundaries, args.path) ? { path: args.path, namespace: 'peer-boundary' } : undefined)
        builder.onLoad({ filter: /.*/, namespace: 'peer-boundary' }, args => ({ contents: boundaries[args.path], loader: 'js' }))
      } }],
    })
    async function peer(name) {
      const data = join(directory, name, 'data'), home = join(directory, name, 'home')
      const instance = launch(executable, [peerFile, '--use-mock-keychain'], { ...baseEnv, SYNC_TEST_DATA: data, RADIUS_HOME: home,
        SYNC_TEST_USER: 'user_sync_e2e', SYNC_TEST_TOKEN: backend.token, RADIUS_SYNC_EXPECT_ELECTRON_VERSION: version,
        SYNC_TEST_SETTINGS_ADDON: join(root, 'radius', 'native', 'macos-settings', 'build', 'Release', 'macos_settings_bridge.node'),
        ELECTRON_EARLY_REGISTER_SCHEMES: JSON.stringify([{ scheme: 'radius', privileges: { standard: true, secure: true } }]),
      })
      peers.push(instance)
      const runtime = await instance.call('ready')
      assert.equal(runtime.electron, version); assert.equal(runtime.userData, data)
      return instance
    }
    let a = await peer('a'), b = await peer('b')
    const pa = await a.call('createProfile', { name: 'Private research fixture' })
    const recoveryFile = join(directory, 'recovery.json')
    const settingsAction = (peer, operation, options = {}, extra = {}) => peer.call('settingsAction', { action: { type: 'browser-sync', operation, ...options }, ...extra })
    await settingsAction(a, 'create', {}, { confirm: false, file: recoveryFile })
    assert.equal((await a.call('status')).state, undefined)
    await assert.rejects(stat(recoveryFile), { code: 'ENOENT' })
    await settingsAction(a, 'create', {}, { confirm: true, file: recoveryFile })
    const recovery = JSON.parse(await readFile(recoveryFile, 'utf8'))
    assert.equal((await stat(recoveryFile)).mode & 0o777, 0o600)
    await assert.rejects(settingsAction(a, 'export', {}, { file: recoveryFile }), /EEXIST/)
    assert.equal(JSON.parse(await readFile(recoveryFile, 'utf8')).key, recovery.key)
    await settingsAction(b, 'join', {}, { file: recoveryFile })
    const sync = async (...instances) => { for (const instance of instances) { await instance.call('sync'); const s = await instance.call('status'); assert.equal(s.error, undefined) } }
    await sync(a, b)
    assert.equal(Object.keys((await server.call('account')).documents).filter(id => !id.startsWith('device:')).length, 0)
    if (!nativeBookmarks) await assert.rejects(a.call('category', { category: 'bookmarks', enabled: true }), /does not yet support bookmark sync/)
    const id = randomUUID(), folder = randomUUID()
    const nodes = [{ id: folder, parent: 'bar', index: 0, title: 'Private research folder', url: '' }, { id, parent: folder, index: 0, title: 'Confidential fixture title', url: 'https://example.test/private-research' }]
    if (nativeBookmarks) await a.call('bookmarks', { profileId: pa.id, nodes })
    await settingsAction(a, 'publish', { profileId: pa.id }, { confirm: false })
    assert.deepEqual((await a.call('status')).state.profiles, {})
    await settingsAction(a, 'publish', { profileId: pa.id }, { confirm: true })
    if (nativeBookmarks) await a.call('category', { category: 'bookmarks', enabled: true })
    await a.call('category', { category: 'tabs', enabled: true })
    await a.call('tabs', { profileId: pa.id, tabs: [
      { id: 'tab-0', browserTabId: 101, url: 'https://example.test/remote-tab', title: 'Remote tab', restoreDisposition: 'immediate' },
      { id: 'tab-1', browserTabId: 102, url: 'file:///private/fixture', title: 'Local tab', restoreDisposition: 'on-demand' },
      { id: 'tab-2', browserTabId: 103, url: 'https://user:password@example.test/', title: 'Secret tab', restoreDisposition: 'on-demand' },
    ] })
    await sync(a, b, a, b)
    const remoteId = (await a.call('status')).state.profiles[pa.id]
    await b.call('download', { remoteId })
    if (nativeBookmarks) await b.call('category', { category: 'bookmarks', enabled: true })
    await b.call('category', { category: 'tabs', enabled: true })
    await sync(b, a, b)
    let sb = await b.call('status')
    const pb = sb.profiles.find(p => sb.state.profiles[p.id] === remoteId)
    assert(pb)
    const canonical = nodes => nodes.sort((a, b) => a.id.localeCompare(b.id))
    if (nativeBookmarks) assert.deepEqual(canonical(await b.call('bookmarks', { profileId: pb.id })), canonical(nodes))
    const deviceA = (await a.call('status')).state.engine.deviceId
    assert.deepEqual(sb.documents[`tabs:${deviceA}:${remoteId}`].tabs, [{ url: 'https://example.test/remote-tab', title: 'Remote tab' }])
    const rows = await b.call('rows')
    const remoteTab = rows.find(row => row.actionPayload?.type === 'open-profile-url')
    assert.deepEqual(remoteTab.actionPayload, { type: 'open-profile-url', profileId: pb.id, url: 'https://example.test/remote-tab' })
    assert(!JSON.stringify(rows).includes(recovery.key))
    if (process.env.CODEX_VIRTUAL_DISPLAY_ID && process.env.SYNC_TEST_ARTIFACT_DIR) {
      await mkdir(process.env.SYNC_TEST_ARTIFACT_DIR, { recursive: true })
      const preview = await b.call('preview', { file: join(process.env.SYNC_TEST_ARTIFACT_DIR, 'connected-sync-settings.png') })
      assert.equal(preview.enabled, true)
      console.log('SYNC_STACK: connected settings captured at', preview.file)
    }
    assert(!(await readFile(sb.configPath, 'utf8')).includes('https://example.test/private-research'))
    const cloud = JSON.stringify(await server.call('account'))
    for (const secret of ['Private research', 'Confidential fixture', 'example.test', recovery.key]) assert(!cloud.includes(secret), `Cloud contained plaintext ${secret}`)
    const keysFile = (await readdir(join(directory, 'b/data'))).find(name => name.startsWith('browser-sync-key-'))
    assert(keysFile)
    assert(!(await readFile(join(directory, 'b/data', keysFile))).includes(Buffer.from(recovery.key)))

    // Failed recovery must preserve the established keys, state and device.
    const wrongFile = join(directory, 'wrong-recovery.json')
    await writeFile(wrongFile, JSON.stringify({ ...recovery, key: Buffer.alloc(32, 7).toString('base64url') }), { mode: 0o600 })
    const deviceB = sb.state.engine.deviceId
    await assert.rejects(settingsAction(b, 'join', {}, { file: wrongFile }), /recovery file does not match/)
    assert.equal((await b.call('status')).state.engine.deviceId, deviceB)
    console.log('SYNC_STACK: enrolled, profile data and remote tabs converged, wrong recovery rejected')

    if (nativeBookmarks) {
      // Excluding a URL is reversible even after the originating process restarts.
      await a.call('bookmarks', { profileId: pa.id, nodes: nodes.map(n => n.id === id ? { ...n, title: 'Local-only fixture', url: 'file:///private/sync-round-trip' } : n) })
      await sync(a, b, a, b)
      assert.equal((await a.call('bookmarks', { profileId: pa.id })).find(n => n.id === id).url, 'file:///private/sync-round-trip')
      assert(!(await b.call('bookmarks', { profileId: pb.id })).some(n => n.id === id))
      assert(!JSON.stringify((await a.call('status')).documents).includes('file:///private'))
      await a.stop(); a = await peer('a')
      await a.call('bookmarks', { profileId: pa.id, nodes })
      await sync(a, b, a, b)
      assert.deepEqual(canonical(await a.call('bookmarks', { profileId: pa.id })), canonical(nodes))
      assert.deepEqual(canonical(await b.call('bookmarks', { profileId: pb.id })), canonical(nodes))
      console.log('SYNC_STACK: local-only bookmark round trip survived process restart')
    }

    // Independent offline changes, native deletion against an offline rename.
    await server.call('offline', { value: true })
    await a.call('preferences', { profileId: pa.id, values: { name: 'Offline name' } })
    await b.call('preferences', { profileId: pb.id, values: { color: 'purple' } })
    if (nativeBookmarks) await a.call('bookmarks', { profileId: pa.id, nodes: nodes.filter(n => n.id !== id) })
    if (nativeBookmarks) await b.call('bookmarks', { profileId: pb.id, nodes: nodes.map(n => n.id === id ? { ...n, title: 'Offline rename' } : n) })
    await a.call('sync'); await b.call('sync')
    assert((await a.call('status')).error)
    await b.stop(); b = await peer('b')
    assert.equal((await b.call('status')).state.engine.deviceId, deviceB)
    await server.call('offline', { value: false })
    await sync(a, b, a, b, a, b)
    sb = await b.call('status')
    assert.equal(sb.profiles.find(p => p.id === pb.id).name, 'Offline name')
    assert.equal((await a.call('status')).profiles.find(p => p.id === pa.id).color, 'purple')
    if (nativeBookmarks) assert(!(await b.call('bookmarks', { profileId: pb.id })).some(n => n.id === id))
    console.log('SYNC_STACK: offline edits and process restart converged')

    // A lost HTTP reply retries byte-identical ciphertext after real disk reload.
    await a.call('preferences', { profileId: pa.id, values: { name: 'Lost reply test' } })
    await server.call('dropNext')
    await a.call('sync')
    assert((await a.call('status')).error)
    const sent = (await server.call('records')).filter(r => r.deviceId === deviceA && r.changes.length).at(-1).changes
    await a.stop(); a = await peer('a')
    assert.equal((await a.call('status')).state.engine.deviceId, deviceA)
    await server.call('offline', { value: false })
    await sync(a, b, a, b)
    const retried = (await server.call('records')).filter(r => r.deviceId === deviceA && r.changes.length).at(-1).changes
    assert.deepEqual(retried, sent)
    console.log('SYNC_STACK: lost reply retried identical ciphertext')

    // Optional settings can be removed, not just replaced by another value.
    await a.call('preferences', { profileId: pa.id, values: { color: null, search_provider: null } })
    await sync(a, b, a, b)
    const optional = (await b.call('status')).profiles.find(p => p.id === pb.id)
    assert.equal(optional.color, undefined)
    assert.equal(optional.searchProvider, undefined)

    await a.call('category', { category: 'tabs', enabled: false })
    await sync(a, b)
    assert.deepEqual((await b.call('status')).documents[`tabs:${deviceA}:${remoteId}`].tabs, [])
    await b.call('pause')
    await a.call('preferences', { profileId: pa.id, values: { name: 'While paused' } })
    await sync(a)
    await b.call('sync')
    assert.notEqual((await b.call('status')).profiles.find(p => p.id === pb.id).name, 'While paused')
    await b.call('resume'); await sync(b)
    assert.equal((await b.call('status')).profiles.find(p => p.id === pb.id).name, 'While paused')

    // Restart the actual append-only database; data and revocation must survive.
    const beforeRestart = await server.call('account')
    await stopDatabase(); stopDatabase = await startDatabase()
    assert.deepEqual(await server.call('account'), beforeRestart)
    await a.call('revoke', { deviceId: deviceB })
    const revoked = await server.call('account')
    await stopDatabase(); stopDatabase = await startDatabase()
    assert.deepEqual(await server.call('account'), revoked)
    await b.call('sync')
    assert.equal((await b.call('status')).state.revoked, true)
    assert.equal((await b.call('status')).enabled, false)
    const other = await server.call('ready', { user: 'other_user' })
    await a.call('account', { user: 'other_user', token: other.token })
    assert.equal((await a.call('status')).state, undefined)
    const security = await server.call('security')
    console.log('SYNC_FULL_STACK_PASSED', JSON.stringify({ electron: version, peers: 2, settingsActions: true, nativeBookmarks, diskRestart: true, durableDatabaseRestart: true, ...security }))
  } finally {
    await Promise.all(peers.map(peer => peer.stop()))
    await server?.stop()
    for (const child of databases) if (child.exitCode === null && !child.signalCode) { const exited = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGTERM'); await exited }
    await rm(directory, { recursive: true, force: true })
  }
})
