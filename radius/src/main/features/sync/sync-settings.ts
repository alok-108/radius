import { promises as fs } from 'node:fs'
import { dialog, session } from 'electron'
import type { NativeSettingsAction, NativeSettingsInfoRowSnapshot } from '@shared/settings/types'
import { getProfileRegistry } from '@main/features/profiles/registry/profile-registry'
import { browserSync, isBrowserSyncConfigured, type SyncRecovery } from './sync-service'
import { readSyncMap } from './sync-model'
import { portableSyncUrl } from './sync-bookmarks'

let syncSettingsActionInFlight = false

export function syncSettingsState() {
  const status = browserSync.status()
  return { signedIn: status.signedIn, configured: Boolean(status.state), enabled: status.enabled,
    busy: status.busy || syncSettingsActionInFlight, revoked: status.state?.revoked === true, error: status.error }
}

type Action = Extract<NativeSettingsAction, { type: 'browser-sync' }>
const action = (operation: Action['operation'], options: Omit<Partial<Action>, 'type' | 'operation'> = {}): Action => ({ type: 'browser-sync', operation, ...options })

export function syncSettingsRows(): NativeSettingsInfoRowSnapshot[] {
  const status = browserSync.status()
  const rows: NativeSettingsInfoRowSnapshot[] = [{ id: 'sync-heading', label: 'Encrypted Sync', kind: 'section-header' }]
  if (!isBrowserSyncConfigured()) {
    rows.push({
      id: 'sync-status',
      label: 'Browser Sync',
      value: 'Off',
      description: 'Sync is disabled in local builds without a configured Radius backend.',
      showsDescription: true,
    })
    return rows
  }
  rows.push({ id: 'sync-status', label: 'Browser Sync', value: status.busy ? 'Syncing…' : status.error ? 'Needs attention' : status.enabled ? 'On' : 'Off',
    description: status.error ? 'Your local changes are safe. View details to resume sync.' : 'Only selected profiles sync. Website logins stay local.', showsDescription: true,
    buttonLabel: status.error ? 'Details…' : undefined, actionPayload: status.error ? action('details') : undefined })
  if (!status.signedIn) { rows.push({ id: 'sync-sign-in', label: 'Sign in to sync your devices', buttonLabel: 'Sign In', actionPayload: { type: 'connect-workos-auth' } }); return rows }
  const state = status.state
  if (!state) {
    rows.push({ id: 'sync-create', label: 'First device', buttonLabel: 'Turn On Sync', actionPayload: action('create') },
      { id: 'sync-join', label: 'Already using sync?', buttonLabel: 'Already syncing on another device?', actionPayload: action('join') })
    return rows
  }
  rows.push({ id: 'sync-enabled', label: status.enabled ? 'Pause on this device' : 'Resume on this device', buttonLabel: status.enabled ? 'Turn Off on This Device' : 'Turn On Sync', actionPayload: action(state.revoked ? 'join' : status.enabled ? 'pause' : 'resume') },
    { id: 'sync-reconnect', label: 'Reconnect or recover', buttonLabel: 'Choose Recovery File…', actionPayload: action('join') },
    { id: 'sync-export', label: 'Recovery file', description: 'Keep this file private; it unlocks your sync.', showsDescription: true, buttonLabel: 'Save Recovery File…', actionPayload: action('export') },
    { id: 'sync-now', label: 'Last successful sync', value: state.engine.lastSuccess ? new Date(state.engine.lastSuccess).toLocaleString() : 'Not yet synced', buttonLabel: 'Sync Now', buttonEnabled: status.enabled && !status.busy, actionPayload: action('now') })
  for (const [category, label] of [['preferences', 'Profile preferences'], ['bookmarks', 'Bookmarks and folders'], ['tabs', 'Tabs from other devices']] as const) rows.push({
    id: `sync-category-${category}`, label, kind: 'checkbox', checkboxValue: state.categories[category],
    enabled: category !== 'bookmarks' || state.categories.bookmarks || typeof (session.defaultSession as { syncBookmarks?: unknown })?.syncBookmarks === 'function',
    description: category === 'bookmarks' && typeof (session.defaultSession as { syncBookmarks?: unknown })?.syncBookmarks !== 'function' ? 'Bookmark sync requires a newer Radius browser engine.' : undefined,
    actionPayload: action('category', { category, enabled: !state.categories[category] }),
  })
  rows.push({ id: 'sync-profiles', label: 'Profiles on This Device', kind: 'section-header' })
  const profiles = getProfileRegistry().listProfiles().filter(profile => !profile.offTheRecord)
  for (const profile of profiles) rows.push({ id: `sync-profile-${profile.id}`, label: profile.name,
    value: state.profiles[profile.id] ? 'Connected' : 'Local only', buttonLabel: state.profiles[profile.id] ? 'Disconnect' : 'Sync This Profile…',
    actionPayload: action(state.profiles[profile.id] ? 'unlink' : 'publish', { profileId: profile.id }) })
  for (const [id, doc] of Object.entries(state.engine.documents)) {
    if (!id.startsWith('profile:')) continue
    const remoteId = id.slice('profile:'.length)
    if (Object.values(state.profiles).includes(remoteId)) continue
    const values = readSyncMap(doc.map)
    rows.push({ id: `sync-remote-${remoteId}`, label: typeof values.name === 'string' ? values.name.slice(0, 200) : 'Profile from another device',
      menuOptions: [{ id: 'download', label: 'Download as New Profile', actionPayload: action('download', { remoteId }) },
        ...profiles.filter(profile => !state.profiles[profile.id]).map(profile => ({ id: profile.id, label: `Merge with ${profile.name}`, actionPayload: action('link', { profileId: profile.id, remoteId }) }))] })
  }
  rows.push({ id: 'sync-devices', label: 'Devices', kind: 'section-header' })
  for (const device of state.engine.devices.filter(device => !device.revokedAt).sort((a, b) => Number(b.id === state.engine.deviceId) - Number(a.id === state.engine.deviceId))) {
    const doc = state.engine.documents[`device:${device.id}`]
    const name = doc ? readSyncMap(doc.map).name : undefined
    rows.push({ id: `sync-device-${device.id}`, label: typeof name === 'string' ? name.slice(0, 100) : 'Radius device',
      value: device.id === state.engine.deviceId ? 'This device' : `Seen ${new Date(device.lastSeenAt).toLocaleString()}`,
      buttonLabel: 'Remove…', actionPayload: action('revoke', { deviceId: device.id }) })
  }
  if (state.categories.tabs) {
    rows.push({ id: 'sync-remote-tabs', label: 'Tabs from Other Devices', kind: 'section-header' })
    let count = 0
    for (const [id, doc] of Object.entries(state.engine.documents)) {
      if (!id.startsWith('tabs:')) continue
      const [, deviceId, remoteId] = id.split(':')
      const device = state.engine.devices.find(device => device.id === deviceId && !device.revokedAt)
      if (!device || deviceId === state.engine.deviceId || Date.now() - device.lastSeenAt > 14 * 86_400_000) continue
      const localId = Object.entries(state.profiles).find(([, remote]) => remote === remoteId)?.[0]
      if (!localId) continue
      const tabs = readSyncMap(doc.map).tabs
      if (!Array.isArray(tabs)) continue
      for (const tab of tabs) {
        if (!tab || typeof tab !== 'object' || Array.isArray(tab) || !portableSyncUrl(tab.url) || count++ >= 100) continue
        rows.push({ id: `sync-tab-${count}`, label: typeof tab.title === 'string' ? tab.title.slice(0, 200) : tab.url,
          description: tab.url, showsDescription: true, buttonLabel: 'Open', actionPayload: { type: 'open-profile-url', profileId: localId, url: tab.url } })
      }
    }
    if (!count) rows.push({ id: 'sync-no-tabs', label: 'No tabs from other connected profiles yet' })
  }
  return rows
}

