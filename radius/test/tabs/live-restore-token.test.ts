import assert from 'node:assert/strict'
import test from 'node:test'

import {
  normalizeBrowserShellRecentlyClosedTabsSnapshot,
  normalizeBrowserShellRecentlyClosedTabGroupEntry,
  tabSessionSnapshotForRecentlyClosedTab,
  tabSessionSnapshotForRecentlyClosedTabGroup,
} from '../../src/shared/tabs/recently-closed.ts'
import { normalizeBrowserShellTabSessionSnapshot, type BrowserShellPersistedNavigationHistory } from '../../src/shared/tabs/tab-session.ts'
import { RendererRecentlyClosedService } from '../../src/renderer/features/tabs/runtime/renderer-recently-closed-service.ts'
import type { WebContentsHandle } from '../../src/renderer/features/tabs/runtime/tab-manager.ts'

test('a closed final member retains its durable group identity through the existing native group schema', () => {
  const entry = normalizeBrowserShellRecentlyClosedTabGroupEntry({
    id: 'closed', closedAt: 10, groupId: 'research', title: 'Research', color: 'blue', collapsed: true,
    tabs: [{ id: 'closed-tab', closedAt: 10, url: 'https://example.test', groupId: 'research' }],
  })
  assert.ok(entry)
  const roundTrip = normalizeBrowserShellRecentlyClosedTabGroupEntry(JSON.parse(JSON.stringify(entry)))
  assert.deepEqual(roundTrip, entry)
  const restored = tabSessionSnapshotForRecentlyClosedTabGroup(roundTrip!)
  assert.equal(restored.groups[0]?.name, 'Research')
  assert.equal(restored.groups[0]?.collapsed, true)
  assert.equal(restored.groups[0]?.color, 'blue')
  assert.equal(restored.groups[0]?.nativeGroupId, undefined)
  assert.deepEqual(restored.groups[0]?.metadata, { radius: { group: { id: 'research', name: 'Research', createdAt: 10 } } })
})

test('single-tab restore ignores a mismatched current group', () => {
  const snapshot = tabSessionSnapshotForRecentlyClosedTab({
    id: 'closed', closedAt: 1, url: 'https://example.test', groupId: 'original',
  }, { id: 'other', name: 'Wrong', collapsed: false, createdAt: 1, tabIds: [] })
  assert.deepEqual(snapshot.groups, [])
})

test('ungrouped and pinned restore snapshots do not invent a group when both ids are absent', () => {
  for (const pinned of [true, false]) {
    const session = tabSessionSnapshotForRecentlyClosedTab({
      id: 'closed', closedAt: 1, url: 'https://example.test', pinned,
    })
    assert.deepEqual(session.groups, [])
    assert.equal(session.tabs[0]?.groupId, undefined)
    assert.equal(session.tabs[0]?.pinned, pinned || undefined)
  }
})

test('tab session normalization preserves opaque live restore tokens', () => {
  const snapshot = normalizeBrowserShellTabSessionSnapshot({
    version: 3,
    tabs: [
      {
        id: 'tab-a',
        url: 'https://example.test/',
        restoreToken: 'radius-live-restore:10:token-a',
      },
      {
        id: 'tab-b',
        url: 'https://second.example/',
        restoreToken: 123,
      },
    ],
    groups: [],
    activeTabId: 'tab-a',
  })

  assert.equal(snapshot?.tabs[0]?.restoreToken, 'radius-live-restore:10:token-a')
  assert.equal(snapshot?.tabs[1]?.restoreToken, undefined)
})

test('recently closed tabs and groups carry live restore tokens into restore snapshots', () => {
  const snapshot = normalizeBrowserShellRecentlyClosedTabsSnapshot({
    version: 1,
    tabs: [
      {
        id: 'closed-tab',
        closedAt: 10,
        url: 'https://closed.example/',
        restoreToken: 'radius-live-restore:11:tab-token',
      },
    ],
    tabGroups: [
      {
        id: 'closed-group',
        closedAt: 12,
        groupId: 'group-a',
        title: 'Group A',
        tabs: [
          {
            id: 'group-tab-a',
            closedAt: 12,
            url: 'https://a.example/',
            restoreToken: 'radius-live-restore:21:group-a-token',
          },
          {
            id: 'group-tab-b',
            closedAt: 12,
            url: 'https://b.example/',
            restoreToken: 'radius-live-restore:22:group-b-token',
          },
        ],
      },
    ],
  })

  assert.equal(snapshot?.tabs[0]?.restoreToken, 'radius-live-restore:11:tab-token')
  assert.equal(snapshot?.tabGroups[0]?.tabs[0]?.restoreToken, 'radius-live-restore:21:group-a-token')
  assert.equal(snapshot?.tabGroups[0]?.tabs[1]?.restoreToken, 'radius-live-restore:22:group-b-token')

  const restoredTab = tabSessionSnapshotForRecentlyClosedTab(snapshot!.tabs[0]!)
  assert.equal(restoredTab.tabs[0]?.restoreToken, 'radius-live-restore:11:tab-token')

  const restoredGroup = tabSessionSnapshotForRecentlyClosedTabGroup(snapshot!.tabGroups[0]!)
  assert.deepEqual(
    restoredGroup.tabs.map((tab) => tab.restoreToken),
    ['radius-live-restore:21:group-a-token', 'radius-live-restore:22:group-b-token'],
  )
})

test('only restore-worthy pages get a live restore token and are stashed before close', () => {
  const service = new RendererRecentlyClosedService()
  const stashed: string[] = []
  const tab = (id: number, url: string) => ({
    id, isDestroyed: false, title: `Tab ${id}`, url,
    stashForRestore: (token: string) => { stashed.push(token); return true },
  }) as unknown as WebContentsHandle
  const navigation: { history?: BrowserShellPersistedNavigationHistory } = {}
  service.bind({}, {
    tabManager: { list: () => [], observedState: () => undefined },
    offTheRecord: false,
    getActiveTabId: () => null,
    getGroups: () => [],
    getNavigationHistory: () => navigation.history,
    getOrderedTabIds: () => [],
    isTabPinned: () => false,
    listEntries: async () => ({ version: 1, tabs: [], tabGroups: [], windows: [] }),
    recordTab: async () => {},
    recordTabGroup: async () => {},
    removeEntry: async () => {},
    restoreTabSessionSnapshot: async () => [],
    restoreWindow: async () => ({ restored: false }),
  })

  const page = tab(8, 'https://example.test/')
  const pageRequest = service.prepareTab(page, 0)
  assert.match(pageRequest?.restoreToken ?? '', /^radius-live-restore:8:/)
  service.stash(page, pageRequest)
  assert.deepEqual(stashed, [pageRequest?.restoreToken])

  for (const url of ['radius://newtab/', 'about:blank']) {
    const skipped = tab(9, url)
    const request = service.prepareTab(skipped, 0)
    assert.ok(request, url)
    assert.equal('restoreToken' in request, false, url)
    service.stash(skipped, request)
  }
  navigation.history = { activeIndex: 0, entries: [{ url: 'radius://newtab/', title: 'New Tab' }] }
  const stillOnNewtab = service.prepareTab(tab(10, 'https://example.test/'), 0)
  assert.ok(stillOnNewtab)
  assert.equal('restoreToken' in stillOnNewtab, false, 'a page whose current history entry is still the new tab page')
  assert.equal(stashed.length, 1)
})
