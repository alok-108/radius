import {
  app,
  BrowserWindow,
  ipcMain,
  session,
  type BrowserTab,
  type BrowserTabGroup,
  type BrowserTabSessionWindow,
  type IpcMainInvokeEvent,
  type Session,
  type WebContents,
} from 'electron'

import {
  NATIVE_BROWSER_SAVED_GROUPS_GET_CHANNEL,
  NATIVE_BROWSER_SAVED_GROUPS_OPEN_CHANNEL,
  NATIVE_BROWSER_SAVED_GROUPS_REMOVE_CHANNEL,
  NATIVE_BROWSER_SAVED_GROUPS_SAVE_CHANNEL,
  NATIVE_BROWSER_CREDENTIALS_CHOOSE_CHANNEL,
  NATIVE_BROWSER_CREDENTIALS_FILL_CHANNEL,
  NATIVE_BROWSER_CREDENTIALS_GET_SUGGESTIONS_CHANNEL,
  NATIVE_BROWSER_SESSION_GET_CHANNEL,
  NATIVE_BROWSER_SESSION_GET_WINDOW_CHANNEL,
  NATIVE_BROWSER_SESSION_GET_WINDOWS_CHANNEL,
  NATIVE_BROWSER_SESSION_SET_WINDOW_CHANNEL,
  NATIVE_BROWSER_TABS_CLOSE_CHANNEL,
  NATIVE_BROWSER_TABS_DUPLICATE_CHANNEL,
  NATIVE_BROWSER_TABS_GET_SNAPSHOT_CHANNEL,
  NATIVE_BROWSER_TABS_GO_BACK_CHANNEL,
  NATIVE_BROWSER_TABS_GO_FORWARD_CHANNEL,
  NATIVE_BROWSER_TABS_GROUP_CHANNEL,
  NATIVE_BROWSER_TABS_MOVE_CHANNEL,
  NATIVE_BROWSER_TABS_MOVE_GROUP_CHANNEL,
  NATIVE_BROWSER_TABS_NAVIGATE_CHANNEL,
  NATIVE_BROWSER_TABS_RELOAD_CHANNEL,
  NATIVE_BROWSER_TABS_SET_ACTIVE_CHANNEL,
  NATIVE_BROWSER_TABS_SET_AUTO_DISCARDABLE_CHANNEL,
  NATIVE_BROWSER_TABS_SET_FROZEN_CHANNEL,
  NATIVE_BROWSER_TABS_SET_HIGHLIGHTED_CHANNEL,
  NATIVE_BROWSER_TABS_SET_MUTED_CHANNEL,
  NATIVE_BROWSER_TABS_SET_PINNED_CHANNEL,
  NATIVE_BROWSER_TABS_STOP_CHANNEL,
  NATIVE_BROWSER_TABS_UNGROUP_CHANNEL,
  NATIVE_BROWSER_TABS_UPDATE_GROUP_CHANNEL,
  type NativeBrowserCredentialChooseRequest,
  type NativeBrowserCredentialChooseResponse,
  type NativeBrowserCredentialFillRequest,
  type NativeBrowserCredentialFillResponse,
  type NativeBrowserCredentialFilledFieldKind,
  type NativeBrowserCredentialSuggestion,
  type NativeBrowserCredentialSuggestionsRequest,
  type NativeBrowserCredentialSuggestionsResponse,
  type NativeBrowserGroupTabsRequest,
  type NativeBrowserMoveGroupRequest,
  type NativeBrowserOpenSavedGroupRequest,
  type NativeBrowserSavedGroupRequest,
  type NativeBrowserSessionWindowRequest,
  type NativeBrowserSetSessionWindowRequest,
  type NativeBrowserTabBooleanMutation,
  type NativeBrowserTabGroupSnapshot,
  type NativeBrowserTabMoveRequest,
  type NativeBrowserTabMutation,
  type NativeBrowserTabNavigateRequest,
  type NativeBrowserTabReloadRequest,
  type NativeBrowserTabsSnapshot,
  type NativeBrowserTabSnapshot,
  type NativeBrowserUngroupTabsRequest,
  type NativeBrowserUpdateGroupRequest,
} from '@shared/native-browser/contracts'
import { getProfileRegistry } from '@main/features/profiles/registry/profile-registry'
import { getProfileWindowManager } from '@main/features/profiles/window-manager/profile-window-manager'

