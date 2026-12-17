import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import process from 'node:process'
import test from 'node:test'

// Compiles the real Settings addon translation unit into
// nux-settings-components.mm and runs its `result` suite: every import
// outcome (completed, partial, failed, cancelled, skipped, malformed) lands on
// the appearance page with no result page or modal, keeps the original outcome
// without synthesizing a success, and emits no acknowledgement or import
// callback, even when a stale legacy result button fires. The harness refuses
// to show or activate its panel.
const settingsRoot = resolve(import.meta.dirname, '../../native/macos-settings')

test('every NUX import outcome routes to appearance without acknowledging or restarting import', {
  skip: process.platform !== 'darwin', timeout: 180_000,
}, () => {
  const headers = process.env.RADIUS_NODE_HEADERS ?? process.env.RADIUS_ELECTRON_HEADERS_DIR
    ?? resolve(dirname(realpathSync(process.execPath)), '../include/node')
  assert(existsSync(join(headers, 'node_api.h')), 'Set RADIUS_NODE_HEADERS to a directory containing node_api.h')
  // The harness loads the Swift preview that build:native:addons produces.
  const preview = join(settingsRoot, 'build/Release/libradius-nux-preview.dylib')
  assert(existsSync(preview), `${preview} is not built; run pnpm build:native:addons`)
  const output = mkdtempSync(join(tmpdir(), 'radius-nux-import-result-'))
  try {
    const binary = join(output, 'test')
    execFileSync('clang++', ['-fobjc-arc', '-std=c++20', '-mmacosx-version-min=13.0', '-I', headers,
      join(settingsRoot, 'tests/nux-settings-components.mm'), '-o', binary,
      '-framework', 'AppKit', '-framework', 'CoreImage', '-framework', 'CoreText', '-framework', 'QuartzCore',
      '-framework', 'Metal', '-framework', 'Security', '-framework', 'SecurityInterface',
      '-framework', 'UniformTypeIdentifiers', '-Wl,-undefined,dynamic_lookup'],
    { timeout: 160_000, stdio: 'pipe' })
    const run = spawnSync(binary, ['result'], {
      timeout: 60_000, encoding: 'utf8', env: { ...process.env, RADIUS_NUX_PREVIEW_LIBRARY: preview },
    })
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`)
    assert.match(run.stdout, /NUX Settings component checks: [1-9]\d* checked, 0 failed/)
  } finally { rmSync(output, { recursive: true, force: true }) }
})
