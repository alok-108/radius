import assert from 'node:assert/strict'
import test from 'node:test'
import { invoke, resetElectron } from '../helpers/electron.ts'
import {
  EXTENSION_ACTIONS_CHANGED_EVENT,
  EXTENSION_ACTIONS_SET_PINNED_CHANNEL,
} from '../../src/shared/browser-extensions/action-contracts.ts'
import type { ExtensionActionHandlersDeps } from '../../src/main/features/browser-extensions/extension-actions.ts'
import type { BrowserExtensionImportDeps } from '../../src/main/features/profiles/import/browser-extension-import.ts'

// Dynamic, so the stand-in is in place before the modules load.
const { normalizeAction } = await import('../../src/main/features/browser-extensions/lib/action-normalization.ts')
const { registerExtensionActionHandlers } = await import('../../src/main/features/browser-extensions/extension-actions.ts')
const { importBrowserExtensionsToProfile } = await import('../../src/main/features/profiles/import/browser-extension-import.ts')

const partition = 'persist:work'

// Registers the real extension action handlers over a fake profile session.
function actionHandlers(extensions: Record<string, unknown>) {
  const listeners = new Map<string, (...args: unknown[]) => void>()
  const announced: Array<{ channel: string; payload: unknown }> = []
  const window = {
    isDestroyed: () => false,
    webContents: { send: (channel: string, payload: unknown) => { announced.push({ channel, payload }) } },
  }
  const partitions: string[] = []
  const deps = {
    sessionFromPartition: (requested: string) => {
      partitions.push(requested)
      return { extensions: { ...extensions, on: (name: string, listener: (...args: unknown[]) => void) => { listeners.set(name, listener) } } }
    },
  } as unknown as ExtensionActionHandlersDeps
  resetElectron()
  registerExtensionActionHandlers({
    resolvePartitionForWindow: () => partition,
    listProfilePartitions: () => [{ profileId: 'work', partition }],
    getWindowsForProfile: profileId => (profileId === 'work' ? [window] : []) as never,
  }, deps)
  return { announced, listeners, partitions }
}

test('extension actions report Chromium pinning state and toolbar order', async () => {
  const pinned = await normalizeAction({ extensionId: 'abc', pinned: true, toolbarOrder: 2.7 }, new Map())
  assert.equal(pinned?.pinned, true)
  assert.equal(pinned?.toolbarOrder, 2)
  for (const value of [undefined, false, 'true', 1]) {
    const action = await normalizeAction({ extensionId: 'abc', pinned: value, toolbarOrder: 'first' }, new Map())
    assert.equal(action?.pinned, false, String(value))
    assert.equal(action?.toolbarOrder, 0)
  }
})

test('pinning an extension action writes the pin to the profile session', async () => {
  const writes: unknown[][] = []
  let accept = true
  const h = actionHandlers({ setActionPinned: (...args: unknown[]) => { writes.push(args); return accept } })
  assert.deepEqual(await invoke(EXTENSION_ACTIONS_SET_PINNED_CHANNEL, { extensionId: ' abc ', pinned: true }), { success: true })
  assert.deepEqual(await invoke(EXTENSION_ACTIONS_SET_PINNED_CHANNEL, { extensionId: 'abc', pinned: 'yes' }), { success: true })
  assert.deepEqual(writes, [['abc', true], ['abc', false]])
  assert.equal(h.partitions.at(-1), partition)

  accept = false
  assert.deepEqual(await invoke(EXTENSION_ACTIONS_SET_PINNED_CHANNEL, { extensionId: 'abc', pinned: true }),
    { success: false, error: 'Extension action pinning was rejected.' })
  assert.deepEqual(await invoke(EXTENSION_ACTIONS_SET_PINNED_CHANNEL, { extensionId: '  ', pinned: true }),
    { success: false, error: 'Extension id is required.' })
  assert.equal(writes.length, 3)
})

test('pinning fails with a reason when the session cannot pin or throws', async () => {
  actionHandlers({})
  assert.deepEqual(await invoke(EXTENSION_ACTIONS_SET_PINNED_CHANNEL, { extensionId: 'abc', pinned: true }),
    { success: false, error: 'Extension action pinning is not available for this profile.' })
  actionHandlers({ setActionPinned: () => { throw new Error('prefs are read-only') } })
  assert.deepEqual(await invoke(EXTENSION_ACTIONS_SET_PINNED_CHANNEL, { extensionId: 'abc', pinned: true }),
    { success: false, error: 'prefs are read-only' })
})

test('a pinning change in the profile session is announced to the windows of that profile', () => {
  const h = actionHandlers({})
  h.listeners.get('extension-action-preferences-updated')!({}, 'abc')
  h.listeners.get('extension-action-preferences-updated')!({}, undefined)
  assert.deepEqual(h.announced, [
    { channel: EXTENSION_ACTIONS_CHANGED_EVENT, payload: { reason: 'preferences-updated', profileId: 'work', extensionId: 'abc' } },
    { channel: EXTENSION_ACTIONS_CHANGED_EVENT, payload: { reason: 'preferences-updated', profileId: 'work' } },
  ])
})

test('browser imports mirror source pinning and pin extensions with unknown state', async (t) => {
  const pins: unknown[][] = []
  const warnings = t.mock.method(console, 'warn', () => {})
  const installation = (id: string, pinnedInSource: boolean | null) => ({ id, name: id, path: `/source/${id}`, versionDirectory: '1.0_0', pinnedInSource })
  const deps = {
    discoverChromiumExtensions: () => [
      installation('pinned', true), installation('unpinned', false), installation('unknown', null), installation('unpinnable', true),
    ],
    downloadStoreExtension: async (item: { id: string }) => `/store/${item.id}`,
    loadExtensionIntoSession: async (_profileId: string, _session: unknown, options: { path: string }) => ({ id: options.path.split('/').at(-1) }),
    sessionFromPartition: () => ({ extensions: {
      getExtension: () => null,
      setActionPinned: (id: string, pinned: boolean) => {
        if (id === 'unpinnable') throw new Error('prefs are read-only')
        pins.push([id, pinned])
        return true
      },
    } }),
  } as unknown as BrowserExtensionImportDeps
  const result = await importBrowserExtensionsToProfile({
    sourceBrowser: 'chrome', sourceProfilePath: '/source', profile: { id: 'work', partition } as never,
  }, deps)
  assert.deepEqual(pins, [['pinned', true], ['unpinned', false], ['unknown', true]])
  assert.equal(result.importedCount, 4, 'a pin that fails does not fail the import')
  assert.deepEqual(result.warnings, [])
  assert.equal(warnings.mock.callCount(), 1)
})
