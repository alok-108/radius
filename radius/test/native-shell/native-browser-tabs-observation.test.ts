import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { invoke, resetElectron, sent } from '../helpers/electron.ts'
import * as contracts from '../../src/shared/native-browser/contracts'
import type { NativeBrowserTabsDeps } from '../../src/main/features/native-browser/native-browser-tabs.ts'

// Dynamic, so the stand-in is in place before the module loads.
const { registerNativeBrowserTabsHandlers } = await import('../../src/main/features/native-browser/native-browser-tabs.ts')

test('legacy native tab handlers serialize only explicit reads, not unsolicited per-tab event broadcasts', async () => {
  let reads = 0, sends = 0
  let windowCreated: (window: unknown) => void = () => {}
  const tab = { id: 7, title: 'Initial', url: 'https://example.test/' }
  const window = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false,
    webContents: { send() { sends++ } },
    getBrowserTabs: () => { reads++; return [tab] },
    getBrowserSurfaceTabs: () => [], getBrowserTabGroups: () => [],
  })
  resetElectron()
  registerNativeBrowserTabsHandlers({
    getAllWindows: () => [window],
    onWindowCreated: (listener: (window: unknown) => void) => { windowCreated = listener },
    windowFromWebContents: () => window,
  } as unknown as NativeBrowserTabsDeps)
  for (let i = 0; i < 70; i++) for (const name of ['browser-tab-created', 'browser-tab-activated',
    'browser-tab-loading-changed', 'browser-tab-updated', 'browser-tab-navigated', 'browser-tabs-changed']) window.emit(name)
  assert.equal(reads, 0)
  assert.equal(sends, 0)
  assert.deepEqual(sent, [])
  const read = () => invoke(contracts.NATIVE_BROWSER_TABS_GET_SNAPSHOT_CHANNEL) as Promise<{
    tabs: { id: number; title: string }[]
  }>
  assert.equal((await read()).tabs[0].id, 7)
  tab.title = 'Updated'
  assert.equal((await read()).tabs[0].title, 'Updated', 'explicit compatibility API remains live')
  assert.equal(reads, 2)
  assert.equal(window.listenerCount('closed'), 1)
  windowCreated(window)
  assert.equal(window.listenerCount('closed'), 1, 'lifetime cleanup remains idempotent')
})
