import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import process from 'node:process'
import test from 'node:test'

const overlayRoot = resolve(import.meta.dirname, '../../native/macos-omnibar-overlay')
const macOS = { skip: process.platform !== 'darwin', timeout: 120_000 }

// omnibar-focus-test.mm compiles the real overlay and runs show and
// windowDidResignKey with the panel's ordering methods replaced, so no window
// appears. If the text field stops being the first responder after show, or
// is not reclaimed when focus drifts back to the browser window, typed keys
// go to the page instead of the omnibar.
test('omnibar keeps keyboard focus in its text field after show and after the panel resigns key', macOS, () => {
  const headers = process.env.RADIUS_NODE_HEADERS ?? process.env.RADIUS_ELECTRON_HEADERS_DIR
    ?? resolve(dirname(realpathSync(process.execPath)), '../include/node')
  assert(existsSync(join(headers, 'node_api.h')), 'Set RADIUS_NODE_HEADERS to a directory containing node_api.h')
  const output = mkdtempSync(join(tmpdir(), 'radius-omnibar-focus-'))
  try {
    const binary = join(output, 'test')
    execFileSync('clang++', ['-fobjc-arc', '-std=c++20', '-mmacosx-version-min=13.0', '-I', headers,
      join(overlayRoot, 'test/omnibar-focus-test.mm'), '-o', binary,
      '-framework', 'AppKit', '-framework', 'QuartzCore', '-Wl,-undefined,dynamic_lookup'],
    { timeout: 100_000, stdio: 'pipe' })
    assert.match(execFileSync(binary, [], { timeout: 15_000, encoding: 'utf8' }), /omnibar focus checks passed/)
  } finally { rmSync(output, { recursive: true, force: true }) }
})

test('omnibar inline autocompletion stays sticky while the user types through it', macOS, () => {
  const stdout = execFileSync('bash', [join(overlayRoot, 'test/run.sh')], { timeout: 100_000, encoding: 'utf8' })
  assert.match(stdout, /omnibar-inline-stickiness: ALL PASSED/)
})
