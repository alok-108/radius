import { ipcMain, webContents } from 'electron'

import {
  PROJECT_SETTINGS_GET_CHANNEL,
  PROJECT_SETTINGS_CHANGED_EVENT,
  PROJECT_SETTINGS_OPEN_FILE_CHANNEL,
  PROJECT_SETTINGS_RESET_LOCAL_CHANNEL,
  PROJECT_SETTINGS_UPDATE_LOCAL_CHANNEL,
  type BrowserShellProjectSettingsGetRequest,
  type BrowserShellProjectSettingsOpenFileRequest,
  type BrowserShellProjectSettingsResetLocalRequest,
  type BrowserShellProjectSettingsResponse,
  type BrowserShellProjectSettingsUpdateLocalRequest,
  type ProjectSettingsSnapshot,
} from '@shared/project-settings/contracts'
import {
  getProjectSettingsSnapshot,
  onProjectSettingsChanged,
  openProjectSettingsFile,
  resetLocalProjectSettings,
  updateLocalProjectSettings,
} from './project-settings-service'
import { resolveSourceProjectPathForWorkspace } from '@main/features/worktrees/worktree-service'
import { openProjectGitFile } from '@main/lib/project-git/open-project-git-file-native'
import { listAvailableProjectGitOpenFileApps } from '@main/lib/project-git/open-project-git-file'

const defaultDeps = {
  getProjectSettingsSnapshot,
  listAvailableProjectGitOpenFileApps,
  onProjectSettingsChanged,
  openProjectGitFile,
  openProjectSettingsFile,
  resetLocalProjectSettings,
  resolveSourceProjectPathForWorkspace,
  updateLocalProjectSettings,
}

/** What the handlers call outside this file. The app uses the defaults; a test passes its own. */
export type ProjectSettingsIpcDeps = typeof defaultDeps

export function registerProjectSettingsHandlers(deps: ProjectSettingsIpcDeps = defaultDeps): void {
  const {
    getProjectSettingsSnapshot,
    listAvailableProjectGitOpenFileApps,
    onProjectSettingsChanged,
    openProjectGitFile,
    openProjectSettingsFile,
    resetLocalProjectSettings,
    resolveSourceProjectPathForWorkspace,
    updateLocalProjectSettings,
  } = deps

  function sourceProjectPath(projectPath: string): string {
    return resolveSourceProjectPathForWorkspace(projectPath)
  }

  function redactSnapshot(snapshot: ProjectSettingsSnapshot): ProjectSettingsSnapshot {
    const redactSettings = (settings: ProjectSettingsSnapshot['effective']) => ({
      ...settings,
      environmentVariables: settings.environmentVariables.map((variable) => variable.secret
        ? { ...variable, redacted: true, value: '' }
        : variable),
    })
    return {
      ...snapshot,
      availableOpenFileApps: listAvailableProjectGitOpenFileApps(),
      effective: redactSettings(snapshot.effective),
      local: { ...snapshot.local, settings: redactSettings(snapshot.local.settings) },
      shared: { ...snapshot.shared, settings: redactSettings(snapshot.shared.settings) },
    }
  }

  function redactResponse(response: BrowserShellProjectSettingsResponse): BrowserShellProjectSettingsResponse {
    return response.success ? { ...response, snapshot: redactSnapshot(response.snapshot) } : response
  }

  onProjectSettingsChanged((projectPath) => {
    for (const target of webContents.getAllWebContents()) {
      if (!target.isDestroyed()) target.send(PROJECT_SETTINGS_CHANGED_EVENT, { projectPath })
    }
  })
  ipcMain.handle(
    PROJECT_SETTINGS_GET_CHANNEL,
    (_event, request: BrowserShellProjectSettingsGetRequest): BrowserShellProjectSettingsResponse => {
      try {
        return {
          success: true,
          snapshot: redactSnapshot(getProjectSettingsSnapshot(sourceProjectPath(request.projectPath))),
        }
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) }
      }
    },
  )
  ipcMain.handle(
    PROJECT_SETTINGS_UPDATE_LOCAL_CHANNEL,
    (_event, request: BrowserShellProjectSettingsUpdateLocalRequest) =>
      redactResponse(updateLocalProjectSettings({
        ...request,
        projectPath: sourceProjectPath(request.projectPath),
      })),
  )
  ipcMain.handle(
    PROJECT_SETTINGS_RESET_LOCAL_CHANNEL,
    (_event, request: BrowserShellProjectSettingsResetLocalRequest) =>
      redactResponse(resetLocalProjectSettings(
        sourceProjectPath(request.projectPath),
        request.expectedRevision,
      )),
  )
  ipcMain.handle(
    PROJECT_SETTINGS_OPEN_FILE_CHANNEL,
    async (_event, request: BrowserShellProjectSettingsOpenFileRequest) => {
      const response = openProjectSettingsFile({
        ...request,
        projectPath: sourceProjectPath(request.projectPath),
      })
      if (!response.success) return response
      const opened = await openProjectGitFile(
        sourceProjectPath(request.projectPath),
        response.path,
        request.app,
      )
      return opened.success ? response : { success: false as const, error: opened.error }
    },
  )
}
