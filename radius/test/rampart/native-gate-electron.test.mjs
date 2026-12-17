import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, readFile, realpath, symlink, writeFile, stat, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { execFileSync, spawn } from 'node:child_process'
import process from 'node:process'
import { setTimeout, clearTimeout } from 'node:timers'

// Needs a locally built Electron fork; app CI has none, so it skips there.
test('native fork text gate with the real Rampart utility worker', { timeout: 240000, skip: process.env.RAMPART_NATIVE_ROOT ? false : 'Set RAMPART_NATIVE_ROOT to a built Electron fork worktree (fork-side test, not run in app CI)' }, async context => {
  assert.match(execFileSync('/usr/sbin/sysctl', ['-n', 'hw.model'], { encoding: 'utf8' }).trim(), /^VirtualMac/, 'Run native tests inside Tart with scripts/electron-vm-tests.mjs --rampart-root')
  assert(process.env.RAMPART_NATIVE_ROOT, 'Set RAMPART_NATIVE_ROOT to the exact built Electron worktree root')
  const lane = await realpath(process.env.RAMPART_NATIVE_ROOT)
  const out = join(lane, 'src/out', process.env.ELECTRON_BUILD || 'TestingSisoLocal')
  const receipt = JSON.parse(await readFile(join(out, 'build-receipt.json'), 'utf8'))
  assert.equal(await realpath(receipt.worktreeRoot), lane, 'receipt must belong to the requested lane')
  const executable = await realpath(join(out, 'Electron.app/Contents/MacOS/Electron'))
  assert.equal(await realpath(receipt.binary.path), executable)
  const binary = await stat(executable)
  assert.equal(binary.size, receipt.binary.size)
  assert.equal(Math.trunc(binary.mtimeMs), receipt.binary.mtimeMs)
  const dir = await mkdtemp(join(tmpdir(), 'rampart-native-gate-'))
  const root = resolve(import.meta.dirname, '../..')
  const source = join(lane, 'src/electron')
  const index = join(dir, 'receipt-index')
  const gitEnv = { ...process.env, GIT_INDEX_FILE: index }
  const git = args => execFileSync('git', ['-C', source, ...args], { env: gitEnv, encoding: 'utf8' }).trim()
  // Match the controller's content-tree receipt, including new untracked source.
  git(['read-tree', 'HEAD'])
  git(['add', '-A', '--', '.'])
  assert.equal(`v2:${git(['write-tree'])}`, receipt.source.fingerprint, 'fork source changed after the build')
  await rm(index)
  const require = createRequire(join(root, 'package.json'))
  const { build } = require(require.resolve('esbuild', { paths: [require.resolve('tsx')] }))
  await symlink(join(root, 'node_modules'), join(dir, 'node_modules'), 'dir')
  await mkdir(join(dir, 'resources'))
  await symlink(join(root, 'resources/rampart'), join(dir, 'resources/rampart'), 'dir')
  await build({ stdin: { resolveDir: root, contents: `export * from './src/main/features/rampart/model-worker.ts'` },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', outfile: join(dir, 'rampart-model-worker.js') })
  await build({ stdin: { resolveDir: root, contents: `export { NativeTextPaintGateService } from './src/main/features/rampart/native-text-gate'; export { RampartModelService } from './src/main/features/rampart/model-service'; export { toggleRampartPreview } from './src/main/features/rampart/preview-service';` },
    bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: join(dir, 'controller.cjs') })
  await copyFile(join(import.meta.dirname, process.env.RAMPART_NATIVE_INK === '1' ? 'fixtures/native-ink-electron.cjs' : 'fixtures/native-gate-electron.cjs'), join(dir, 'fixture.cjs'))
  const env = { ...process.env, RAMPART_TEST_DIR: dir, RAMPART_MODEL_DIR: join(root, 'resources/rampart'),
    RADIUS_RAMPART_NATIVE_TEXT_GATE: '1',
    ELECTRON_EARLY_REGISTER_SCHEMES: JSON.stringify([{ scheme: 'radius', privileges: { standard: true, secure: true } }]) }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.NODE_PATH
  const child = spawn(executable, [join(dir, 'fixture.cjs'),
    '--site-per-process', '--use-mock-keychain', '--disable-background-networking'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const timer = setTimeout(() => child.kill('SIGKILL'), 210000)
  let code
  try { code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve) }) }
  finally { clearTimeout(timer) }
  await writeFile(join(dir, 'runtime.log'), output)
  context.diagnostic(`Native runtime evidence: ${dir}`)
  const report = JSON.parse(await readFile(join(dir, 'result.json'), 'utf8').catch(() => { throw Error(output.slice(-4000)) }))
  assert.equal(code, 0, JSON.stringify(report))
  assert.equal(report.passed, true, JSON.stringify(report))
  assert.equal(`v${report.electron}`, receipt.binary.version)
})
