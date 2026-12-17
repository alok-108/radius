import assert from 'node:assert/strict'
import console from 'node:console'
import { createRequire, isBuiltin } from 'node:module'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { setTimeout, clearTimeout } from 'node:timers'
import test from 'node:test'

for (const mode of ['renderer', 'main']) test(`production AppKit boot is usable with ${mode === 'main' ? 'the entire host document' : 'React imports'} blocked`, {
  skip: !process.env.RADIUS_ELECTRON_EXEC_PATH || !process.env.CODEX_VIRTUAL_DISPLAY_ID,
  timeout: 90_000,
}, async () => {
  const root = resolve(import.meta.dirname, '../..')
  const dir = await mkdtemp(join(tmpdir(), 'radius-headless-appkit-'))
  const require = createRequire(import.meta.url)
  const esbuild = createRequire(require.resolve('vite/package.json'))('esbuild')
  const mainEntry = join(root, 'src/renderer/main.tsx')
  const renderer = await esbuild.build({
    entryPoints: [mainEntry], bundle: true, platform: 'browser', format: 'esm', splitting: true,
    outdir: join(dir, 'renderer'), metafile: true, tsconfig: join(root, 'tsconfig.web.json'),
    define: { 'import.meta.env': '{}' },
    plugins: [{ name: 'hold-optional-imports', setup(build) {
      build.onResolve({ filter: /.*/ }, args => {
        if (args.kind !== 'dynamic-import') return
        if (args.importer === mainEntry && args.path.startsWith('@renderer/browser-runtime/')) return
        return { path: '/blocked/' + encodeURIComponent(args.path) + '.js', external: true }
      })
    } }],
  })
  const inputs = Object.keys(renderer.metafile.inputs)
  assert.equal(inputs.some(path => /node_modules|react-dom|chat\/host/.test(path)), false, inputs.join('\n'))
  await writeFile(join(dir, 'renderer-metafile.json'), JSON.stringify(renderer.metafile, null, 2))
  await esbuild.build({ entryPoints: [join(root, 'src/main/features/native-shell/native-browser-shell.ts')],
    bundle: true, packages: 'external', platform: 'node', format: 'cjs',
    outfile: join(dir, 'native-shell.cjs'), tsconfig: join(root, 'tsconfig.web.json'),
    plugins: [{ name: 'resolve-installed-packages', setup(build) {
      build.onResolve({ filter: /^[^./]/ }, args => {
        if (args.path === 'electron' || isBuiltin(args.path) || /^@(main|shared|renderer)\//.test(args.path)) return
        const path = require.resolve(args.path)
        // Workspace packages can export TypeScript directly. Bundle those
        // sources so the Electron fixture never depends on Node TS stripping.
        return { path, external: !/\.[cm]?tsx?$/.test(path) }
      })
    } }],
  })
  await esbuild.build({ entryPoints: [join(root, 'src/main/windows/browser-window-options.ts')],
    bundle: true, platform: 'node', format: 'cjs', external: ['electron'],
    outfile: join(dir, 'window-options.cjs'), tsconfig: join(root, 'tsconfig.web.json') })
  await esbuild.build({ entryPoints: [join(root, 'src/main/browser-runtime/radius-window-runtime.ts')],
    bundle: true, platform: 'node', format: 'cjs', external: ['electron'],
    outfile: join(dir, 'window-runtime.cjs'), tsconfig: join(root, 'tsconfig.node.json'),
    plugins: [{ name: 'reuse-production-native-shell', setup(build) {
      build.onResolve({ filter: /\/native-browser-shell$/ }, () => ({ path: join(dir, 'native-shell.cjs'), external: true }))
    } }],
  })
  await esbuild.build({ entryPoints: [join(root, 'src/main/browser-runtime/window-session-ipc.ts')],
    bundle: true, platform: 'node', format: 'cjs', external: ['electron'],
    outfile: join(dir, 'window-session-ipc.cjs'), tsconfig: join(root, 'tsconfig.node.json') })
  await esbuild.build({ entryPoints: [join(root, 'src/main/browser-runtime/window-tab-metadata.ts')],
    bundle: true, platform: 'node', format: 'cjs', external: ['electron'],
    outfile: join(dir, 'window-tab-metadata.cjs'), tsconfig: join(root, 'tsconfig.node.json') })
  await esbuild.build({ entryPoints: [join(root, 'src/shared/browser-runtime/window-session-client.ts')],
    bundle: true, platform: 'browser', format: 'iife', globalName: 'WindowRuntimeClient',
    outfile: join(dir, 'renderer/window-client.js'), tsconfig: join(root, 'tsconfig.web.json') })
  await esbuild.build({ entryPoints: [join(root, 'src/renderer/features/tabs/runtime/renderer-tab-metadata-sync-service.ts')],
    bundle: true, platform: 'browser', format: 'iife', globalName: 'NativeTabAnnotations',
    outfile: join(dir, 'renderer/tab-annotations.js'), tsconfig: join(root, 'tsconfig.web.json') })
  assert(process.env.RADIUS_NODE_HEADERS, 'RADIUS_NODE_HEADERS is required')
  execFileSync('/usr/bin/clang++', ['-std=c++17', '-shared', '-fPIC', '-undefined', 'dynamic_lookup', '-fobjc-arc',
    '-framework', 'AppKit', '-I', process.env.RADIUS_NODE_HEADERS,
    join(import.meta.dirname, 'fixtures/headless-appkit-probe.mm'), '-o', join(dir, 'input.node')])
  execFileSync('/usr/bin/swiftc', ['-parse-as-library', '-O',
    join(import.meta.dirname, 'fixtures/split-frame-capture.swift'), '-o', join(dir, 'capture')])
  const env = { ...process.env, RADIUS_HEADLESS_APPKIT_DIR: dir, RADIUS_HEADLESS_APPKIT_ROOT: root, RADIUS_HEADLESS_APPKIT_MODE: mode,
    RADIUS_NATIVE_SIDEBAR_PREFERENCE_SUITE: 'radius.headless.sidebar.' + dir.split('/').at(-1),
    NODE_PATH: join(root, 'node_modules'),
    RADIUS_SPACES_STABLE_HOST: '0',
    ELECTRON_EARLY_REGISTER_SCHEMES: JSON.stringify([{ scheme: 'radius', privileges: { standard: true, secure: true } }]) }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(env.RADIUS_ELECTRON_EXEC_PATH,
    [join(import.meta.dirname, 'fixtures/headless-appkit-electron.mjs'), '--use-mock-keychain', '--disable-background-networking'],
    { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  let completed = false
  child.stdout.on('data', chunk => {
    output += chunk
    if (!completed && output.includes('HEADLESS_APPKIT_VALIDATION_COMPLETE')) {
      completed = true
    }
  })
  child.stderr.on('data', chunk => { output += chunk })
  const deadline = setTimeout(() => child.kill('SIGKILL'), 60_000)
  let termination
  try { termination = await new Promise((done, fail) => { child.once('exit', (code, signal) => done({ code, signal })); child.once('error', fail) }) }
  finally {
    clearTimeout(deadline)
    try { execFileSync('/usr/bin/defaults', ['delete', env.RADIUS_NATIVE_SIDEBAR_PREFERENCE_SUITE], { stdio: 'ignore' }) }
    catch { /* No suite is created if native boot never starts. */ }
  }
  await writeFile(join(dir, 'runtime.log'), output)
  console.log('Headless AppKit evidence: ' + dir)
  assert.doesNotMatch(output, /HEADLESS_APPKIT_UNHANDLED/, output.slice(-6000))
  assert(completed && termination.code === 0 && termination.signal === null, output.slice(-6000))
  const report = require(join(dir, 'result.json'))
  assert.equal(report.passed, true, JSON.stringify(report))
})