type NativeBrowserWindow = BrowserWindow & {
  closeBrowserTab?: (tabId: number) => void
  duplicateBrowserTab?: (tabId: number, options?: Record<string, unknown>) => BrowserTab | null
  getBrowserSurfaceTabs?: () => BrowserTab[]
  getBrowserTab?: (tabId: number) => BrowserTab | null
  getBrowserTabGroups?: () => BrowserTabGroup[]
  getBrowserTabs?: () => BrowserTab[]
  goBackBrowserTab?: (tabId: number) => BrowserTab | null
  goForwardBrowserTab?: (tabId: number) => BrowserTab | null
  groupBrowserTabs?: (tabIds: number[], options?: { groupId?: number }) => BrowserTabGroup | null
  moveBrowserTab?: (tabId: number, index: number) => BrowserTab | null
  moveBrowserTabGroup?: (groupId: number, index: number) => BrowserTabGroup | null
  navigateBrowserTab?: (tabId: number, url: string) => BrowserTab | null
  reloadBrowserTab?: (tabId: number, options?: Record<string, unknown>) => BrowserTab | null
  setBrowserTabAutoDiscardable?: (tabId: number, value: boolean) => BrowserTab | null
  setBrowserTabFrozen?: (tabId: number, value: boolean) => BrowserTab | null
  setBrowserTabHighlighted?: (tabId: number, value: boolean) => BrowserTab | null
  setBrowserTabMuted?: (tabId: number, value: boolean) => BrowserTab | null
  setBrowserTabPinned?: (tabId: number, value: boolean) => BrowserTab | null
  stopBrowserTab?: (tabId: number) => BrowserTab | null
  ungroupBrowserTabs?: (tabIds: number[]) => void
  updateBrowserTabGroup?: (
    groupId: number,
    options: { title?: string; collapsed?: boolean; color?: string },
  ) => BrowserTabGroup | null
}

const windowGroupKeyMap = new Map<number, Map<string, number>>()
const registeredWindows = new WeakSet<BrowserWindow>()

const defaultDeps = {
  getAllWindows: (): BrowserWindow[] => BrowserWindow.getAllWindows(),
  onWindowCreated: (listener: (window: BrowserWindow) => void): void => {
    app.on('browser-window-created', (_event, window) => listener(window))
  },
  windowFromWebContents: (sender: WebContents): BrowserWindow | null => BrowserWindow.fromWebContents(sender),
}

/** What the handlers reach in Electron outside this file. The app uses the defaults; a test passes its own. */
export type NativeBrowserTabsDeps = typeof defaultDeps

function serializeTab(tab: BrowserTab): NativeBrowserTabSnapshot {
  return {
    active: Boolean(tab.active),
    audible: Boolean(tab.audible),
    autoDiscardable: Boolean(tab.autoDiscardable),
    browserSurfaceHosted: Boolean(tab.browserSurfaceHosted),
    crashed: Boolean(tab.crashed),
    discarded: Boolean(tab.discarded),
    focused: Boolean(tab.focused),
    frozen: Boolean(tab.frozen),
    groupId: Number(tab.groupId ?? -1),
    highlighted: Boolean(tab.highlighted),
    id: Number(tab.id),
    index: Number(tab.index ?? -1),
    loading: Boolean(tab.loading),
    muted: Boolean(tab.muted),
    needsAttention: Boolean(tab.needsAttention),
    openerTabId: Number(tab.openerTabId ?? -1),
    pinned: Boolean(tab.pinned),
    selected: Boolean(tab.selected),
    title: String(tab.title ?? ''),
    url: String(tab.url ?? ''),
    webContentsId: tab.webContents?.id ?? null,
    windowId: Number(tab.windowId ?? -1),
  }
}

function serializeGroup(group: BrowserTabGroup): NativeBrowserTabGroupSnapshot {
  return {
    collapsed: Boolean(group.collapsed),
    color: String(group.color ?? ''),
    id: Number(group.id),
    shared: Boolean(group.shared),
    tabIds: Array.isArray(group.tabIds) ? group.tabIds.map(Number) : [],
    title: String(group.title ?? ''),
    windowId: Number(group.windowId ?? -1),
  }
}

