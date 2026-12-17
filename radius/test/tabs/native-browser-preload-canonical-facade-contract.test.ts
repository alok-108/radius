import assert from 'node:assert/strict'
import test from 'node:test'

import { runNativeBrowserCurrentWindowOperation } from '../../src/preload/lib/native-browser-current-window.ts'

type Handle = { id: number; setHighlighted: (highlighted: boolean) => boolean }

function pageWorld() {
  const calls: unknown[][] = []
  const states = [
    { id: 1, browserTabId: 1001, browserWindowId: 9, groupId: 40, highlighted: true },
    { id: 2, browserTabId: 1002, browserWindowId: 9, groupId: 40 },
    { id: 3, browserTabId: 1003, browserWindowId: 9 },
  ]
  const groups = [{ id: 40, groupId: 40, windowId: 9, collapsed: false, color: 'grey', title: 'Research', shared: false }]
  const handles = new Map<number, Handle>()
  const handle = (id: number): Handle => {
    if (!handles.has(id)) {
      handles.set(id, { id, setHighlighted: (highlighted) => { calls.push(['setHighlighted', id, highlighted]); return true } })
    }
    return handles.get(id)!
  }
  const namespace = {
    getCurrentWindowSnapshot: () => ({ ids: states.map(state => state.id), states: states.map(state => ({ ...state })), groups }),
    fromId: (id: number) => (states.some(state => state.id === id) ? handle(id) : null),
    setTabPinned: (tab: Handle, pinned: boolean) => { calls.push(['setTabPinned', tab.id, pinned]); return true },
    moveTabs: (tabs: Handle[], options: unknown) => { calls.push(['moveTabs', tabs.map(tab => tab.id), options]) },
    closeTabs: async (tabs: Handle[], options: unknown) => {
      calls.push(['closeTabs', tabs.map(tab => tab.id), options])
      return { closedTabIds: tabs.map(tab => tab.id), blockedTabIds: [] }
    },
    duplicateTab: (source: Handle) => { calls.push(['duplicateTab', source.id]); return { id: 3, browserTabId: 1003 } },
    updateTabGroup: (groupId: number, properties: unknown) => { calls.push(['updateTabGroup', groupId, properties]); return groups[0] },
    moveTabGroup: (groupId: number, index: number) => { calls.push(['moveTabGroup', groupId, index]); return groups[0] },
  }
  return { calls, window: { webContents: namespace } }
}

async function inPageWorld<T>(window: unknown, run: () => T | Promise<T>): Promise<T> {
  const previous = (globalThis as { window?: unknown }).window
  Object.defineProperty(globalThis, 'window', { configurable: true, value: window })
  try {
    return await run()
  } finally {
    if (previous === undefined) Reflect.deleteProperty(globalThis, 'window')
    else Object.defineProperty(globalThis, 'window', { configurable: true, value: previous })
  }
}

test('current-window tab operations fail without the page-world webContents namespace', async () => {
  await inPageWorld({}, () => {
    assert.throws(
      () => runNativeBrowserCurrentWindowOperation('getTabsSnapshot', undefined),
      /nativeBrowser current-window tabs require page-world window\.webContents/,
    )
  })
})

test('each current-window tab operation becomes one webContents namespace call on the resolved handle', async () => {
  const page = pageWorld()
  await inPageWorld(page.window, async () => {
    const run = runNativeBrowserCurrentWindowOperation as (operation: string, request: unknown) => unknown

    assert.equal((run('setActive', { tabId: 1002 }) as { webContentsId: number }).webContentsId, 2)
    assert.equal((run('setPinned', { tabId: 1002, value: true }) as { id: number }).id, 1002)
    run('move', { tabId: 1003, index: 0 })
    assert.equal(await run('close', { tabId: 1001 }), true)
    assert.equal((run('duplicate', { tabId: 1001 }) as { id: number }).id, 1003)
    assert.deepEqual((run('updateGroup', { groupId: 40, title: 'Reading', collapsed: true }) as { tabIds: number[] }).tabIds, [1001, 1002])
    assert.equal((run('moveGroup', { groupId: 40, index: 2 }) as { id: number }).id, 40)

    assert.throws(() => run('move', { tabId: 1003 }), /nativeBrowser\.move requires a numeric index/)
    assert.throws(() => run('activate', { tabId: 1001 }), /Unsupported nativeBrowser current-window operation: activate/)
  })

  assert.deepEqual(page.calls, [
    ['setHighlighted', 2, true],
    ['setTabPinned', 2, true],
    ['moveTabs', [3], { placement: { index: 0 } }],
    ['closeTabs', [1], {
      chromePhase: 'fast-if-no-beforeunload',
      snapshotMode: 'full',
      cause: { source: 'radius', label: 'browserShell.nativeBrowser.close' },
    }],
    ['duplicateTab', 1],
    ['updateTabGroup', 40, { title: 'Reading', collapsed: true }],
    ['moveTabGroup', 40, 2],
  ])
})
