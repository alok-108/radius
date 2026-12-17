import { NativeWindowSession } from './native-window-session'
import { WindowSessionClient } from '@shared/browser-runtime/window-session-client'
import type { BrowserWindowCloseBatchResult, BrowserTabSelection } from '@shared/browser-runtime/window-session'
import type { TabPinOptions } from '@shared/tabs/tab-pin-command'
import type { TabMoveCommand, GroupMoveCommand } from '@shared/tabs/tab-move-command'
import type { BrowserShellTabExtras } from '@shared/tabs/tab-extras'
import type { WorkspaceTabDescriptor } from '@shared/tabs/workspace-tab-descriptor'
import type { BrowserShellWorkspaceRecord } from '@shared/worktrees/contracts'
import type { CreatedWorktreeCommandValue, ProjectWorkspaceCommandResult } from '@renderer/features/tabs/runtime/project-workspace-command'

let session: NativeWindowSession | null = null
let starting: Promise<NativeWindowSession> | null = null
let client: WindowSessionClient | null = null
let mainOwned = false
export function isMainOwnedWindow(): boolean { return mainOwned }
export function getMainWindowClient(): WindowSessionClient {
  if (!client || !mainOwned) throw Error('This document has no main-owned window session')
  return client
}

export async function createMainWindowGroup(tabId: number, options: {
  name?: string; kind?: string; managed?: boolean; projectId?: string; workspaceKind?: string
  collapsed?: boolean; pinned?: boolean; pinnedGroupIndex?: number; operationId?: string
} = {}): Promise<string | null> {
  if (options.kind && options.kind !== 'user' || options.managed || options.projectId || options.workspaceKind) {
    throw Error('Managed groups require a workspace or agent capability')
  }
  const client = getMainWindowClient()
  const { name, collapsed, pinned, pinnedGroupIndex } = options
  const result = await client.execute({ type: 'capability', capability: 'tab-groups', command: 'create',
    argument: { tabId, name, collapsed, pinned, pinnedGroupIndex,
      ...(pinnedGroupIndex === undefined ? {} : { expectedRevision: client.getSnapshot().model.revision }) },
  }) as { groupId?: unknown; nativeGroupId?: unknown } | null
  if (typeof result?.groupId !== 'string' || !result.groupId
    || !Number.isSafeInteger(result.nativeGroupId) || Number(result.nativeGroupId) <= 0) throw Error('Invalid main group creation receipt')
  return result.groupId
}

/** Main resolves native membership and workspace policy. No renderer placement
 * planning, staged layout or handle adoption is part of grouped creation. */
export async function openMainWindowGroupTab(groupId: string, url?: string, tabExtras?: BrowserShellTabExtras,
  options: { active?: boolean; expectedRevision?: number } = {}): Promise<number> {
  const result = await getMainWindowClient().execute({ type: 'capability', capability: 'group-creation', command: 'open',
    argument: { ...options, groupId, ...(url === undefined ? {} : { url }), ...(tabExtras === undefined ? {} : { tabExtras }) } }) as {
      tabId?: unknown; groupId?: unknown; acceptedRevision?: unknown; acceptedLayoutRevision?: unknown
    } | null
  if (!result || !Number.isSafeInteger(result.tabId) || Number(result.tabId) <= 0 || typeof result.groupId !== 'string'
    || !Number.isSafeInteger(result.acceptedRevision) || Number(result.acceptedRevision) < 0
    || !Number.isSafeInteger(result.acceptedLayoutRevision) || Number(result.acceptedLayoutRevision) < 0) throw Error('Invalid grouped creation receipt')
  return result.tabId as number
}