type NativeAutofillSuggestion = {
  id: string
  index: number
  kind: string
  label: string | null
  sublabel: string | null
  locked?: boolean
}

type NativeCredentialWebContents = {
  _autofillState?: () => unknown
  _autofillAccept?: (input: { id?: string; index?: number }) => unknown
  _credentialsGetSuggestions?: (input: { reason?: 'login' }) => unknown
  _credentialsChoose?: (input: { suggestionId?: string; id?: string }) => unknown
  _credentialsFill?: (input: {
    credentialRef?: string
    suggestionId?: string
    id?: string
    username?: string
    fieldHint?: 'username' | 'password'
    submit?: boolean
  }) => unknown
}

const CREDENTIAL_FILLED_FIELD_KINDS = new Set<NativeBrowserCredentialFilledFieldKind>([
  'username',
  'password',
])

function toRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
}

function normalizeString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function siteForTab(tab: BrowserTab): string {
  const rawUrl = String(tab.url ?? '')
  try {
    const url = new URL(rawUrl)
    return url.hostname || url.origin || rawUrl
  } catch {
    return rawUrl
  }
}

function getTabForCredentialRequest(
  window: NativeBrowserWindow,
  request: { tabId: number },
): BrowserTab | null {
  const tabId = Number(request.tabId)
  if (!Number.isFinite(tabId)) return null
  return window.getBrowserTab?.(tabId) ?? null
}

function normalizeAutofillSuggestions(value: unknown): NativeAutofillSuggestion[] {
  const raw = toRecord(value)
  if (raw.visible !== true || !Array.isArray(raw.suggestions)) return []

  return raw.suggestions.flatMap((item): NativeAutofillSuggestion[] => {
    const suggestion = toRecord(item)
    const id = normalizeString(suggestion.id)
    const kind = normalizeString(suggestion.kind)
    const index = typeof suggestion.index === 'number' && Number.isInteger(suggestion.index)
      ? suggestion.index
      : -1
    if (!id || index < 0 || !kind) return []
    return [{
      id,
      index,
      kind,
      label: normalizeString(suggestion.label) || null,
      sublabel: normalizeString(suggestion.sublabel) || null,
      ...(suggestion.locked === true ? { locked: true } : {}),
    }]
  })
}

function normalizeCredentialSuggestions(value: unknown): NativeBrowserCredentialSuggestion[] {
  const raw = toRecord(value)
  const suggestions = Array.isArray(raw.suggestions) ? raw.suggestions : []
  return suggestions.flatMap((item): NativeBrowserCredentialSuggestion[] => {
    const suggestion = toRecord(item)
    const id = normalizeString(suggestion.id)
    const username = normalizeString(suggestion.username)
    const site = normalizeString(suggestion.site)
    if (!id || !username || !site) return []
    return [{
      id,
      kind: 'password',
      username,
      ...(normalizeString(suggestion.displayName) ? { displayName: normalizeString(suggestion.displayName) } : {}),
      site,
      ...(suggestion.source === 'profile' || suggestion.source === 'account' || suggestion.source === 'system'
        ? { source: suggestion.source }
        : {}),
      ...(suggestion.locked === true ? { locked: true } : {}),
    }]
  })
}

async function readCredentialSuggestions(
  tab: BrowserTab,
  request: NativeBrowserCredentialSuggestionsRequest,
): Promise<NativeBrowserCredentialSuggestion[]> {
  const webContents = tab.webContents as NativeCredentialWebContents | undefined

  if (typeof webContents?._credentialsGetSuggestions === 'function') {
    return normalizeCredentialSuggestions(await webContents._credentialsGetSuggestions({
      ...(request.reason === 'login' ? { reason: 'login' as const } : {}),
    }))
  }

  if (typeof webContents?._autofillState !== 'function') return []

  const fallbackSite = siteForTab(tab)
  return normalizeAutofillSuggestions(webContents._autofillState())
    .flatMap((suggestion): NativeBrowserCredentialSuggestion[] => {
      if (suggestion.kind !== 'password') return []
      if (!suggestion.label) return []
      return [{
        id: suggestion.id,
        kind: 'password',
        username: suggestion.label,
        site: suggestion.sublabel ?? fallbackSite,
        ...(suggestion.locked === true ? { locked: true } : {}),
      }]
    })
}

