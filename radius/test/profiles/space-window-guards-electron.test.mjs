import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import process from 'node:process'
import console from 'node:console'
import { setTimeout, clearTimeout } from 'node:timers'

// Real Electron windows with the production presentation, close and restart
// code. Opt-in: needs the pinned Electron and a leased virtual display.
test('a Space window can neither appear on its own nor hold its surface closing', {
  skip: process.platform !== 'darwin' || !process.env.RADIUS_ELECTRON_EXEC_PATH || !process.env.CODEX_VIRTUAL_DISPLAY_ID,
  timeout: 90_000,
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'space-guards-'))
  const radius = resolve(import.meta.dirname, '../..')
  const require = createRequire(import.meta.url)
  const { build } = createRequire(require.resolve('electron-vite'))('esbuild')
  // One bundle preserves the shared prompt/transaction registry just like the
  // real main process; independent bundles would create independent registries.
  await build({ stdin: { contents: `
export * from './src/main/features/profiles/window-manager/profile-space-presentation.ts'
export * from './src/main/features/profiles/window-manager/request-profile-window-close.ts'
export * from './src/main/windows/update-restart-window-close.ts'
export * from './src/main/windows/window-close-transaction.ts'
`, resolveDir: radius },
  bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: join(dir, 'runtime.cjs') })
  const headers = process.env.RADIUS_NODE_HEADERS ?? join(homedir(), 'Library/Caches/node-gyp/44.2.0/include/node')
  execFileSync('/usr/bin/clang++', ['-std=c++17', '-shared', '-fPIC', '-undefined', 'dynamic_lookup', '-fobjc-arc',
    '-framework', 'AppKit', '-I', headers, join(import.meta.dirname, 'fixtures/space-activation-guard.mm'),
    '-o', join(dir, 'activation-guard.node')])
  const env = { ...process.env, RADIUS_SPACES_TEST_DIR: dir, RADIUS_SPACES_STABLE_HOST: '1' }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(resolve(env.RADIUS_ELECTRON_EXEC_PATH), [join(import.meta.dirname, 'fixtures/space-window-guards-electron.mjs'),
    '--use-mock-keychain', '--disable-background-networking'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk }); child.stderr.on('data', chunk => { output += chunk })
  const timer = setTimeout(() => child.kill('SIGKILL'), 60_000)
  let code
  try { code = await new Promise((accept, reject) => { child.once('error', reject); child.once('exit', accept) }) }
  finally { clearTimeout(timer) }
  await writeFile(join(dir, 'runtime.log'), output)
  console.log(`Space window guard evidence: ${dir}`)
  const report = JSON.parse(await readFile(join(dir, 'result.json'), 'utf8'))
  assert.equal(code, 0, JSON.stringify(report.errors))
  assert.equal(report.passed, true)
  // Forced fault-injection exposures are caught and hidden by the JS guard.
  assert.equal(report.exposuresHidden, 2)
  // Each refused native order is reported with the native stack that asked for it.
  for (const window of ['a', 'b']) {
    const refusal = report.exposureRefusals.find(entry => entry.window === window)
    assert.ok(refusal, `no refusal event for ${window}: ${JSON.stringify(report.exposureRefusals)}`)
    assert.match(refusal.method, /^orderWindow:|^orderFrontRegardless$/)
    assert.ok(refusal.frames > 0 && refusal.callerFrame, JSON.stringify(refusal))
  }
  assert.equal(report.unanswered.accepted, false)
  assert.deepEqual(report.restartClosed.slice(0, 2).sort(), ['a', 'b'])
  assert.equal(report.restartClosed.at(-1), 'host')
})
