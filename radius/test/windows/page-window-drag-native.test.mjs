import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import process from 'node:process'
import test from 'node:test'

// Compiles page-window-drag-native.mm against the real gate in
// native/macos-window-drag/src/page_window_drag.h and runs it. The harness
// never shows its window and posts no real input; it hands the gate a
// recorded mouse-down and asserts each refusal case (wrong window, outside
// the rect, no held left button, modifiers, synthesized events...).
test('page window drag starts only for a real held left-press in the window and rect', {
  skip: process.platform !== 'darwin', timeout: 120_000,
}, () => {
  const output = mkdtempSync(join(tmpdir(), 'radius-page-window-drag-'))
  try {
    const binary = join(output, 'test')
    execFileSync('clang++', ['-fobjc-arc', '-std=c++20', '-mmacosx-version-min=13.0', '-UNDEBUG',
      resolve(import.meta.dirname, 'page-window-drag-native.mm'),
      '-o', binary, '-framework', 'AppKit'],
    { timeout: 100_000, stdio: 'pipe' })
    const stdout = execFileSync(binary, [], { timeout: 15_000, encoding: 'utf8' })
    assert.match(stdout, /rejection cases passed/)
  } finally { rmSync(output, { recursive: true, force: true }) }
})