const defaultDeps = { browserSync, dialog }

/** What a settings action calls outside this file. The app uses the defaults; a test passes its own. */
export type SyncSettingsActionDeps = typeof defaultDeps

async function saveRecoveryFile(recovery: SyncRecovery, { dialog }: SyncSettingsActionDeps): Promise<boolean> {
  const result = await dialog.showSaveDialog({ title: 'Save Your Radius Sync Recovery File', defaultPath: 'Radius Sync Recovery.radius-sync', filters: [{ name: 'Radius Sync Recovery', extensions: ['radius-sync'] }] })
  if (result.canceled || !result.filePath) return false
  // Never overwrite another recovery key. The file deliberately contains the
  // high-entropy secret; OS permissions and explicit user custody protect it.
  const file = await fs.open(result.filePath, 'wx', 0o600)
  try { await file.writeFile(JSON.stringify(recovery, null, 2)); await file.sync() } finally { await file.close() }
  return true
}
export async function handleSyncSettingsAction(request: Action, deps: SyncSettingsActionDeps = defaultDeps): Promise<void> {
  if (syncSettingsActionInFlight) return
  syncSettingsActionInFlight = true
  try { await performSyncSettingsAction(request, deps) } finally { syncSettingsActionInFlight = false }
}

async function performSyncSettingsAction(request: Action, deps: SyncSettingsActionDeps): Promise<void> {
  const { browserSync, dialog } = deps
  switch (request.operation) {
    case 'details':
      await dialog.showMessageBox({ type: 'info', message: 'Browser Sync', detail: browserSync.status().error ?? 'Sync is ready.' })
      return
    case 'create': {
      const confirmation = await dialog.showMessageBox({ type: 'warning', message: 'Set up encrypted browser sync?', detail: 'Save your recovery file somewhere safe. You will need it to connect another device. Radius cannot recover the data if you lose the file and all connected devices. No profiles are uploaded until you choose them.', buttons: ['Cancel', 'Save Recovery File'], defaultId: 0, cancelId: 0 })
      if (confirmation.response !== 1) return
      const recovery = await browserSync.recovery('create')
      if (await saveRecoveryFile(recovery, deps)) await browserSync.enroll('create', recovery)
      return
    }
    case 'join': {
      const selected = await dialog.showOpenDialog({ title: 'Connect Radius Sync', properties: ['openFile'], filters: [{ name: 'Radius Sync Recovery', extensions: ['radius-sync'] }] })
      if (selected.canceled || !selected.filePaths[0]) return
      const file = selected.filePaths[0]
      if ((await fs.stat(file)).size > 4096) throw new Error('Invalid recovery file')
      let recovery: SyncRecovery
      try { recovery = JSON.parse(await fs.readFile(file, 'utf8')) } catch { throw new Error('Invalid recovery file') }
      const checked = await browserSync.recovery('join', recovery)
      await browserSync.enroll('join', checked)
      return
    }
    case 'export': await saveRecoveryFile(await browserSync.exportRecovery(), deps); return
    case 'pause': await browserSync.pause(); return
    case 'resume': await browserSync.resume(); return
    case 'now': await browserSync.syncNow(); return
    case 'category': if (request.category) await browserSync.setCategory(request.category, request.enabled === true); return
    case 'publish':
    case 'link': {
      if (!request.profileId) return
      const result = await dialog.showMessageBox({ type: 'question', message: request.operation === 'link' ? 'Merge this profile with the synced profile?' : 'Sync this profile?', detail: 'Selected categories will be encrypted and synced. Existing bookmarks are merged, not replaced. Website logins, local files and private browsing are excluded.', buttons: ['Cancel', 'Connect Profile'], defaultId: 0, cancelId: 0 })
      if (result.response !== 1) return
      if (request.operation === 'link' && request.remoteId) await browserSync.linkProfile(request.profileId, request.remoteId)
      else await browserSync.publishProfile(request.profileId)
      return
    }
    case 'unlink': if (request.profileId) await browserSync.unlinkProfile(request.profileId); return
    case 'download': if (request.remoteId) await browserSync.downloadProfile(request.remoteId); return
    case 'revoke': {
      if (!request.deviceId) return
      const result = await dialog.showMessageBox({ type: 'warning', message: 'Remove this device from sync?', detail: 'It will no longer be able to sync with these device credentials. Data already downloaded remains on that device. A signed-in user with the recovery file can enroll a new installation.', buttons: ['Cancel', 'Remove Device'], defaultId: 0, cancelId: 0 })
      if (result.response === 1) await browserSync.revoke(request.deviceId)
    }
  }
}
