import assert from 'node:assert/strict'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import test from 'node:test'

const radiusRoot = join(import.meta.dirname, '../..')
const resolverPath = join(radiusRoot, 'scripts/resolve-electron-exec-path.cjs')
const devLauncherPath = join(radiusRoot, 'scripts/run-dev.cjs')
const devElectronCliArgsPath = join(radiusRoot, 'scripts/resolve-dev-electron-cli-args.cjs')
const devElectronViteRunnerPath = join(radiusRoot, 'scripts/run-electron-vite-dev.cjs')
const devUserDataDirPath = join(radiusRoot, 'scripts/resolve-dev-user-data-dir.cjs')

function envWithout(names: string[], extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const name of names) delete env[name]
  return { ...env, ...extra }
}

function cliArgsEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return envWithout(['RADIUS_DEV_USE_MOCK_KEYCHAIN'], { ELECTRON_CLI_ARGS: '["--remote-debugging-port=9444"]', ...extra })
}

test('Radius dev resolves Electron to the Radius fork package', () => {
  const resolved = execFileSync(
    process.execPath,
    [resolverPath],
    { cwd: radiusRoot, env: envWithout(['RADIUS_ELECTRON_EXEC_PATH']), encoding: 'utf8' },
  )

  assert.match(
    resolved,
    /@sandbox-technologies[+/]electron/,
    'Radius-local electron alias should resolve to @sandbox-technologies/electron',
  )
})

test('pnpm dev hands the electron-vite runner the resolved Electron, the dev OSCrypt identity and an isolated profile', (t) => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'radius-dev-launcher-'))
  t.after(() => rmSync(fixtureRoot, { force: true, recursive: true }))
  const scriptsDir = join(fixtureRoot, 'scripts')
  mkdirSync(scriptsDir)
  copyFileSync(devLauncherPath, join(scriptsDir, 'run-dev.cjs'))
  writeFileSync(join(scriptsDir, 'resolve-electron-exec-path.cjs'), "process.stdout.write('/fixture/Electron')\n")
  writeFileSync(join(scriptsDir, 'resolve-dev-user-data-dir.cjs'), "process.stdout.write('/fixture/user-data')\n")
  // Stands in for the real runner: reports the environment it was launched with.
  writeFileSync(join(scriptsDir, 'run-electron-vite-dev.cjs'), `
const names = ['ELECTRON_EXEC_PATH', 'ELECTRON_OS_CRYPT_APP_NAME', 'BROWSER_SHELL_USER_DATA_DIR',
  'USE_LOCAL_LINK_ELECTRON', 'ELECTRON_OVERRIDE_DIST_PATH', 'RADIUS_SECURE_JSON_STORE_ALLOW_PLAINTEXT_FALLBACK']
process.stdout.write(JSON.stringify(Object.fromEntries(names.map(name => [name, process.env[name] ?? null]))))
`)

  const launched = JSON.parse(execFileSync(process.execPath, ['./scripts/run-dev.cjs'], {
    cwd: fixtureRoot,
    env: envWithout(
      ['ELECTRON_OS_CRYPT_APP_NAME', 'BROWSER_SHELL_USER_DATA_DIR', 'RADIUS_SECURE_JSON_STORE_ALLOW_PLAINTEXT_FALLBACK'],
      { ELECTRON_EXEC_PATH: '/stale/Electron', USE_LOCAL_LINK_ELECTRON: '1', ELECTRON_OVERRIDE_DIST_PATH: '/stale/dist' },
    ),
    encoding: 'utf8',
  })) as Record<string, string | null>

  assert.equal(
    launched.ELECTRON_EXEC_PATH,
    '/fixture/Electron',
    'electron-vite should get the Radius-local Electron, not a root workspace electron peer',
  )
  assert.equal(launched.USE_LOCAL_LINK_ELECTRON, null)
  assert.equal(launched.ELECTRON_OVERRIDE_DIST_PATH, null)
  assert.equal(
    launched.RADIUS_SECURE_JSON_STORE_ALLOW_PLAINTEXT_FALLBACK,
    null,
    'direct Radius dev launches should not expose a plaintext secure-store write fallback',
  )
  if (process.platform === 'darwin') {
    assert.equal(
      launched.ELECTRON_OS_CRYPT_APP_NAME,
      'Radius Dev',
      'direct Radius dev launches should use the dev-only macOS OSCrypt identity',
    )
    assert.equal(
      launched.BROWSER_SHELL_USER_DATA_DIR,
      '/fixture/user-data',
      'direct Radius dev launches should use an isolated dev user data directory',
    )
  }
})

