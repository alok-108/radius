import assert from 'node:assert/strict'
import test from 'node:test'
import { arrangeSettingsImports } from '../../src/main/features/settings/import-data/presentation'
import { buildSavedDataPane } from '../../src/main/features/settings/saved-data-settings'
import { isSettingsActionAvailable, removeUnavailableSettingsPanes } from '../../src/shared/settings/availability'
import type { NativeSettingsAction, NativeSettingsPaneSnapshot, SettingsSectionId } from '../../src/shared/settings/types'
import {
  getNativeToolbarItemIdForSection,
  getSectionsForGroup,
  normalizeSettingsSection,
  SETTINGS_NATIVE_TOOLBAR_ITEMS,
  SETTINGS_NAV_SECTION_GROUPS,
  SETTINGS_SECTION_DEFINITIONS,
} from '../../src/shared/settings/registry'

test('unfinished Passwords is not a Settings navigation destination', () => {
  assert.ok(!SETTINGS_NATIVE_TOOLBAR_ITEMS.some(item => item.paneId === 'passwords'))
  assert.ok(!SETTINGS_NAV_SECTION_GROUPS.flat().includes('passwords'))
  assert.deepEqual(getSectionsForGroup('passwords'), [])
  const section = SETTINGS_SECTION_DEFINITIONS.find(section => section.id === 'passwords')!
  assert.equal(section.showInSidebar, false)
  assert.equal(section.showInNativeGroup, false)
})

test('old Passwords aliases cannot reopen the unfinished page', () => {
  for (const section of ['passwords', 'password', 'password-manager']) {
    assert.equal(normalizeSettingsSection(section), 'general', section)
    assert.equal(getNativeToolbarItemIdForSection(section), 'general', section)
  }
})

test('the Passwords gate leaves Autofill and import navigation intact', () => {
  for (const section of ['autofill', 'cards', 'addresses', 'payments']) {
    assert.equal(normalizeSettingsSection(section), 'autofill')
  }
  assert.equal(normalizeSettingsSection('saved-data'), 'saved-data')
  assert.equal(normalizeSettingsSection('imports'), 'imports')
  assert.equal(normalizeSettingsSection('profiles'), 'profiles')
})

test('stale Passwords actions cannot reach a library or engine manager', () => {
  for (const operation of ['open', 'refresh', 'search', 'page'] as const) {
    assert.equal(isSettingsActionAvailable({ type: 'saved-data', kind: 'passwords', operation }), false)
    assert.equal(isSettingsActionAvailable({ type: 'saved-data', kind: 'autofill', operation }), true)
  }
  for (const type of ['select-section', 'open-electron-section'] as const) {
    assert.equal(isSettingsActionAvailable({ type, section: 'passwords' }), false)
    assert.equal(isSettingsActionAvailable({ type, section: 'autofill' }), true)
  }
  for (const url of ['radius://password-manager/passwords', 'radius://password-manager/settings', 'chrome://password-manager/', 'radius://settings/passwords']) {
    assert.equal(isSettingsActionAvailable({ type: 'open-profile-url', profileId: 'test', url }), false, url)
  }
  for (const url of ['radius://settings/autofill', 'radius://settings/payments', 'https://example.com/passwords']) {
    assert.equal(isSettingsActionAvailable({ type: 'open-profile-url', profileId: 'test', url }), true, url)
  }
  assert.equal(isSettingsActionAvailable({ type: 'import-data', operation: 'open', kind: 'passwords' } as NativeSettingsAction), true)
})

test('snapshots discard unavailable panes and safely resolve old navigation', () => {
  const pane = (id: SettingsSectionId, parentPaneId?: SettingsSectionId): NativeSettingsPaneSnapshot => ({
    id, parentPaneId, label: id, title: id, toolbarLabel: id, toolbarIcon: 'key', kind: 'rows', rows: [],
  })
  for (const request of ['passwords', 'saved-data'] as const) {
    const panes = { general: pane('general'), passwords: pane('passwords'), 'saved-data': pane('saved-data', 'passwords') }
    assert.equal(removeUnavailableSettingsPanes(panes, request), 'general')
    assert.deepEqual(Object.keys(panes), ['general'])
  }
  const autofill = { general: pane('general'), autofill: pane('autofill'), 'saved-data': pane('saved-data', 'autofill') }
  assert.equal(removeUnavailableSettingsPanes(autofill, 'saved-data'), 'saved-data')
  assert.deepEqual(Object.keys(autofill), ['general', 'autofill', 'saved-data'])
})

test('Passwords built for the import rows never survives into the snapshot, while Autofill and Imports do', () => {
  const pane = (id: SettingsSectionId): NativeSettingsPaneSnapshot => ({ id, label: id, title: id, toolbarLabel: id, toolbarIcon: 'key', kind: 'rows', rows: [] })
  const panes = Object.fromEntries(
    (['general', 'spaces', 'profiles', 'extensions'] as const).map(id => [id, pane(id)]),
  ) as Record<SettingsSectionId, NativeSettingsPaneSnapshot>
  // The order the snapshot builder composes in: saved-data panes, import rows, then the gate.
  for (const section of ['passwords', 'autofill'] as const) panes[section] = buildSavedDataPane(section, [])
  panes['saved-data'] = { ...pane('saved-data'), parentPaneId: 'passwords' }
  arrangeSettingsImports(panes, { entryRows: () => [], historyRows: () => [], snapshot: () => pane('imports') } as never)
  assert.equal(removeUnavailableSettingsPanes(panes, 'passwords'), 'general')
  assert.equal(panes.passwords, undefined)
  assert.equal(panes['saved-data'], undefined)
  assert.ok(panes.autofill)
  assert.ok(panes.imports)
})