export async function openMainWindowTab(url?: string, options: {
  active?: boolean; afterTabId?: number; focus?: 'address' | 'chat-composer' | 'page' | 'preserve'; expectedRevision?: number
  workspace?: WorkspaceTabDescriptor; tabExtras?: BrowserShellTabExtras
} = {}): Promise<number> {
  const result = await getMainWindowClient().execute({ type: 'capability', capability: 'tab-creation', command: 'open',
    argument: { ...options, ...(url === undefined ? {} : { url }) } }) as { tabId?: unknown } | null
  if (!result || !Number.isSafeInteger(result.tabId) || Number(result.tabId) <= 0) throw Error('Invalid main-owned creation receipt')
  return result.tabId as number
}

export interface MainWorkspaceAttachmentReceipt {
  tabId: number; groupId: string; acceptedRevision: number; acceptedLayoutRevision: number
  workspace: WorkspaceTabDescriptor; warning?: string
}
export async function createMainWindowWorktree(input: {
  rootPath?: string; groupId?: string; promptForName?: boolean; afterGroupIds?: readonly string[]; active?: boolean
  retry?: { tabId: number; workspaceId: string }
}): Promise<ProjectWorkspaceCommandResult<CreatedWorktreeCommandValue> & { workspace?: BrowserShellWorkspaceRecord }> {
  const result = await getMainWindowClient().execute({ type: 'capability', capability: 'worktree-creation', command: 'create',
    argument: input,
  }) as (ProjectWorkspaceCommandResult<CreatedWorktreeCommandValue> & { workspace?: BrowserShellWorkspaceRecord }) | null
  if (!result || !['completed', 'rejected', 'cancelled'].includes(result.status)
    || result.status === 'completed' && (typeof result.value?.workspaceId !== 'string' || typeof result.value.setupStarted !== 'boolean'
      || result.value.tabId !== undefined && (!Number.isSafeInteger(result.value.tabId) || result.value.tabId <= 0))
    || result.status === 'rejected' && typeof result.message !== 'string') throw Error('Invalid main worktree creation receipt')
  return result
}
export async function openMainWindowWorkspace(workspace: WorkspaceTabDescriptor, options: {
  active?: boolean; afterGroupIds?: readonly string[]
} = {}): Promise<MainWorkspaceAttachmentReceipt> {
  const result = await getMainWindowClient().execute({ type: 'capability', capability: 'workspace-creation', command: 'open',
    argument: { workspace, ...options },
  }) as MainWorkspaceAttachmentReceipt | null
  if (!result || !Number.isSafeInteger(result.tabId) || result.tabId <= 0 || typeof result.groupId !== 'string' || !result.groupId
    || !Number.isSafeInteger(result.acceptedRevision) || result.acceptedRevision < 0
    || !Number.isSafeInteger(result.acceptedLayoutRevision) || result.acceptedLayoutRevision < 0
    || typeof result.workspace?.rootPath !== 'string' || typeof result.workspace.label !== 'string') throw Error('Invalid main workspace creation receipt')
  return result
}
export async function attachMainWindowWorkspace(input: {
  tabId: number; workspace: WorkspaceTabDescriptor; placement?: { pinned: boolean; pinnedGroupIndex?: number }
}): Promise<MainWorkspaceAttachmentReceipt> {
  const client = getMainWindowClient()
  const result = await client.execute({ type: 'capability', capability: 'workspace-attachment', command: 'attach',
    argument: { ...input, ...(input.placement?.pinnedGroupIndex === undefined ? {} : { expectedRevision: client.getSnapshot().model.revision }) },
  }) as MainWorkspaceAttachmentReceipt | null
  if (!result || result.tabId !== input.tabId || typeof result.groupId !== 'string' || !result.groupId
    || !Number.isSafeInteger(result.acceptedRevision) || result.acceptedRevision < 0
    || !Number.isSafeInteger(result.acceptedLayoutRevision) || result.acceptedLayoutRevision < 0
    || typeof result.workspace?.rootPath !== 'string' || typeof result.workspace.label !== 'string') throw Error('Invalid main workspace attachment receipt')
  return result
}

/** The UI identifies intent. Chromium materializes/selects and publishes its
 * projection; no renderer handle adoption or optimistic layout is involved. */
