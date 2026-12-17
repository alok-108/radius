import assert from 'node:assert/strict'
import test from 'node:test'

import '../helpers/electron.ts'
import { SETTINGS_NATIVE_TOOLBAR_ITEMS } from '../../src/shared/settings/registry'

// Runs the real toolbar builder of the native Settings snapshot over the real
// section registry.
const { buildNativeToolbarItems } = await import('../../src/main/features/settings/settings-snapshot-builder.ts')

test('native Settings toolbar lists its panes in order and hides the Account tab', () => {
  const items = buildNativeToolbarItems('Michael')
  assert.deepEqual(items.map(item => item.paneId), [
    'general', 'appearance', 'command-palette', 'sync', 'shortcuts', 'chat', 'spaces', 'profiles', 'autofill', 'privacy',
    'extensions', 'advanced', 'about',
  ])
  assert.equal(items.some(item => item.paneId === 'account' || item.label === 'Michael'), false,
    'account data stays in the snapshot but is never a toolbar tab')
  assert.equal(items.some(item => item.paneId === 'passwords'), false, 'the internal Passwords pane never reaches AppKit')
  for (const item of items) assert.equal(item.id, item.paneId)
})

test('native toolbar labels and icons agree with the shared registry the renderer uses', () => {
  const items = buildNativeToolbarItems('Account')
  assert.deepEqual(
    items.map(({ paneId, label }) => [paneId, label]),
    SETTINGS_NATIVE_TOOLBAR_ITEMS.map(({ paneId, label }) => [paneId, label]),
  )
  assert.equal(items.find(item => item.paneId === 'command-palette')?.icon, 'magnifyingglass')
  assert.equal(items.find(item => item.paneId === 'sync')?.icon, 'arrow.triangle.2.circlepath')
  assert.equal(items.find(item => item.paneId === 'about')?.icon, 'info.circle')
})
