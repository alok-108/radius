import { BrowserWindow } from 'electron'
import { recordChatLastUsedRuntime } from '@shared/chat/last-used-runtime'
import { isAgentPermissionSetting, type AgentPermissionSetting } from '@shared/chat/agent-permission-settings'
import { isPiCodexIntelligenceLevel } from '@shared/pi/codex-runtime-settings'
import { SETTINGS_PREFERENCES_UPDATED_EVENT } from '@shared/settings/channels'
import { getNativeSettingsPreferences, updateNativeSettingsPreferences } from './settings-preferences-store'
import { getSettingsPreferencesPayload } from './settings-preferences-payload'
import { writeRadiusChatPermissions, writeRadiusDeclaredChatDefaults } from './radius-settings-toml'
import { refreshSettingsPreferences } from './settings-runtime'

const defaultDeps = {
  getAllWindows: () => BrowserWindow.getAllWindows(),
  getNativeSettingsPreferences,
  getSettingsPreferencesPayload,
  refreshSettingsPreferences,
  updateNativeSettingsPreferences,
  writeRadiusChatPermissions,
  writeRadiusDeclaredChatDefaults,
}

/** What these actions call outside this file. The app uses the defaults; a test passes its own. */
export type SettingsPreferenceActionsDeps = typeof defaultDeps

export function createSettingsPreferenceActions(deps: SettingsPreferenceActionsDeps = defaultDeps) {
  const {
    getAllWindows,
    getNativeSettingsPreferences,
    getSettingsPreferencesPayload,
    refreshSettingsPreferences,
    updateNativeSettingsPreferences,
    writeRadiusChatPermissions,
    writeRadiusDeclaredChatDefaults,
  } = deps

  const observers = new Set<(preferences: Record<string, unknown>) => void>()
  function observeSettingsPreferenceChanges(listener: (preferences: Record<string, unknown>) => void): () => void {
    observers.add(listener)
    return () => { observers.delete(listener) }
  }
  function notifySettingsPreferenceChanges(preferences: Record<string, unknown>): void {
    for (const listener of observers) {
      try { listener(preferences) }
      catch (error) { console.error('[settings] Preference observer failed', error) }
    }
  }

  function broadcastSettingsPreferences(): void {
    const preferences = getSettingsPreferencesPayload()
    notifySettingsPreferenceChanges(preferences)
    for (const window of getAllWindows()) {
      if (window.isDestroyed()) continue
      window.webContents.send(SETTINGS_PREFERENCES_UPDATED_EVENT, preferences)
    }
  }

  /** Composer defaults are application state, not the lifecycle of Settings UI. */
  function recordNativeChatRuntimeUse(projectPath: string | null, selection: unknown): void {
    const current = getNativeSettingsPreferences().chatLastUsedRuntime
    const next = recordChatLastUsedRuntime(current, projectPath, selection)
    if (next === current) return
    updateNativeSettingsPreferences({ chatLastUsedRuntime: next })
    broadcastSettingsPreferences()
  }

  /** An explicit default must replace the remembered pick it would lose to. */
  function alignLastUsedRuntimeWithDeclaredDefault(patch: { model?: string; intelligenceLevel?: string }): void {
    const current = getNativeSettingsPreferences().chatLastUsedRuntime
    if (!current.global) return
    const { global: remembered, ...rest } = current
    updateNativeSettingsPreferences({
      chatLastUsedRuntime: patch.model
        ? rest
        : { ...rest, global: { ...remembered, intelligenceLevel: patch.intelligenceLevel } },
    })
  }

  function setNativeDefaultChatModel(model: string): void {
    const trimmed = model.trim()
    if (!trimmed) return
    writeRadiusDeclaredChatDefaults({ model: trimmed })
    alignLastUsedRuntimeWithDeclaredDefault({ model: trimmed })
    broadcastSettingsPreferences()
    refreshSettingsPreferences()
  }

  function setNativeDefaultChatEffort(effort: string): void {
    if (!isPiCodexIntelligenceLevel(effort)) return
    writeRadiusDeclaredChatDefaults({ intelligenceLevel: effort })
    alignLastUsedRuntimeWithDeclaredDefault({ intelligenceLevel: effort })
    broadcastSettingsPreferences()
    refreshSettingsPreferences()
  }

  function setNativeDefaultChatPermissions(setting: AgentPermissionSetting): void {
    if (!isAgentPermissionSetting(setting)) return
    writeRadiusChatPermissions(setting)
    broadcastSettingsPreferences()
    // Writes and broadcasts stay synchronous. Only an already-loaded Settings
    // presenter is refreshed; unrelated harness auth must not gate the next tab.
    refreshSettingsPreferences()
  }

  return {
    broadcastSettingsPreferences,
    notifySettingsPreferenceChanges,
    observeSettingsPreferenceChanges,
    recordNativeChatRuntimeUse,
    setNativeDefaultChatEffort,
    setNativeDefaultChatModel,
    setNativeDefaultChatPermissions,
  }
}

export const {
  broadcastSettingsPreferences,
  notifySettingsPreferenceChanges,
  observeSettingsPreferenceChanges,
  recordNativeChatRuntimeUse,
  setNativeDefaultChatEffort,
  setNativeDefaultChatModel,
  setNativeDefaultChatPermissions,
} = createSettingsPreferenceActions()
