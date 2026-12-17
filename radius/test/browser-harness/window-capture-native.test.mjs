import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import process from 'node:process'
import test from 'node:test'

// Window capture puts frames into eval evidence. It must capture only this
// process's own windows (which needs no Screen Recording permission), and
// it must refuse a hidden or minimized window rather than return a stale or
// blank frame.
const addonRoot = resolve(import.meta.dirname, '../../native/macos-window-capture')
const macOS = { skip: process.platform !== 'darwin', timeout: 120_000 }

test('window capture refuses a missing, hidden or minimized window', macOS, () => {
  const headers = process.env.RADIUS_NODE_HEADERS ?? process.env.RADIUS_ELECTRON_HEADERS_DIR
    ?? resolve(dirname(realpathSync(process.execPath)), '../include/node')
  assert(existsSync(join(headers, 'node_api.h')), 'Set RADIUS_NODE_HEADERS to a directory containing node_api.h')
  const output = mkdtempSync(join(tmpdir(), 'radius-window-capture-'))
  try {
    const binary = join(output, 'test')
    execFileSync('clang++', ['-fobjc-arc', '-std=c++20', '-mmacosx-version-min=13.0', '-I', headers,
      join(addonRoot, 'tests/capture-refusal.mm'), '-o', binary,
      '-framework', 'AppKit', '-framework', 'CoreGraphics', '-framework', 'ImageIO',
      '-framework', 'UniformTypeIdentifiers', '-weak_framework', 'ScreenCaptureKit',
      '-Wl,-undefined,dynamic_lookup'],
    { timeout: 100_000, stdio: 'pipe' })
    assert.match(execFileSync(binary, [], { timeout: 15_000, encoding: 'utf8' }), /capture refusals passed/)
  } finally { rmSync(output, { recursive: true, force: true }) }
})

test('built window capture addon asks only for current-process content and weak-links ScreenCaptureKit', macOS, () => {
  // Built by build:native:addons before the macOS lane runs. Deliberately
  // fail if it is missing: this checks the real build output.
  const addon = join(addonRoot, 'build/Release/window_capture_bridge.node')
  assert(existsSync(addon), `${addon} is not built; run pnpm build:native:addons`)

  // Load commands: ScreenCaptureKit is absent before macOS 12.3, so a strong
  // link would stop the addon (and the app) loading there.
  const loadCommands = execFileSync('otool', ['-l', addon], { encoding: 'utf8' }).split(/\n(?=Load command)/)
  const screenCaptureKit = loadCommands.filter((command) => /ScreenCaptureKit\.framework/.test(command))
  assert.equal(screenCaptureKit.length, 1, 'ScreenCaptureKit is linked exactly once')
  assert.match(screenCaptureKit[0], /cmd LC_LOAD_WEAK_DYLIB/)

  // Every Objective-C selector the addon sends is in its __objc_methname section.
  const selectors = new Set(execFileSync('otool', ['-v', '-s', '__TEXT', '__objc_methname', addon], { encoding: 'utf8' })
    .split('\n').map(line => line.match(/^[0-9a-f]+\s+(\S+)$/)?.[1]).filter(Boolean))
  assert(selectors.has('getCurrentProcessShareableContentWithCompletionHandler:'),
    'captures through the current-process shareable content')
  for (const other of [
    'getShareableContentWithCompletionHandler:',
    'getShareableContentExcludingDesktopWindows:onScreenWindowsOnly:completionHandler:',
    'getShareableContentExcludingDesktopWindows:onScreenWindowsOnlyBelowWindow:completionHandler:',
    'getShareableContentExcludingDesktopWindows:onScreenWindowsOnlyAboveWindow:completionHandler:',
    'initWithDisplay:excludingWindows:',
    'initWithDisplay:includingWindows:',
    'initWithDisplay:excludingApplications:exceptingWindows:',
    'initWithDisplay:includingApplications:exceptingWindows:',
  ]) assert(!selectors.has(other), `${other} would read other applications' windows`)

  // Whole-display capture reads every app on screen.
  const undefinedSymbols = execFileSync('nm', ['-u', addon], { encoding: 'utf8' }).split('\n')
  for (const symbol of ['_CGDisplayCreateImage', '_CGDisplayCreateImageForRect', '_CGWindowListCreateImageFromArray']) {
    assert(!undefinedSymbols.includes(symbol), `${symbol} captures windows of other applications`)
  }
})