export async function selectMainWindowTab(target: BrowserTabSelection,
  focus?: 'chat-composer' | 'page' | 'preserve'): Promise<void> {
  await getMainWindowClient().execute({ type: 'select', target,
    focus: focus === 'page' ? 'content' : focus === 'preserve' ? 'preserve' : 'default' })
}

/** Adapters choose a target, never predict loading/history or call a holder's
 * synchronous navigation methods. The main driver observes native loading at
 * execution time and performs the single reload/stop operation. */
export async function navigateMainWindowTab(type: 'back' | 'forward' | 'reload-or-stop',
  tabId?: number | null, ignoreCache?: boolean): Promise<void> {
  const current = getMainWindowClient()
  if (tabId === null || tabId === undefined) {
    await current.execute({ type: 'navigate-active', action: type,
      ...(type === 'reload-or-stop' && ignoreCache !== undefined ? { ignoreCache } : {}) })
    return
  }
  await current.execute(type === 'reload-or-stop'
    ? { type, tabId, ...(ignoreCache === undefined ? {} : { ignoreCache }) }
    : { type, tabId })
}

/** URL presentation can be prepared by an adapter, but native main owns the
 * target, history operation and focus. Never replay a rejected replace as push. */
export async function loadMainWindowAddress(url: string, options?: {
  tabId?: number | null; navigationMode?: 'replace' | 'push'; focus?: 'chat-composer' | 'page' | 'preserve'; fullscreen?: boolean
}): Promise<number | null> {
  if (options?.fullscreen) {
    const model = getMainWindowClient().getSnapshot().model, tabId = options.tabId ?? model.activeTabId
    const contains = (node: (typeof model.layout.slots)[number]['root']): boolean =>
      node.kind === 'leaf' ? node.tabId === tabId : node.children.some(contains)
    if (model.layout.slots.some(slot => slot.root.kind === 'split' && contains(slot.root))) {
      await executeMainWindowSplit('separate', { tabId, expectedRevision: model.revision, expectedLayoutRevision: model.layoutRevision })
    }
    options = { ...options, tabId }
  }
  const result = await getMainWindowClient().execute({ type: 'navigate', url,
    ...(options?.tabId == null ? {} : { tabId: options.tabId }),
    ...(options?.navigationMode === 'replace' ? { replaceCurrentEntry: true } : {}),
    focus: options?.focus === 'page' ? 'content' : options?.focus === 'preserve' ? 'preserve' : 'default',
  }) as { accepted?: unknown; tabId?: unknown; reason?: unknown } | null
  if (options?.tabId == null && result?.accepted === false && result.reason === 'empty-window') return null
  if (result?.accepted !== true || !Number.isSafeInteger(result.tabId) || Number(result.tabId) <= 0
    || options?.tabId != null && result.tabId !== options.tabId) throw Error('Invalid main-owned navigation receipt')
  return result.tabId as number
}

/** Muting is a native property command, not a renderer observation update. */
export async function setMainWindowTabMuted(tabId: number, muted: boolean): Promise<boolean> {
  const result = await getMainWindowClient().execute({ type: 'set-muted', tabId, value: muted }) as {
    tabId?: unknown; accepted?: unknown
  } | null
  if (result?.tabId !== tabId || result.accepted !== true) throw Error('Invalid main-owned mute receipt')
  return true
}

export async function setMainWindowTabTitle(tabId: number, title: string | null | undefined): Promise<boolean> {
  const result = await getMainWindowClient().execute({ type: 'capability', capability: 'tab-metadata', command: 'set-title',
    argument: { tabId, title: title ?? null } }) as { tabId?: unknown; accepted?: unknown } | null
  if (result?.tabId !== tabId || result.accepted !== true) throw Error('Invalid main-owned title receipt')
  return true
}

