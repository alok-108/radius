import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import test from 'node:test'
import { fileURLToPath, URL } from 'node:url'

const scripts = fileURLToPath(new URL('../../scripts/', import.meta.url))
const macOnly = { skip: process.platform !== 'darwin' }

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'radius-native-cache-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  function write(file, value) {
    const target = path.join(root, file)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, value)
  }
  for (const file of ['rebuild-native-addons.cjs', 'lib/local-electron-headers.cjs',
    'lib/native-header-download.cjs', 'lib/build-concurrency.cjs', 'lib/dev-build-lock.cjs']) {
    mkdirSync(path.dirname(path.join(root, 'scripts', file)), { recursive: true })
    cpSync(path.join(scripts, file), path.join(root, 'scripts', file))
  }
  write('node_modules/electron/package.json', JSON.stringify({
    version: '44.2.0-sandbox.2.0.30', electronUpstream: '44.2.0',
    releaseKitElectronMirror: 'file:///unused',
  }))
  const addon = path.posix.join('native', 'macos-native-browser-shell')
  write(`${addon}/binding.gyp`, JSON.stringify({ targets: [{ target_name: 'fixture' }] }))
  write(`${addon}/src/swift/Sources/App.swift`, '// initial')
  write(`${addon}/src/swift/Package.resolved`, '{}')
  for (const file of ['preview_chrome.h', 'preview_image_layout.h', 'preview_path_geometry.h']) {
    write(path.posix.join('native', 'macos-tab-tearout-preview', 'src', file), '// shared preview input')
  }
  write('native/pane-kit/Package.swift', '// PaneKit manifest')
  write('native/pane-kit/Sources/RadiusPaneKit/PaneGeometry.swift', '// PaneKit geometry')
  write('headers.tar.gz', 'headers')
  write('node_modules/.bin/node-gyp', `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2);
const option = name => args.find(arg => arg.startsWith(name + '='))?.slice(name.length + 1);
fs.appendFileSync(process.env.TEST_GYP_LOG, JSON.stringify(args) + '\\n');
if (args[0] === 'install') {
  const dir = path.join(option('--devdir'), '44.2.0/include/node');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'common.gypi'), '{}');
} else {
  const addon = args[args.indexOf('--directory') + 1];
  const build = path.join(addon, 'build');
  if (args[0] === 'rebuild') fs.rmSync(build, { recursive: true, force: true });
  else if (args[0] !== 'configure' || args[1] !== 'build') throw Error('expected configure build');
  fs.mkdirSync(path.join(build, 'Release'), { recursive: true });
  if (process.env.TEST_FAIL === '1') process.exit(1);
  fs.writeFileSync(path.join(build, 'Release/fixture.node'), 'node');
  fs.writeFileSync(path.join(build, 'Release/libRadiusNativeTabs.dylib'), 'swift');
}
`)
  chmodSync(path.join(root, 'node_modules/.bin/node-gyp'), 0o755)
  return {
    root, addon, write,
    calls: () => existsSync(path.join(root, 'gyp.log'))
      ? readFileSync(path.join(root, 'gyp.log'), 'utf8').trim().split('\n').map(JSON.parse) : [],
    run: (extra = {}, args = []) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(root, 'scripts/rebuild-native-addons.cjs'), ...args], {
        env: { ...process.env, RADIUS_FORCE_REBUILD_NATIVE: '0',
          RADIUS_ELECTRON_HEADERS_VERSION: '44.2.0',
          RADIUS_ELECTRON_HEADERS_TARBALL: path.join(root, 'headers.tar.gz'),
          RADIUS_ELECTRON_HEADERS_CACHE_DIR: path.join(root, 'cache'),
          RADIUS_REFRESH_ELECTRON_HEADERS: '0', npm_config_nodedir: '',
          TEST_GYP_LOG: path.join(root, 'gyp.log'), ...extra },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let output = ''
      child.stdout.on('data', data => { output += data })
      child.stderr.on('data', data => { output += data })
      child.once('error', reject)
      child.once('close', status => resolve({ status, output }))
    }),
  }
}

async function succeeds(f, env) {
  const result = await f.run(env)
  assert.equal(result.status, 0, result.output)
  return result.output
}

