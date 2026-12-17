import assert from 'node:assert/strict'
import test from 'node:test'

import { buildBrowserWindowOptions } from '../../src/main/windows/browser-window-options.ts'

test('normal windows configure the persistent restore partition without an initial snapshot', () => {
  const options = buildBrowserWindowOptions(
    undefined,
    '/tmp/radius-host-preload.js',
    '/tmp/radius-content-preload.js',
    true,
    'top-of-window',
    [],
    null,
    'persist:radius-content',
  ) as Record<string, unknown>

  assert.equal(options['profilePersistentTabs'], false)
  assert.deepEqual(options['browserTabSessionOptions'], {
    allowPopups: true,
    allowChromeHistory: true,
    allowChromeSettings: true,
    allowChromeWebUI: true,
    preloadPath: '/tmp/radius-content-preload.js',
    webPreferences: 'enableBlinkFeatures=WebBluetooth,AIPromptAPI,plugins=yes',
    maxTabs: 1,
    partition: 'persist:radius-content',
  })
  assert.equal(options['browserTabSessionWindow'], undefined)

  const popupOptions = buildBrowserWindowOptions(
    undefined,
    '/tmp/radius-host-preload.js',
    '/tmp/radius-content-preload.js',
    true,
    'top-of-window',
    [],
    null,
    'persist:radius-content',
    'page-popup',
  ) as Record<string, unknown>

  assert.equal(popupOptions['profilePersistentTabs'], undefined)
  assert.deepEqual(popupOptions['browserTabSessionOptions'], {
    allowPopups: true,
    allowChromeHistory: true,
    allowChromeSettings: true,
    allowChromeWebUI: true,
    preloadPath: '/tmp/radius-content-preload.js',
    webPreferences: 'enableBlinkFeatures=WebBluetooth,AIPromptAPI,plugins=yes',
    maxTabs: 1,
    partition: 'persist:radius-content',
  })
})

test('a Space still restores its own saved project group without profile templates', () => {
  const metadata = { radius: { tabExtras: { projectPath: '/projects/own-space' } } }
  const options = buildBrowserWindowOptions(undefined, '/tmp/host.js', '/tmp/content.js', false,
    'sidebar', [], { version: 3, activeTabId: 'own-tab',
      tabs: [{ id: 'own-tab', url: 'https://example.com/own', groupId: 'own-project', metadata }],
      groups: [{ id: 'own-project', name: 'Own project', collapsed: false, createdAt: 1, tabIds: ['own-tab'] }],
    }, 'persist:shared-profile')
  assert(options.browserTabSessionWindow)
  assert(options.browserTabSessionOptions)
  assert.equal(options.profilePersistentTabs, false)
  assert.equal(options.browserTabSessionWindow.tabs.length, 1)
  assert.deepEqual(options.browserTabSessionWindow.tabs[0].metadata, metadata)
  assert.equal(options.browserTabSessionWindow.groups.length, 1)
  assert.equal(options.browserTabSessionOptions.partition, 'persist:shared-profile')
})