async function getCredentialSuggestions(
  window: NativeBrowserWindow,
  request: NativeBrowserCredentialSuggestionsRequest,
): Promise<NativeBrowserCredentialSuggestionsResponse> {
  const tab = getTabForCredentialRequest(window, request)
  return {
    suggestions: tab ? await readCredentialSuggestions(tab, request) : [],
  }
}

function normalizeCredentialFillResponse(value: unknown): NativeBrowserCredentialFillResponse {
  const raw = toRecord(value)
  const result: NativeBrowserCredentialFillResponse = {
    success: raw.success === true,
  }
  const reason = normalizeString(raw.reason)
  if (reason) result.reason = reason
  if (Array.isArray(raw.filledFields)) {
    const filledFields = raw.filledFields.filter((field): field is NativeBrowserCredentialFilledFieldKind => (
      typeof field === 'string' &&
      CREDENTIAL_FILLED_FIELD_KINDS.has(field as NativeBrowserCredentialFilledFieldKind)
    ))
    if (filledFields.length > 0) {
      result.filledFields = [...new Set(filledFields)]
    }
  }
  return result
}

function normalizeCredentialChooseResponse(value: unknown): NativeBrowserCredentialChooseResponse {
  const raw = toRecord(value)
  const credentialRef = normalizeString(raw.credentialRef)
  const username = normalizeString(raw.username)
  const reason = normalizeString(raw.reason)
  return {
    credentialRef,
    username,
    ...(reason ? { reason } : {}),
  }
}

function credentialFillFailure(reason: string): NativeBrowserCredentialFillResponse {
  return { success: false, reason }
}

async function chooseCredential(
  window: NativeBrowserWindow,
  request: NativeBrowserCredentialChooseRequest,
): Promise<NativeBrowserCredentialChooseResponse> {
  const tab = getTabForCredentialRequest(window, request)
  if (!tab) return { credentialRef: '', username: '', reason: 'no_matching_tab' }

  const suggestionId = normalizeString(request.suggestionId)
  const webContents = tab.webContents as NativeCredentialWebContents | undefined
  if (typeof webContents?._credentialsChoose === 'function') {
    return normalizeCredentialChooseResponse(await webContents._credentialsChoose({
      suggestionId,
      id: suggestionId,
    }))
  }

  const suggestion = (await readCredentialSuggestions(tab, { tabId: request.tabId }))
    .find((candidate) => candidate.id === suggestionId)
  if (!suggestion) return { credentialRef: '', username: '', reason: 'no_matching_suggestion' }
  return { credentialRef: suggestion.id, username: suggestion.username }
}

async function fillCredential(
  window: NativeBrowserWindow,
  request: NativeBrowserCredentialFillRequest,
): Promise<NativeBrowserCredentialFillResponse> {
  const tab = getTabForCredentialRequest(window, request)
  if (!tab) return credentialFillFailure('no_matching_tab')

  const webContents = tab.webContents as NativeCredentialWebContents | undefined
  if (typeof webContents?._credentialsFill === 'function') {
    return normalizeCredentialFillResponse(await webContents._credentialsFill({
      ...(normalizeString(request.credentialRef) ? { credentialRef: normalizeString(request.credentialRef) } : {}),
      ...(normalizeString(request.suggestionId) ? { suggestionId: normalizeString(request.suggestionId) } : {}),
      ...(normalizeString(request.suggestionId) ? { id: normalizeString(request.suggestionId) } : {}),
      ...(normalizeString(request.username) ? { username: normalizeString(request.username) } : {}),
      ...(request.fieldHint === 'username' || request.fieldHint === 'password' ? { fieldHint: request.fieldHint } : {}),
      submit: request.submit === true,
    }))
  }

  const suggestions = await readCredentialSuggestions(tab, { tabId: request.tabId })
  const suggestionId = normalizeString(request.suggestionId)
  const username = normalizeString(request.username)
  const suggestion = suggestionId
    ? suggestions.find((candidate) => candidate.id === suggestionId)
    : username
      ? suggestions.find((candidate) => candidate.username === username)
      : null
  if (!suggestion) return credentialFillFailure('no_matching_suggestion')
  if (suggestion.locked) return credentialFillFailure('locked')

  if (typeof webContents?._autofillAccept !== 'function') {
    return credentialFillFailure('no_suggestions')
  }
  return normalizeCredentialFillResponse(webContents._autofillAccept({ id: suggestion.id }))
}