test('PaneKit manifest and production changes invalidate the shell cache, but tests and outputs do not', macOnly, async t => {
  const f = fixture(t)
  await succeeds(f)
  const initialCalls = f.calls().length
  for (const file of ['Tests/RadiusPaneKitTests/Test.swift', '.build/build.db', '.git/index', 'Sources/RadiusPaneLab/main.swift']) {
    f.write(`native/pane-kit/${file}`, 'ignored')
  }
  await succeeds(f)
  assert.equal(f.calls().length, initialCalls)
  for (const file of ['Package.swift', 'Sources/RadiusPaneKit/PaneGeometry.swift', 'Sources/RadiusPaneKit/Added.swift']) {
    f.write(`native/pane-kit/${file}`, '// changed production input')
    assert.match(await succeeds(f), /inputs changed/)
    assert.deepEqual(f.calls().at(-1).slice(0, 2), ['configure', 'build'])
  }
  rmSync(path.join(f.root, 'native/pane-kit/Sources/RadiusPaneKit/Added.swift'))
  assert.match(await succeeds(f), /inputs changed/)
  const warm = f.calls().length
  await succeeds(f)
  assert.equal(f.calls().length, warm)
})

test('native warm builds ignore Swift test/build artifacts and retain incremental objects', macOnly, async t => {
  const f = fixture(t)
  await succeeds(f)
  const initialCalls = f.calls().length
  f.write(`${f.addon}/build/object-sentinel`, 'keep incremental objects')
  f.write(`${f.addon}/src/swift/.build/build.db`, 'changed test cache')
  f.write(`${f.addon}/src/swift/Tests/Test.swift`, '// new test')
  await succeeds(f)
  assert.equal(f.calls().length, initialCalls, 'warm launch must not install headers or run node-gyp')

  f.write(`${f.addon}/src/swift/Sources/Added.swift`, '// new production code')
  assert.match(await succeeds(f), /inputs changed/)
  assert.deepEqual(f.calls().at(-1).slice(0, 2), ['configure', 'build'])
  assert.ok(existsSync(path.join(f.root, f.addon, 'build/object-sentinel')))
  rmSync(path.join(f.root, f.addon, 'src/swift/Sources/Added.swift'))
  assert.match(await succeeds(f), /inputs changed/)
  f.write(`${f.addon}/src/swift/Package.resolved`, '{"revision":"changed"}')
  assert.match(await succeeds(f), /Package.resolved/)

  rmSync(path.join(f.root, f.addon, 'build/Release/libRadiusNativeTabs.dylib'))
  assert.match(await succeeds(f), /Swift library missing/)
  const stamp = JSON.parse(readFileSync(path.join(f.root, f.addon, 'build/.radius-stamp.json')))
  assert.ok(Object.keys(stamp.inputs).every(file => !file.includes('/.build/') && !file.includes('/Tests/')))
})

test('a fresh checkout or restored cache with the same sources keeps the build', macOnly, async t => {
  const f = fixture(t)
  await succeeds(f)
  const built = f.calls().length
  // A new checkout gives every source a new mtime but the same content.
  const later = new Date(Date.now() + 60_000)
  const touch = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.name === 'build') continue
      if (entry.isDirectory()) touch(full)
      else utimesSync(full, later, later)
    }
  }
  touch(path.join(f.root, 'native'))
  assert.match(await succeeds(f), /up-to-date/)
  assert.equal(f.calls().length, built, 'same content under new mtimes must not run node-gyp')
  const stamp = JSON.parse(readFileSync(path.join(f.root, f.addon, 'build/.radius-stamp.json')))
  assert.ok(Math.abs(stamp.inputs['src/swift/Sources/App.swift'] - later.getTime()) < 1, 'the stamp records the new mtimes')

  f.write(`${f.addon}/src/swift/Sources/App.swift`, '// different content')
  assert.match(await succeeds(f), /inputs changed/)
  assert.equal(f.calls().at(-1)[0], 'configure')

  rmSync(path.join(f.root, f.addon, 'build/Release/fixture.node'))
  touch(path.join(f.root, 'native'))
  assert.match(await succeeds(f), /native binary missing/)
})

