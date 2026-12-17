import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'

import type { SettingsWindowShowOptions } from '../../src/shared/settings/contracts'
import { settingsRouterHarness, tick } from './fixtures/settings-router-harness.ts'

// Opens Settings on a route in the real settings router, then refreshes it the
// way a background config change does. Each refresh reports the route the
// next repaint is built for.
async function harness(
  t: TestContext,
  initial: SettingsWindowShowOptions = { section: 'privacy', profileId: 'personal', sourceWindowId: 41 },
) {
  const h = settingsRouterHarness(t)
  await h.open(initial)
  return async (...options: [SettingsWindowShowOptions?]) => {
    h.router.refreshSettingsWindow(...options)
    await tick()
    return h.builds.at(-1)!.options!
  }
}

test('config refresh with no focused browser preserves the displayed profile', async t => {
  const refresh = await harness(t)
  assert.deepEqual(await refresh({ profileId: undefined }), { section: 'privacy', profileId: 'personal', sourceWindowId: 41 })
})

test('repeated config acknowledgements cannot redirect profile-scoped writes', async t => {
  const refresh = await harness(t)
  for (let acknowledgement = 0; acknowledgement < 4; acknowledgement++) {
    assert.equal((await refresh({ profileId: undefined })).profileId, 'personal')
  }
})

test('explicit profile changes and section navigation still work', async t => {
  const refresh = await harness(t)
  assert.equal((await refresh({ profileId: 'work', section: 'profiles' })).profileId, 'work')
  const navigated = await refresh({ section: 'privacy', profileId: undefined })
  assert.equal(navigated.profileId, 'work')
  assert.equal(navigated.section, 'privacy')
})

test('omitted refresh options retain the current route', async t => {
  const refresh = await harness(t)
  assert.equal((await refresh()).profileId, 'personal')
  assert.equal((await refresh({})).profileId, 'personal')
})

test('unscoped initial refresh remains unscoped until explicitly selected', async t => {
  const refresh = await harness(t, { section: 'general' })
  assert.equal((await refresh({ profileId: undefined })).profileId, undefined)
  assert.equal((await refresh({ profileId: 'work' })).profileId, 'work')
})