function getSnapshot(window: NativeBrowserWindow): NativeBrowserTabsSnapshot {
  return {
    groups: window.getBrowserTabGroups?.().map(serializeGroup) ?? [],
    surfaceTabs: window.getBrowserSurfaceTabs?.().map(serializeTab) ?? [],
    tabs: window.getBrowserTabs?.().map(serializeTab) ?? [],
    windowId: window.id,
  }
}

function getProfileSessionForWindow(window: BrowserWindow): Session {
  const profileId = getProfileWindowManager().getWindowProfileId(window.id)
  const profile = profileId ? getProfileRegistry().getProfile(profileId) : null
  return profile?.partition ? session.fromPartition(profile.partition) : window.webContents.session
}

function registerWindowListeners(window: BrowserWindow): void {
  if (registeredWindows.has(window)) return
  registeredWindows.add(window)
  // nativeBrowser.onTabsChanged subscribes to the native current-window
  // observer in preload. The main-owned session has its own revisioned feed.
  // Neither consumes the old unsolicited IPC snapshot; rebuilding it for
  // every loading/title/activation event serialized all tabs for no listener.
  window.once('closed', () => {
    windowGroupKeyMap.delete(window.id)
  })
}

function getNativeGroupId(window: NativeBrowserWindow, groupKey?: string): number | undefined {
  if (!groupKey) return undefined
  return windowGroupKeyMap.get(window.id)?.get(groupKey)
}

function rememberNativeGroupId(window: NativeBrowserWindow, groupKey: string | undefined, groupId: number): void {
  if (!groupKey || !Number.isFinite(groupId)) return
  let map = windowGroupKeyMap.get(window.id)
  if (!map) {
    map = new Map()
    windowGroupKeyMap.set(window.id, map)
  }
  map.set(groupKey, groupId)
}

function setActiveTab(window: NativeBrowserWindow, request: NativeBrowserTabMutation): BrowserTab | null {
  return window.setBrowserTabHighlighted?.(Number(request.tabId), true) ?? null
}

function updateGroup(window: NativeBrowserWindow, request: NativeBrowserUpdateGroupRequest): NativeBrowserTabGroupSnapshot | null {
  const nativeGroupId = request.groupId ?? getNativeGroupId(window, request.groupKey)
  if (!Number.isFinite(nativeGroupId)) return null
  const group = window.updateBrowserTabGroup?.(Number(nativeGroupId), {
    collapsed: request.collapsed,
    color: request.color,
    title: request.title,
  })
  return group ? serializeGroup(group) : null
}