test('the inputs digest CI keys its cache on follows source content, not mtimes or builds', macOnly, async t => {
  const f = fixture(t)
  const digest = async () => {
    const { status, output } = await f.run({}, ['--inputs-digest'])
    assert.equal(status, 0, output)
    return output.trim()
  }
  const first = await digest()
  assert.match(first, /^[0-9a-f]{64}$/)
  assert.equal(f.calls().length, 0, 'printing the digest builds nothing')
  const later = new Date(Date.now() + 60_000)
  utimesSync(path.join(f.root, f.addon, 'src/swift/Sources/App.swift'), later, later)
  f.write(`${f.addon}/build/Release/extra.o`, 'build output')
  assert.equal(await digest(), first)
  f.write('native/pane-kit/Sources/RadiusPaneKit/PaneGeometry.swift', '// changed shared input')
  assert.notEqual(await digest(), first)
})

test('native configuration changes clean the build and failed builds cannot leave a valid stamp', macOnly, async t => {
  const f = fixture(t)
  await succeeds(f)
  f.write(`${f.addon}/build/object-sentinel`, 'old object')
  f.write('headers.tar.gz', 'new headers for same Electron version')
  await succeeds(f)
  assert.equal(f.calls().at(-1)[0], 'rebuild')
  assert.equal(existsSync(path.join(f.root, f.addon, 'build/object-sentinel')), false)
  f.write(`${f.addon}/binding.gyp`, JSON.stringify({ targets: [{ target_name: 'fixture', defines: ['NEW'] }] }))
  await succeeds(f)
  assert.equal(f.calls().at(-1)[0], 'rebuild')
  await succeeds(f, { CXXFLAGS: '-DNEW_CONFIGURATION' })
  assert.equal(f.calls().at(-1)[0], 'rebuild')
  await succeeds(f, { RADIUS_SWIFT_INCREMENTAL: '1' })
  assert.equal(f.calls().at(-1)[0], 'rebuild', 'dev/release Swift compiler modes need separate build identities')
  await succeeds(f)
  f.write(`${f.addon}/src/swift/Sources/App.swift`, '// changed')
  assert.equal((await f.run({ TEST_FAIL: '1' })).status, 1)
  assert.equal(existsSync(path.join(f.root, f.addon, 'build/.radius-stamp.json')), false)
  await succeeds(f)
  await succeeds(f, { RADIUS_FORCE_REBUILD_NATIVE: '1' })
  assert.equal(f.calls().at(-1)[0], 'rebuild')
})

test('overlapping native launches share one build and reclaim an abandoned PID lock', macOnly, async t => {
  const f = fixture(t)
  f.write('native/.radius-build.lock', '99999999\n')
  const results = await Promise.all([f.run(), f.run()])
  for (const result of results) assert.equal(result.status, 0, result.output)
  assert.equal(f.calls().length, 2, 'one header install and one build across both launches')
  assert.equal(existsSync(path.join(f.root, 'native/.radius-build.lock')), false)
})

test('verified native headers work offline and corruption or mirror changes require verification', macOnly, async t => {
  const f = fixture(t)
  const headers = Buffer.from('published headers')
  const hash = createHash('sha256').update(headers).digest('hex')
  let requests = 0
  let offline = false
  const server = createServer((req, res) => {
    requests++
    if (offline) { res.writeHead(404).end(); return }
    res.end(req.url.endsWith('SHASUMS256.txt')
      ? `${hash}  node-v44.2.0-sandbox.2.0.30-headers.tar.gz\n` : headers)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const env = { RADIUS_ELECTRON_HEADERS_TARBALL: '',
    RADIUS_ELECTRON_HEADERS_DIST_URL: `http://127.0.0.1:${server.address().port}` }
  await succeeds(f, env)
  assert.equal(requests, 2)
  offline = true
  await succeeds(f, env)
  assert.equal(requests, 2, 'warm startup must make zero requests')
  // Even an actual source rebuild must reuse the locally verified tarball.
  f.write(`${f.addon}/src/swift/Sources/App.swift`, '// changed offline')
  await succeeds(f, env)
  assert.equal(requests, 2)
  const archive = path.join('cache', 'v44.2.0-sandbox.2.0.30', 'node-v44.2.0-sandbox.2.0.30-headers.tar.gz')
  f.write(archive, 'corrupt')
  assert.equal((await f.run(env)).status, 1)
  offline = false
  await succeeds(f, env)
  assert.equal(readFileSync(path.join(f.root, archive), 'utf8'), headers.toString())
  const before = requests
  await succeeds(f, { ...env, RADIUS_ELECTRON_HEADERS_DIST_URL: `${env.RADIUS_ELECTRON_HEADERS_DIST_URL}/new-mirror` })
  assert.ok(requests > before, 'a different mirror cannot reuse the old verification record')
})
