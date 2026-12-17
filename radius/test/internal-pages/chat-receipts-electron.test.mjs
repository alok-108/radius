import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, readFile, writeFile, copyFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import process from 'node:process'
import console from 'node:console'
import { setTimeout, clearTimeout } from 'node:timers'
import { build } from 'vite'

const require = createRequire(import.meta.url)
const { createResourceBundleManifest } = require('../../scripts/build-radius-webui-resources.cjs')
const appRoot = resolve(import.meta.dirname, '../..')

test('generated manifests deliver chat receipts and scoped messages once through native Electron', {
  timeout: 120_000,
}, async () => {
  const directory = process.env.RADIUS_CHAT_RECEIPTS_RUN_DIR || await mkdtemp(join(tmpdir(), 'radius-chat-receipts-'))
  await mkdir(directory, { recursive: true })
  for (const kind of ['page', 'host']) {
    await build({ configFile: false, root: appRoot, logLevel: 'warn',
      resolve: { alias: { '@shared': join(appRoot, 'src/shared'), '@renderer': join(appRoot, 'src/renderer') } },
      build: { outDir: directory, emptyOutDir: false, minify: false,
        lib: { entry: join(import.meta.dirname, `fixtures/chat-receipts-${kind}.ts`),
          formats: ['iife'], name: `receipts${kind}`, fileName: () => `${kind}.js` } },
    })
  }
  const manifest = createResourceBundleManifest()
  if (process.env.RADIUS_CHAT_RECEIPTS_MANIFEST) {
    assert.deepEqual(JSON.parse(await readFile(process.env.RADIUS_CHAT_RECEIPTS_MANIFEST, 'utf8')), manifest,
      'the packaged manifest must match this checkout before testing native delivery')
  }
  const originalChat = manifest.bundles.find(bundle => bundle.name === 'chat')
  const withheldChannels = new Set(['newtab:start-chat-result', 'chat:command-result', 'chat:visibility-state'])
  manifest.bundles.push({ ...originalChat, name: 'chat-negative', patterns: ['/chat-negative'],
    directory: 'pages/chat-negative', bridge: { ...originalChat.bridge,
      allowedEmbedderChannels: originalChat.bridge.allowedEmbedderChannels.filter(channel =>
        !withheldChannels.has(channel)) } })
  for (const bundle of manifest.bundles) {
    const surfaceDirectory = join(directory, bundle.directory)
    await mkdir(surfaceDirectory, { recursive: true })
    await writeFile(join(surfaceDirectory, 'index.html'), '<!doctype html><html><head><script defer src="./page.js"></script></head><body>Receipt fixture</body></html>')
    await copyFile(join(directory, 'page.js'), join(surfaceDirectory, 'page.js'))
  }
  await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
  const executable = process.env.RADIUS_ELECTRON_EXEC_PATH || execFileSync(process.execPath,
    [join(appRoot, 'scripts/resolve-electron-exec-path.cjs')], { cwd: appRoot, encoding: 'utf8' }).trim()
  const env = { ...process.env, RADIUS_CHAT_RECEIPTS_RUN_DIR: directory }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_EARLY_REGISTER_SCHEMES
  const child = spawn(executable, [join(import.meta.dirname, 'fixtures/chat-receipts-electron.cjs'), '--use-mock-keychain'],
    { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const timer = setTimeout(() => child.kill('SIGTERM'), 90_000)
  let code
  try { code = await new Promise((done, fail) => { child.once('exit', done); child.once('error', fail) }) }
  finally { clearTimeout(timer) }
  await writeFile(join(directory, 'electron.log'), output)
  assert.equal(code, 0, `Evidence: ${directory}\n${output.slice(-5000)}`)
  const report = JSON.parse(await readFile(join(directory, 'result.json'), 'utf8'))
  assert.equal(report.passed, true)
  assert.equal(report.results.length, 9)
  assert.equal(report.results.filter(result => result.snapshotRouting).length, 8)
  assert.equal(report.results.find(result => result.surface === 'chat').snapshotNavigation.resumed, true)
  console.log(`Native receipt evidence: ${directory}`)
})
