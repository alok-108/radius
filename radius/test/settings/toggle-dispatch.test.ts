import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'

import type { MacNativeSettingsBridge } from '../../src/main/features/settings/native-settings-bridge.ts'
import type { MacNativeSettingsPresenterCollaborators } from '../../src/main/features/settings/settings-presenter.ts'
import type { NativeSettingsAction, SettingsWindowShowOptions } from '../../src/shared/settings/contracts'
import { settingsRouterHarness, tick } from './fixtures/settings-router-harness.ts'

const { MacNativeSettingsPresenter } = await import('../../src/main/features/settings/settings-presenter.ts')

// Delivers native Settings actions to the real router and presenter. Stores,
// sessions and the harness sign-in check are fakes; the availability gate is
// the real one.
async function harness(t: TestContext, initialOptions: SettingsWindowShowOptions = { section: 'general' }) {
  const preferences: Record<string, unknown> = {}
  const effects: unknown[][] = []
  const h = settingsRouterHarness(t, {
    updateNativeSettingsPreferences: (updates: Record<string, unknown>) => { Object.assign(preferences, updates) },
    getNativeSettingsPreferences: () => preferences,
    broadcastSettingsPreferences: () => {},
    getProfileRegistry: () => ({ getProfile: () => null }),
    setConfiguredContentBlocking: (_profileId: string, _session: unknown, patch: Record<string, unknown>) => { Object.assign(preferences, patch) },
    setGeneralDownloadSettings: (updates: Record<string, unknown>) => { Object.assign(preferences, updates) },
    handleSavedDataAction: (action: NativeSettingsAction) => { effects.push(['saved-data', action]) },
    leaveSavedDataLibrary: () => { effects.push(['leave-saved-data']) },
  })
  await h.open(initialOptions, {
    openUrlInProfile: (profileId, url) => { effects.push(['open-profile-url', profileId, url]) },
  })
  // The harness sign-in check never finishes: nothing below may wait for it.
  h.state.probe = () => new Promise(() => {})
  return {
    ...h, preferences, effects,
    /** The route the next repaint is built for. */
    async route() {
      h.router.refreshSettingsWindow()
      await tick()
      return h.builds.at(-1)!.options
    },
  }
}

test('toggle commits publish with cached auth rather than awaiting harness probes', async t => {
  const actions: Array<[NativeSettingsAction, Record<string, unknown>]> = [
    [{ type: 'update-preference', key: 'keepMacAwake', value: true }, { keepMacAwake: true }],
    [{ type: 'update-content-blocking-preference', key: 'enabled', value: false }, { enabled: false }],
    [{ type: 'set-ask-download-location', value: true }, { promptForDownload: true }],
  ]
  for (const [action, expectedPreferences] of actions) {
    const h = await harness(t)
    await h.act(action)
    await h.fire()
    assert.deepEqual(h.preferences, expectedPreferences, action.type)
    assert.deepEqual(h.builds.map(build => build.mode), ['cached', 'refresh'], action.type)
    assert.equal(h.updates.length, 1, `${action.type}: the window has the new value while the sign-in check is still running`)
  }
})

test('unavailable Settings actions cannot mutate routing, preferences or scheduling', async t => {
  const actions: NativeSettingsAction[] = [
    { type: 'saved-data', kind: 'passwords', operation: 'open' },
    { type: 'select-section', section: 'passwords' },
    { type: 'open-electron-section', section: 'passwords' },
    ...['radius://password-manager/passwords', 'chrome://password-manager/',
      'radius://settings/passwords', 'chrome://settings/passwords/details'].map(url => (
      { type: 'open-profile-url', profileId: 'other-profile', url } as const
    )),
  ]
  for (const action of actions) {
    const initialOptions = { section: 'saved-data', profileId: 'test-profile' }
    const h = await harness(t, initialOptions)
    await h.act(action)
    await h.fire()
    const label = JSON.stringify(action)
    assert.deepEqual(h.preferences, {}, label)
    assert.deepEqual(h.builds, [], label)
    assert.deepEqual(h.effects, [], label)
    assert.deepEqual(await h.route(), initialOptions, label)
  }
})

test('available Autofill actions reach the actual dispatcher branches', async t => {
  for (const type of ['select-section', 'open-electron-section'] as const) {
    const h = await harness(t)
    await h.act({ type, section: 'autofill' })
    await h.fire()
    assert.equal(h.builds.length, type === 'open-electron-section' ? 1 : 0, type)
    assert.equal((await h.route())!.section, 'autofill', type)
  }
  const h = await harness(t)
  const action: NativeSettingsAction = { type: 'saved-data', kind: 'autofill', operation: 'open' }
  await h.act(action)
  assert.deepEqual(h.effects, [['saved-data', action]])
  assert.equal((await h.route())!.section, 'saved-data')
})

test('available profile URLs are not swallowed by the availability gate', async t => {
  for (const url of ['radius://settings/autofill', 'chrome://settings/payments', 'https://example.test/passwords']) {
    const h = await harness(t)
    await h.act({ type: 'open-profile-url', profileId: 'test-profile', url })
    assert.deepEqual(h.effects, [['open-profile-url', 'test-profile', url]])
    assert.equal((await h.route())!.profileId, 'test-profile')
  }
})

test('rapid toggles retain the last value and coalesce one cached acknowledgement', async t => {
  const h = await harness(t)
  for (const value of [true, false, true, false]) await h.act({ type: 'update-preference', key: 'keepMacAwake', value })
  await h.fire()
  assert.equal(h.preferences.keepMacAwake, false)
  assert.deepEqual(h.builds.map(build => build.mode), ['cached', 'refresh'])
  assert.equal(h.updates.length, 1)
})

test('a slow auth reconciliation cannot delay or overwrite newer toggle acknowledgements', async () => {
  const published: unknown[] = []
  const pending: Array<() => void> = []
  let value = false
  const presenter = new MacNativeSettingsPresenter({ bridge: {
    updateWindow: (snapshot: { value: boolean }) => { published.push(snapshot.value); return true },
  } as unknown as MacNativeSettingsBridge }, {
    buildNativeSettingsSnapshot: (_options: unknown, behavior?: { harnessAuthMode?: string }) => {
      const snapshot = { value, panes: {} }
      return behavior?.harnessAuthMode === 'cached' ? Promise.resolve(snapshot)
        : new Promise(resolve => pending.push(() => resolve(snapshot)))
    },
    getBrowserShellUpdateState: () => ({}),
  } as unknown as MacNativeSettingsPresenterCollaborators)
  for (const next of [true, false, true]) {
    value = next
    presenter.refresh({ section: 'general' }, { harnessAuthMode: 'cached' })
    await tick()
    assert.equal(published.at(-1), next, 'local preference arrives while all auth reads are unresolved')
  }
  assert.equal(pending.length, 3)
  for (const finish of pending.reverse()) finish()
  await tick()
  assert.deepEqual(published, [true, false, true, true], 'superseded auth results are discarded')
})