test('dev Electron CLI args keep existing args and add the mock keychain only on macOS', () => {
  const mergedCliArgs = JSON.parse(execFileSync(
    process.execPath,
    [devElectronCliArgsPath],
    { cwd: radiusRoot, env: cliArgsEnv(), encoding: 'utf8' },
  )) as string[]
  assert.deepEqual(
    mergedCliArgs,
    process.platform === 'darwin'
      ? ['--remote-debugging-port=9444', '--use-mock-keychain']
      : ['--remote-debugging-port=9444'],
    'dev Electron CLI args should preserve existing args and add mock keychain only on macOS',
  )

  const disabledMockCliArgs = JSON.parse(execFileSync(
    process.execPath,
    [devElectronCliArgsPath],
    { cwd: radiusRoot, env: cliArgsEnv({ RADIUS_DEV_USE_MOCK_KEYCHAIN: '0' }), encoding: 'utf8' },
  )) as string[]
  assert.deepEqual(
    disabledMockCliArgs,
    ['--remote-debugging-port=9444'],
    'RADIUS_DEV_USE_MOCK_KEYCHAIN=0 should be the explicit escape hatch for real Keychain testing',
  )
})

test('the dev runner forwards merged Electron args after electron-vite dev --', () => {
  const runnerDryRun = JSON.parse(execFileSync(
    process.execPath,
    [devElectronViteRunnerPath],
    { cwd: radiusRoot, env: cliArgsEnv({ RADIUS_ELECTRON_VITE_DEV_DRY_RUN: '1' }), encoding: 'utf8' },
  )) as { args: string[] }
  assert.deepEqual(
    runnerDryRun.args,
    process.platform === 'darwin'
      ? ['dev', '--', '--remote-debugging-port=9444', '--use-mock-keychain']
      : ['dev', '--', '--remote-debugging-port=9444'],
    'electron-vite replaces Electron args with [] unless they follow --',
  )
})

test('dev user data is slot-scoped and never shares Electron.app default storage', () => {
  const devUserDataDir = execFileSync(
    process.execPath,
    [devUserDataDirPath],
    { cwd: radiusRoot, env: envWithout(['BROWSER_SHELL_USER_DATA_DIR'], { SLOT: '7' }), encoding: 'utf8' },
  ).trim()
  assert.doesNotMatch(
    devUserDataDir,
    /Application Support[/\\]Electron/,
    'dev user data should not share Electron.app default storage',
  )
  assert.match(devUserDataDir, /slot7/, 'dev user data should be slot-scoped')
  if (process.platform === 'darwin') {
    assert.match(devUserDataDir, /Application Support[/\\]Radius Dev/, 'macOS dev user data should live under Radius Dev')
  }
})

test('packaged builds keep stable helper identifiers and the production OSCrypt identity', async () => {
  const builderConfig = await readFile(join(radiusRoot, 'electron-builder.yml'), 'utf8')

  assert.match(
    builderConfig,
    /helperBundleId: com\.inspector\.radiusbrowser\.helper/,
    'packaged helpers should use stable Radius bundle identifiers for macOS trust decisions',
  )
  assert.match(
    builderConfig,
    /ELECTRON_OS_CRYPT_APP_NAME: "Radius"/,
    'packaged launches should preserve the legacy Chromium OSCrypt keychain identity',
  )
})

test('Radius dev can opt into a local Electron fork executable', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'radius-electron-exec-path-'))
  try {
    const fakeElectron = join(tempDir, 'Electron')
    writeFileSync(fakeElectron, '#!/bin/sh\n')
    chmodSync(fakeElectron, 0o755)

    const resolved = execFileSync(
      process.execPath,
      [resolverPath],
      {
        cwd: radiusRoot,
        encoding: 'utf8',
        env: {
          ...process.env,
          RADIUS_ELECTRON_EXEC_PATH: fakeElectron,
        },
      },
    )

    assert.equal(resolved, fakeElectron)
  } finally {
    rmSync(tempDir, { force: true, recursive: true })
  }
})
