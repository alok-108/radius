import { captureMainException } from '@main/lib/observability/sentry-platform'
import { createSettingsRuntime } from './settings-runtime-core'

export const {
  configureProfileSettingsActions,
  connectAgentHarnessFromChat,
  setSpaceProfileFromMenu,
  openSettingsWindow,
  refreshSettingsWindow,
  refreshSyncSettingsWindow,
  refreshSettingsPreferences,
  updateNativeSettingsAppearance,
  shutdownSettingsRouter,
} = createSettingsRuntime(
  // The router is created after its module and everything it imports have
  // finished loading, so an import cycle cannot leave it half-built.
  () => import('./settings-router').then(({ createSettingsRouter }) => createSettingsRouter()),
  (error) => {
    // A failed load leaves Settings unopenable for the session; report it, not just log it.
    console.error('[settings-runtime] Settings operation failed', error)
    captureMainException(error, { scope: 'settings-runtime' })
  },
)