export async function pinMainWindowTab(tabId: number, pinned: boolean, options?: TabPinOptions): Promise<void> {
  const current = getMainWindowClient()
  const result = await current.execute({ type: 'capability', capability: 'tab-groups', command: 'pin-tab', argument: {
    tabId, pinned, ...(options === undefined ? {} : { options }),
    ...(options?.order === undefined ? {} : { expectedRevision: current.getSnapshot().model.revision }),
  } }) as { tabId?: unknown; accepted?: unknown } | null
  if (result?.tabId !== tabId || result.accepted !== true) throw Error('Invalid main-owned pin receipt')
}

export async function moveMainWindowTabs(request: Omit<TabMoveCommand, 'expectedRevision'> & { expectedRevision?: number }) {
  const client = getMainWindowClient()
  const result = await client.execute({ type: 'capability', capability: 'tab-moves', command: 'move', argument: {
    ...request, expectedRevision: request.expectedRevision ?? client.getSnapshot().model.revision,
  } }) as { acceptedRevision?: unknown; acceptedLayoutRevision?: unknown } | null
  if (!result || !Number.isSafeInteger(result.acceptedRevision) || Number(result.acceptedRevision) < 0
    || !Number.isSafeInteger(result?.acceptedLayoutRevision) || Number(result?.acceptedLayoutRevision) < 0) throw Error('Invalid main-owned move receipt')
  return { acceptedRevision: result.acceptedRevision as number, acceptedLayoutRevision: result.acceptedLayoutRevision as number }
}

export async function moveMainWindowGroup(groupId: string, index: number, options?: GroupMoveCommand['options']) {
  const client = getMainWindowClient()
  const result = await client.execute({ type: 'capability', capability: 'tab-moves', command: 'move-group', argument: {
    groupId, index, options, expectedRevision: client.getSnapshot().model.revision,
  } }) as { acceptedRevision?: unknown; acceptedLayoutRevision?: unknown } | null
  if (!result || !Number.isSafeInteger(result.acceptedRevision) || Number(result.acceptedRevision) < 0
    || !Number.isSafeInteger(result.acceptedLayoutRevision) || Number(result.acceptedLayoutRevision) < 0) throw Error('Invalid main-owned group move receipt')
}

/** Split adapters pass intent plus captured fences, never a replacement layout. */
export async function executeMainWindowSplit(command: 'show' | 'split' | 'drop' | 'open' | 'open-picker' | 'open-url' | 'move' | 'separate',
  argument: { tabId?: number | null; expectedRevision?: number; expectedLayoutRevision?: number; [key: string]: unknown }): Promise<unknown> {
  const client = getMainWindowClient(), model = client.getSnapshot().model
  return client.execute({ type: 'capability', capability: 'splits', command, argument: {
    ...argument, tabId: argument.tabId ?? model.activeTabId,
    expectedRevision: argument.expectedRevision ?? model.revision,
    expectedLayoutRevision: argument.expectedLayoutRevision ?? model.layoutRevision,
  } })
}

/** Presentation adapters send intent; group policy and ordering stay on main. */
export async function editMainWindowGroup(groupId: string,
  edit: { command: 'set-pinned'; pinned: boolean } | { command: 'ungroup' }): Promise<void> {
  const client = getMainWindowClient()
  await client.execute({ type: 'capability', capability: 'tab-groups', command: edit.command,
    argument: { groupId, expectedRevision: client.getSnapshot().model.revision,
      ...(edit.command === 'set-pinned' ? { pinned: edit.pinned } : {}) } })
}

export async function ungroupMainWindowTab(tabId: number): Promise<{ clearedEditingGroupId: string | null }> {
  const current = getMainWindowClient()
  const result = await current.execute({ type: 'capability', capability: 'tab-groups', command: 'ungroup-tab',
    argument: { tabId } }) as { clearedEditingGroupId?: unknown } | null
  if (!result || result.clearedEditingGroupId !== null && typeof result.clearedEditingGroupId !== 'string') {
    throw Error('Invalid main ungroup receipt')
  }
  return { clearedEditingGroupId: result.clearedEditingGroupId }
}

