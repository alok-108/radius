import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'

test('a page with only the async settings bridge reads it once and stays unhydrated when the read is refused', async () => {
  let asyncReadCount = 0
  ;(globalThis as { window?: unknown }).window = {
    browserShell: {
      getSettingsPreferences: async () => {
        asyncReadCount += 1
        throw new Error('MISSING_CAPABILITY')
      },
      onSettingsPreferencesUpdated: () => () => {},
    },
  }

  const { settingsPreferencesStore } = await import(
    '../../src/renderer/features/settings/state/settings-preferences-store.ts'
  )

  const unsubscribe = settingsPreferencesStore.subscribe(() => {})
  await setImmediate()

  assert.equal(asyncReadCount, 1)
  assert.equal(settingsPreferencesStore.getSnapshot().hydrated, false)
  assert.equal(settingsPreferencesStore.getSnapshot().declaredChatDefaults, null)
  unsubscribe()
})
