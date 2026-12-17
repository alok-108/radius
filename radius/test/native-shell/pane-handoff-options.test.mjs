import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import { paneHarnessEnvironment, validatePaneHarnessOptions } from './pane-handoff-options.mjs'

const valid = {
  PATH: '/usr/bin:/bin', RADIUS_PANE_RUN_DIR: '/owned/fresh',
  RADIUS_ELECTRON_EXEC_PATH: '/owned/Electron', RADIUS_ELECTRON_NODE_HEADERS: '/owned/headers',
  RADIUS_AGENT_RUNTIME_ROOT: '/owned/cache', CODEX_VIRTUAL_DISPLAY_ID: '42',
  RADIUS_PANE_CAPTURE: '0', RADIUS_PANE_HIDDEN: '1',
}
const pathExists = path => path !== valid.RADIUS_PANE_RUN_DIR

test('allowlist rejects secrets, dynamic loader/injection options, profiles and dev URLs', () => {
  const rejected = ['NODE_OPTIONS', 'NODE_PATH', 'DYLD_INSERT_LIBRARIES', 'ELECTRON_RUN_AS_NODE',
    'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'AWS_SECRET_ACCESS_KEY', 'GH_TOKEN', 'NPM_TOKEN',
    'NPM_CONFIG_USERCONFIG', 'HOME', 'CODEX_HOME', 'BROWSER_SHELL_USER_DATA_DIR', 'RADIUS_HOME',
    'ELECTRON_RENDERER_URL', 'VITE_DEV_SERVER_URL', 'RADIUS_ELECTRON_TOKEN', 'RADIUS_PANE_API_KEY',
    'CODEX_VIRTUAL_DISPLAY_SECRET', 'RADIUS_PACKAGED_SMOKE_AUTH_STORE']
  const source = { ...valid, ...Object.fromEntries(rejected.map(key => [key, 'fixture-value'])) }
  assert.deepEqual(paneHarnessEnvironment(source), valid)
  for (const key of rejected) assert.equal(source[key], 'fixture-value', 'Filter does not modify parent env')
})

test('allowlist never reads an unapproved secret property', () => {
  const source = { ...valid }
  Object.defineProperty(source, 'OPENAI_API_KEY', { get() { throw new Error('must not read') } })
  assert.deepEqual(paneHarnessEnvironment(source), valid)
})

test('passes only explicit locale/runtime/display controls', () => {
  const allowed = { ...valid, TMPDIR: '/tmp', LANG: 'en_US.UTF-8', LC_ALL: 'C', TZ: 'UTC',
    CODEX_VIRTUAL_DISPLAY_POINT_BOUNDS_Y: '360', RADIUS_PANE_STRESS_COUNT: '8' }
  assert.deepEqual(paneHarnessEnvironment(allowed), allowed)
})

test('valid hidden options retain exact absolute paths and defaults', () => {
  const result = validatePaneHarnessOptions(valid, pathExists)
  assert.equal(result.output, '/owned/fresh')
  assert.equal(result.paneCount, 2)
  assert.equal(result.stallMs, 4000)
  assert.equal(result.captureEnabled, false)
})

for (const value of [undefined, '', '   ', 'relative/run']) {
  test(`rejects invalid run directory ${String(value)} before filesystem inspection`, () => {
    assert.throws(() => validatePaneHarnessOptions({ ...valid, RADIUS_PANE_RUN_DIR: value },
      () => { throw new Error('filesystem must not be reached') }), /explicit absolute path/)
  })
}

test('rejects existing output without creating or overwriting anything', () => {
  assert.throws(() => validatePaneHarnessOptions(valid, () => true), /fresh output/)
})

test('validates remaining required and optional paths before launch', () => {
  for (const key of ['RADIUS_ELECTRON_EXEC_PATH', 'RADIUS_ELECTRON_NODE_HEADERS', 'RADIUS_AGENT_RUNTIME_ROOT', 'RADIUS_PANE_RESTORE_FROM']) {
    assert.throws(() => validatePaneHarnessOptions({ ...valid, [key]: 'relative' }, pathExists), /absolute path/)
  }
  assert.throws(() => validatePaneHarnessOptions({ ...valid, RADIUS_PANE_CAPTURE: '1', RADIUS_PANE_HIDDEN: '0' }, pathExists), /RADIUS_PANE_CAPTURE_BINARY/)
  assert.throws(() => validatePaneHarnessOptions(valid, () => false), /unavailable/)
})

test('invalid counts, stalls, display IDs and boolean controls fail', () => {
  for (const [key, value] of [['RADIUS_PANE_STRESS_COUNT', '3'], ['RADIUS_PANE_STALL_MS', 'Infinity'],
    ['RADIUS_PANE_STALL_MS', '3999'], ['CODEX_VIRTUAL_DISPLAY_ID', '0'], ['RADIUS_PANE_HIDDEN', 'yes']]) {
    assert.throws(() => validatePaneHarnessOptions({ ...valid, [key]: value }, pathExists))
  }
})

test('cannot accept a hidden video claim', () => {
  assert.throws(() => validatePaneHarnessOptions({ ...valid, RADIUS_PANE_CAPTURE: '1',
    RADIUS_PANE_CAPTURE_BINARY: '/owned/capture' }, pathExists), /Hidden runs cannot claim/)
})

test('real entry point rejects missing/relative run directory without mkdir', () => {
  const root = mkdtempSync(join(tmpdir(), 'pane-options-test-'))
  const script = fileURLToPath(new URL('./pane-handoff-runtime.mjs', import.meta.url))
  try {
    for (const value of [undefined, 'relative-run']) {
      const env = { PATH: '/usr/bin:/bin' }
      if (value !== undefined) env.RADIUS_PANE_RUN_DIR = value
      const child = spawnSync(process.execPath, [script], { cwd: root, env, encoding: 'utf8', timeout: 5000 })
      assert.notEqual(child.status, 0)
      assert.match(child.stderr, /RADIUS_PANE_RUN_DIR must be an explicit absolute path/)
      assert.equal(existsSync(join(root, 'relative-run')), false)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