export function registerNativeBrowserTabsHandlers(deps: NativeBrowserTabsDeps = defaultDeps): void {
  function getWindow(event: IpcMainInvokeEvent): NativeBrowserWindow {
    const window = deps.windowFromWebContents(event.sender) as NativeBrowserWindow | null
    if (!window || window.isDestroyed()) {
      throw new Error('No browser window is available for this request.')
    }
    return window
  }

  for (const window of deps.getAllWindows()) {
    registerWindowListeners(window)
  }
  deps.onWindowCreated(registerWindowListeners)

  ipcMain.handle(NATIVE_BROWSER_TABS_GET_SNAPSHOT_CHANNEL, (event) => getSnapshot(getWindow(event)))
  ipcMain.handle(NATIVE_BROWSER_TABS_SET_ACTIVE_CHANNEL, (event, request: NativeBrowserTabMutation) => {
    const tab = setActiveTab(getWindow(event), request)
    return tab ? serializeTab(tab) : null
  })
  ipcMain.handle(NATIVE_BROWSER_TABS_SET_PINNED_CHANNEL, (event, request: NativeBrowserTabBooleanMutation) => {
    const tab = getWindow(event).setBrowserTabPinned?.(Number(request.tabId), Boolean(request.value))
    return tab ? serializeTab(tab) : null
  })
  ipcMain.handle(NATIVE_BROWSER_TABS_SET_MUTED_CHANNEL, (event, request: NativeBrowserTabBooleanMutation) => {
    const tab = getWindow(event).setBrowserTabMuted?.(Number(request.tabId), Boolean(request.value))
    return tab ? serializeTab(tab) : null
  })
  ipcMain.handle(NATIVE_BROWSER_TABS_SET_HIGHLIGHTED_CHANNEL, (event, request: NativeBrowserTabBooleanMutation) => {
    const tab = getWindow(event).setBrowserTabHighlighted?.(Number(request.tabId), Boolean(request.value))
    return tab ? serializeTab(tab) : null
  })
  ipcMain.handle(NATIVE_BROWSER_TABS_SET_FROZEN_CHANNEL, (event, request: NativeBrowserTabBooleanMutation) => {
    const tab = getWindow(event).setBrowserTabFrozen?.(Number(request.tabId), Boolean(request.value))
    return tab ? serializeTab(tab) : null
  })
  ipcMain.handle(NATIVE_BROWSER_TABS_SET_AUTO_DISCARDABLE_CHANNEL, (event, request: NativeBrowserTabBooleanMutation) => {
    const tab = getWindow(event).setBrowserTabAutoDiscardable?.(Number(request.tabId), Boolean(request.value))
    return tab ? serializeTab(tab) : null
  })
  ipcMain.handle(NATIVE_BROWSER_TABS_MOVE_CHANNEL, (event, request: NativeBrowserTabMoveRequest) => {
    const tab = getWindow(event).moveBrowserTab?.(Number(request.tabId), Number(request.index))
    return tab ? serializeTab(tab) : null
  })
  ipcMain.handle(NATIVE_BROWSER_TABS_CLOSE_CHANNEL, (event, request: NativeBrowserTabMutation) => {
    getWindow(event).closeBrowserTab?.(Number(request.tabId))
    return true
  })
  ipcMain.handle(NATIVE_BROWSER_TABS_DUPLICATE_CHANNEL, (event, request: NativeBrowserTabMutation) => {
    const tab = getWindow(event).duplicateBrowserTab?.(Number(request.tabId))
    return tab ? serializeTab(tab) : null
  })
  ipcMain.handle(NATIVE_BROWSER_TABS_NAVIGATE_CHANNEL, (event, request: NativeBrowserTabNavigateRequest) => {
    const tab = getWindow(event).navigateBrowserTab?.(Number(request.tabId), String(request.url))
    return tab ? serializeTab(tab) : null
  })
  ipcMain.handle(NATIVE_BROWSER_TABS_RELOAD_CHANNEL, (event, request: NativeBrowserTabReloadRequest) => {
    const tab = getWindow(event).reloadBrowserTab?.(Number(request.tabId), { ignoreCache: Boolean(request.bypassCache) })
    return tab ? serializeTab(tab) : null
  })
  ipcMain.handle(NATIVE_BROWSER_TABS_GO_BACK_CHANNEL, (event, request: NativeBrowserTabMutation) => {
    const tab = getWindow(event).goBackBrowserTab?.(Number(request.tabId))
    return tab ? serializeTab(tab) : null
  })
  ipcMain.handle(NATIVE_BROWSER_TABS_GO_FORWARD_CHANNEL, (event, request: NativeBrowserTabMutation) => {
    const tab = getWindow(event).goForwardBrowserTab?.(Number(request.tabId))
    return tab ? serializeTab(tab) : null
  })
  ipcMain.handle(NATIVE_BROWSER_TABS_STOP_CHANNEL, (event, request: NativeBrowserTabMutation) => {
    const tab = getWindow(event).stopBrowserTab?.(Number(request.tabId))
    return tab ? serializeTab(tab) : null
  })
  ipcMain.handle(NATIVE_BROWSER_TABS_GROUP_CHANNEL, (event, request: NativeBrowserGroupTabsRequest) => {
    const window = getWindow(event)
    const nativeGroupId = getNativeGroupId(window, request.groupKey)
    const group = window.groupBrowserTabs?.(
      (request.tabIds ?? []).map(Number),
      nativeGroupId !== undefined ? { groupId: nativeGroupId } : undefined,
    )
    if (!group) return null
    rememberNativeGroupId(window, request.groupKey, group.id)
    if (request.title || request.collapsed !== undefined || request.color) {
      return updateGroup(window, {
        groupId: group.id,
        collapsed: request.collapsed,
        color: request.color,
        title: request.title,
      })
    }
    return serializeGroup(group)
  })
  ipcMain.handle(NATIVE_BROWSER_TABS_UNGROUP_CHANNEL, (event, request: NativeBrowserUngroupTabsRequest) => {
    const window = getWindow(event)
    const tabIds = request.tabIds?.length
      ? request.tabIds.map(Number)
      : (
          window.getBrowserTabGroups?.()
            .find((group) => group.id === getNativeGroupId(window, request.groupKey))
            ?.tabIds ?? []
        )
    window.ungroupBrowserTabs?.(tabIds)
    return true
  })
  ipcMain.handle(NATIVE_BROWSER_TABS_UPDATE_GROUP_CHANNEL, (event, request: NativeBrowserUpdateGroupRequest) => {
    return updateGroup(getWindow(event), request)
  })
  ipcMain.handle(NATIVE_BROWSER_TABS_MOVE_GROUP_CHANNEL, (event, request: NativeBrowserMoveGroupRequest) => {
    const window = getWindow(event)
    const nativeGroupId = request.groupId ?? getNativeGroupId(window, request.groupKey)
    if (!Number.isFinite(nativeGroupId)) return null
    const group = window.moveBrowserTabGroup?.(Number(nativeGroupId), Number(request.index))
    return group ? serializeGroup(group) : null
  })
  ipcMain.handle(NATIVE_BROWSER_SESSION_GET_CHANNEL, (event) => getProfileSessionForWindow(getWindow(event)).getBrowserTabSession?.() ?? null)
  ipcMain.handle(NATIVE_BROWSER_SESSION_GET_WINDOW_CHANNEL, (event, request: NativeBrowserSessionWindowRequest = {}) => {
    return getProfileSessionForWindow(getWindow(event)).getBrowserTabSessionWindow?.(request.windowId) ?? null
  })
  ipcMain.handle(NATIVE_BROWSER_SESSION_GET_WINDOWS_CHANNEL, (event) => {
    return getProfileSessionForWindow(getWindow(event)).getBrowserTabSessionWindows?.() ?? null
  })
  ipcMain.handle(NATIVE_BROWSER_SESSION_SET_WINDOW_CHANNEL, (event, request: NativeBrowserSetSessionWindowRequest) => {
    return getProfileSessionForWindow(getWindow(event)).setBrowserTabSessionWindow?.(request.window as BrowserTabSessionWindow) ?? null
  })
  ipcMain.handle(NATIVE_BROWSER_SAVED_GROUPS_GET_CHANNEL, (event) => {
    return getProfileSessionForWindow(getWindow(event)).getBrowserSavedTabGroups?.() ?? []
  })
  ipcMain.handle(NATIVE_BROWSER_SAVED_GROUPS_SAVE_CHANNEL, (event, request: { groupId: number }) => {
    return getProfileSessionForWindow(getWindow(event)).saveBrowserTabGroup?.(Number(request.groupId)) ?? null
  })
  ipcMain.handle(NATIVE_BROWSER_SAVED_GROUPS_OPEN_CHANNEL, (event, request: NativeBrowserOpenSavedGroupRequest) => {
    return getProfileSessionForWindow(getWindow(event)).openBrowserSavedTabGroup?.(request.id, { windowId: request.windowId }) ?? null
  })
  ipcMain.handle(NATIVE_BROWSER_SAVED_GROUPS_REMOVE_CHANNEL, (event, request: NativeBrowserSavedGroupRequest) => {
    return getProfileSessionForWindow(getWindow(event)).removeBrowserSavedTabGroup?.(request.id) ?? false
  })
  ipcMain.handle(NATIVE_BROWSER_CREDENTIALS_GET_SUGGESTIONS_CHANNEL, (event, request: NativeBrowserCredentialSuggestionsRequest) => {
    return getCredentialSuggestions(getWindow(event), request)
  })
  ipcMain.handle(NATIVE_BROWSER_CREDENTIALS_CHOOSE_CHANNEL, (event, request: NativeBrowserCredentialChooseRequest) => {
    return chooseCredential(getWindow(event), request)
  })
  ipcMain.handle(NATIVE_BROWSER_CREDENTIALS_FILL_CHANNEL, (event, request: NativeBrowserCredentialFillRequest) => {
    return fillCredential(getWindow(event), request)
  })
}