export async function joinMainWindowGroup(tabId: number, groupId: string, tabIndex?: number, options?: { pinned?: boolean }) {
  const current = getMainWindowClient()
  const result = await current.execute({ type: 'capability', capability: 'tab-groups', command: 'join', argument: {
    tabId, groupId, ...(tabIndex === undefined ? {} : { tabIndex, expectedRevision: current.getSnapshot().model.revision }),
    ...(options?.pinned === undefined ? {} : { pinned: options.pinned }),
  } }) as { tabId?: unknown; groupId?: unknown; accepted?: unknown; clearedEditingGroupId?: unknown } | null
  if (!result || result.tabId !== tabId || result.accepted !== true || typeof result.groupId !== 'string'
    || result.clearedEditingGroupId !== null && typeof result.clearedEditingGroupId !== 'string') throw Error('Invalid main-owned group membership receipt')
  return { clearedEditingGroupId: result.clearedEditingGroupId as string | null }
}

/** Main resolves aliases, workspace identity and durable/native partial results.
 * A rejected rename never falls through to renderer workspace mutations. */
export async function renameMainWindowGroup(groupId: string, name: string): Promise<{ warning?: string }> {
  const current = getMainWindowClient()
  const result = await current.execute({ type: 'capability', capability: 'tab-groups', command: 'rename',
    argument: { groupId, name, expectedRevision: current.getSnapshot().model.revision } }) as {
      groupId?: unknown; worktreeRenamed?: unknown; nativeCommitted?: unknown; warning?: unknown
    } | null
  if (!result || typeof result.groupId !== 'string' || !result.groupId
    || result.worktreeRenamed !== undefined && (result.worktreeRenamed !== true || typeof result.nativeCommitted !== 'boolean')
    || result.worktreeRenamed === undefined && result.nativeCommitted !== undefined
    || result.warning !== undefined && (typeof result.warning !== 'string' || !result.warning)
    || result.nativeCommitted === false && typeof result.warning !== 'string') throw Error('Invalid main group rename receipt')
  return typeof result.warning === 'string' ? { warning: result.warning } : {}
}

/** UI aliases identify a native group; membership and close targets stay native. */
export async function closeMainWindowGroupPeers(groupId: string, mode: 'other' | 'right' | 'members'): Promise<void> {
  const client = getMainWindowClient()
  const groups = client.getSnapshot().model.groups.filter(group => {
    if (groupId === `native-${group.id}`) return true
    try {
      const metadata = JSON.parse(group.metadataJson ?? '{}')
      return groupId === (metadata?.radius?.group?.id ?? metadata?.electronPersistentTabGroup?.id)
    } catch { return false }
  })
  if (groups.length !== 1) throw Error('The native group is no longer uniquely owned by this window')
  await client.execute({ type: mode === 'members' ? 'close-group' : mode === 'other' ? 'close-outside-group' : 'close-right-of-group', groupId: groups[0].id })
}

/** "Close other tabs" / "close tabs to the right" in a managed window: main
 * picks the targets and the survivor, so the renderer sends only the intent. */
export async function closeMainWindowTabPeers(tabId: number, mode: 'other' | 'right'): Promise<void> {
  await getMainWindowClient().execute({ type: mode === 'other' ? 'close-other' : 'close-right', tabId })
}

/** Close the active tab of a managed window without naming it: a renderer-chosen
 * id can be stale under races. `onClosed` runs only when main closed a tab.
 * Never throws; a failure counts as not closed. */
export async function closeMainWindowActiveTab(onClosed: () => void): Promise<boolean> {
  try {
    const result = await getMainWindowClient().execute({ type: 'close-active' }) as { closed?: unknown } | null
    if (typeof result?.closed !== 'boolean') throw Error('Invalid main-owned close receipt')
    if (result.closed) onClosed()
    return result.closed
  } catch (error) {
    console.warn('[browser-shell] failed to close active native tab', error)
    return false
  }
}

/** Close policy, successor selection and undo capture belong to main. Neither
 * renderer adapter may fall back to its close lifecycle or stage a snapshot. */
