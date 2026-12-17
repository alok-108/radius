import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import process from 'node:process'
import test from 'node:test'

// Compiles the real Settings controller into settings-design-system.mm and
// runs only its switch suite (--switches-only). That suite renders NSSwitch
// rows without showing a window, toggles them, and checks that each emitted
// action carries the live sender.state: value, update channel and sync
// enabled. A handler that sent the snapshot's precomputed value would put the
// user on the wrong update channel after a rapid double toggle.
test('Settings switches emit value, channel and enabled from the live switch state', {
  skip: process.platform !== 'darwin', timeout: 180_000,
}, () => {
  const headers = process.env.RADIUS_NODE_HEADERS ?? process.env.RADIUS_ELECTRON_HEADERS_DIR
    ?? resolve(dirname(realpathSync(process.execPath)), '../include/node')
  assert(existsSync(join(headers, 'node_api.h')), 'Set RADIUS_NODE_HEADERS to a directory containing node_api.h')
  const output = mkdtempSync(join(tmpdir(), 'radius-settings-switches-'))
  try {
    const binary = join(output, 'test')
    execFileSync('clang++', ['-fobjc-arc', '-std=c++20', '-mmacosx-version-min=13.0', '-I', headers,
      resolve(import.meta.dirname, '../../native/macos-settings/tests/settings-design-system.mm'), '-o', binary,
      '-framework', 'AppKit', '-framework', 'CoreImage', '-framework', 'CoreText', '-framework', 'QuartzCore',
      '-framework', 'Metal', '-framework', 'Security', '-framework', 'SecurityInterface',
      '-framework', 'UniformTypeIdentifiers', '-Wl,-undefined,dynamic_lookup'],
    { timeout: 160_000, stdio: 'pipe' })
    const run = spawnSync(binary, ['--switches-only'], { timeout: 15_000, encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
    assert.match(run.stderr, /PASS: Settings switch dispatch and acknowledgements/)
  } finally { rmSync(output, { recursive: true, force: true }) }
})
