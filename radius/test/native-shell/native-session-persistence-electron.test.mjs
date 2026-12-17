import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { setTimeout, clearTimeout } from 'node:timers'
import test from 'node:test'

test('native persistence coordinator writes and restores a real profile without a host renderer', {
  skip: !process.env.RADIUS_ELECTRON_EXEC_PATH, timeout: 60000,
}, async t => {
  const require = createRequire(import.meta.url)
  const esbuild = createRequire(require.resolve('vite/package.json'))('esbuild')
  const root = resolve(import.meta.dirname, '../..')
  const dir = await mkdtemp(join(tmpdir(), 'radius-native-persistence-'))
  t.diagnostic(`Evidence: ${dir}`)
  await esbuild.build({ entryPoints: {
    persistence: join(root, 'src/main/features/tabs/native-window-session-persistence.ts'),
    writer: join(root, 'src/main/features/tabs/profile-session-writer.ts'),
    worker: join(root, 'src/main/features/tabs/recently-closed-storage-worker.ts'),
    client: join(root, 'src/main/features/tabs/recently-closed-storage-client.ts'),
    store: join(root, 'src/main/features/tabs/tab-session-store.ts'),
    agents: join(root, 'src/main/features/browser-harness/agent-tabs/native-agent-tabs-service.ts'),
    registry: join(root, 'src/main/features/browser-harness/agent-tabs/native-agent-tabs-registry.ts'),
    driver: join(root, '../packages/browser-runtime/src/electron-driver.ts'),
  }, bundle: true, platform: 'node', format: 'cjs', outdir: dir, outExtension: { '.js': '.cjs' },
  external: ['electron'], tsconfig: join(root, 'tsconfig.node.json'),
  plugins: [{ name: 'isolated-application-policy', setup(build) {
    const stubs = {
      '@main/features/profiles/registry/profile-registry': 'export const getProfileRegistry = () => globalThis.__persistenceRegistry',
      '@main/features/profiles/window-manager/profile-space-presentation': 'export const profileSpaceHost = w => w; export const activeProfileSpaceWindow = w => w',
      '@main/lib/observability/operation': 'export const observeSyncOperation = (_name, run) => run()',
      './tab-session-monitor': 'export const reportTabSessionFailure = (...args) => console.error("SESSION_FAILURE", ...args); export const reportTabSessionSuccess = () => {}',
    }
    build.onResolve({ filter: /.*/ }, args => args.path in stubs ? { path: args.path, namespace: 'policy' } : undefined)
    build.onLoad({ filter: /.*/, namespace: 'policy' }, args => ({ contents: stubs[args.path], loader: 'js' }))
  } }] })
  for (const phase of ['save', 'restart']) {
    const env = { ...process.env, RADIUS_PERSISTENCE_DIR: dir, RADIUS_PERSISTENCE_PHASE: phase }
    delete env.ELECTRON_RUN_AS_NODE
    const child = spawn(env.RADIUS_ELECTRON_EXEC_PATH,
      [join(import.meta.dirname, 'fixtures/native-session-persistence-electron.mjs'), '--use-mock-keychain'],
      { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout.on('data', value => { output += value })
    child.stderr.on('data', value => { output += value })
    const timer = setTimeout(() => child.kill('SIGKILL'), 25000)
    try {
      const exit = await new Promise((done, fail) => { child.once('exit', (code, signal) => done({ code, signal })); child.once('error', fail) })
      await writeFile(join(dir, `${phase}.log`), output)
      assert.deepEqual(exit, { code: 0, signal: null }, output)
      assert.match(output, new RegExp(`NATIVE_PERSISTENCE_${phase.toUpperCase()}_PASSED`))
    } finally { clearTimeout(timer) }
  }
  const report = require(join(dir, 'restart.json'))
  assert.equal(report.hostURL, '')
  assert.equal(report.lazyMaterialized, false)
  assert.equal(report.agentExcluded, true)
})