export async function closeMainWindowTab(tabId: number): Promise<{ closed: boolean; reason?: string }> {
  const result = await getMainWindowClient().execute({ type: 'close', tabId }) as { closed?: unknown; reason?: unknown } | null
  if (typeof result?.closed !== 'boolean'
    || result.reason !== undefined && typeof result.reason !== 'string') throw Error('Invalid main-owned close receipt')
  return { closed: result.closed, ...(typeof result.reason === 'string' ? { reason: result.reason } : {}) }
}

export async function closeMainWindowTabs(tabIds: readonly number[],
  options: { expectedRevision?: number; nextActiveTabId?: number } = {}): Promise<BrowserWindowCloseBatchResult> {
  if (options.nextActiveTabId !== undefined) throw Error('Managed close successor belongs to the native model')
  const result = await getMainWindowClient().execute({ type: 'close-tabs', tabIds: [...tabIds],
    ...(options.expectedRevision === undefined ? {} : { expectedRevision: options.expectedRevision }) }) as BrowserWindowCloseBatchResult | null
  if (!result || !Array.isArray(result.closedTabIds) || !Array.isArray(result.blockedTabIds)
    || !Array.isArray(result.ids) || !Number.isSafeInteger(result.acceptedRevision)
    || !Number.isSafeInteger(result.acceptedLayoutRevision) || !result.results) throw Error('Invalid main-owned batch close receipt')
  return result
}

export async function closeMainWindowCell(tabId: number, cellId: string): Promise<{ closed: boolean; reason?: string }> {
  const result = await getMainWindowClient().execute({ type: 'close-cell', tabId, cellId }) as BrowserWindowCloseBatchResult | null
  const receipt = result?.results?.[tabId]
  if (!receipt || typeof receipt.closed !== 'boolean'
    || !Array.isArray(result?.closedTabIds) || !Array.isArray(result?.blockedTabIds)
    || receipt.closed !== result.closedTabIds.includes(tabId)
    || receipt.closed === result.blockedTabIds.includes(tabId)) throw Error('Invalid main split-cell close receipt')
  return { closed: receipt.closed, ...(receipt.reason === undefined ? {} : { reason: receipt.reason }) }
}

/** Owned by the renderer window entry, never by a mounted UI component. */
export function startWindowSession(): Promise<NativeWindowSession> {
  if (session) return Promise.resolve(session)
  starting ??= attachWindowSession()
  return starting
}

async function attachWindowSession(): Promise<NativeWindowSession> {
  if (!window.webContents) throw new Error('The Electron browser runtime is unavailable')
  const native = window.webContents
  client = new WindowSessionClient(window.browserShell.windowSession)
  try { mainOwned = await client.start() }
  catch (error) { client.dispose(); client = null; throw error }
  const connected = client
  // Compatibility handles are projections of the asynchronous main snapshot.
  // Never attach the legacy synchronous snapshot stream in a managed window.
  let projectedRevision = -1
  let projected: BrowserShellElectronWebContentsCurrentWindowSnapshot
  const created = new NativeWindowSession(native, undefined, mainOwned ? {
    subscribe: listener => connected.subscribe(listener),
    getSnapshot() {
      const current = connected.getSnapshot()
      if (current.revision !== projectedRevision) {
        if (typeof native.projectCurrentWindowSnapshot !== 'function') {
          throw Error('The Electron fork must provide projectCurrentWindowSnapshot()')
        }
        projected = native.projectCurrentWindowSnapshot(current.model)
        projectedRevision = current.revision
      }
      return projected
    },
  } : undefined)
  // Do not adopt native handles merely because a document loaded. Handle
  // adoption belongs to the optional Radius content adapter, not this client.
  if (!mainOwned) created.start()
  session = created
  window.addEventListener('unload', () => { created.dispose(); client?.dispose() }, { once: true })
  return created
}

export function getWindowSession(): NativeWindowSession {
  if (!session) throw new Error('The window entry must start the browser session before attaching adapters')
  session.start()
  return session
}
