import assert from 'node:assert/strict'
import test from 'node:test'

import { buildBrowserWindowOptions } from '../../src/main/windows/browser-window-options.ts'
import { RADIUS_CONTENT_WEB_PREFERENCES } from '../../src/renderer/features/tabs/runtime/content-web-preferences'

// Content tabs get their Chromium features from a webPreferences feature
// string. Tabs the renderer creates use the shared constant; tabs that native
// session restore creates use the window's browserTabSessionOptions.
function contentFeatureStrings(): Record<string, string> {
  const restored = buildBrowserWindowOptions(undefined, '/tmp/preload.js', '/tmp/content-preload.js')
    .browserTabSessionOptions?.webPreferences
  assert.equal(typeof restored, 'string', 'restored tabs carry a webPreferences feature string')
  return { 'new tabs': RADIUS_CONTENT_WEB_PREFERENCES, 'restored tabs': restored as string }
}

test('content tabs enable the Chromium PDF viewer plugin', () => {
  for (const [kind, features] of Object.entries(contentFeatureStrings())) {
    assert.ok(
      features.split(',').includes('plugins=yes'),
      `${kind} should enable plugins so PDF navigations render inline instead of downloading`,
    )
  }
})

test('content tabs expose the Chromium Prompt API', () => {
  for (const [kind, features] of Object.entries(contentFeatureStrings())) {
    const blinkFeatures = /(?:^|,)enableBlinkFeatures=((?:\w+(?:,|$))*)/.exec(features)?.[1].split(',') ?? []
    assert.ok(blinkFeatures.includes('AIPromptAPI'), `${kind} should enable the Prompt API Blink runtime feature`)
  }
})
