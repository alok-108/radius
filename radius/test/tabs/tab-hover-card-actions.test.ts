import assert from 'node:assert/strict'
import test from 'node:test'

import {
  addBookmarkToFolder,
  applySplitWithTabMenuResponse,
  buildSplitWithTabMenuCommands,
  buildSplitWithTabMenuEntries,
  dispatchTabHoverCardAction,
  HOVER_CARD_SPLIT_BUTTON_ID,
  isSplitHoverCardButtonId,
  LEGACY_HOVER_CARD_SPLIT_BUTTON_ID,
  listBookmarkFoldersForTab,
  ROOT_BOOKMARKS_BAR_ID,
  shouldDirectSplitOpenNewTab,
  splitTabIdsForSourceTab,
  toggleBookmarkForTab,
  type HoverCardActionDispatcher,
  type HoverCardActionTab,
  type HoverCardBookmarksHost,
} from '../../src/renderer/features/tabs/lib/tab-hover-card-actions.ts'

function createDispatcher(
  tabs: HoverCardActionTab[],
  host: HoverCardBookmarksHost | null = null,
) {
  const calls: unknown[][] = []
  const dispatcher: HoverCardActionDispatcher = {
    clearSplitMenuTimer: () => calls.push(['clearSplitMenuTimer']),
    getTabs: () => tabs,
    getTabSlots: () => [
      {
        slotId: 'slot-1',
        leaves: tabs.map((tab) => ({ tabId: tab.tabId })),
      },
    ],
    getWebContentsById: (tabId) => {
      calls.push(['getWebContentsById', tabId])
      return host
    },
    hideOpenSplitMenu: () => calls.push(['hideOpenSplitMenu']),
    scheduleSplitMenu: (event) => calls.push(['scheduleSplitMenu', event.buttonId, event.tabId]),
    setActiveTab: async (tabId) => {
      calls.push(['setActiveTab', tabId])
    },
    setTabPinned: (tabId, pinned) => calls.push(['setTabPinned', tabId, pinned]),
    splitSourceWithActiveTab: async (sourceTabId) => {
      calls.push(['splitSourceWithActiveTab', sourceTabId])
    },
    splitSourceWithNewTab: async (sourceTabId) => {
      calls.push(['splitSourceWithNewTab', sourceTabId])
    },
  }
  return { calls, dispatcher }
}

test('the canonical and legacy button ids both identify the split button', () => {
  assert.equal(isSplitHoverCardButtonId(HOVER_CARD_SPLIT_BUTTON_ID), true)
  assert.equal(isSplitHoverCardButtonId(LEGACY_HOVER_CARD_SPLIT_BUTTON_ID), true)
  assert.equal(isSplitHoverCardButtonId('pin'), false)
})

test('pin action toggles pinned state for pinned and unpinned tabs', async () => {
  const unpinned = createDispatcher([{ tabId: 1, url: 'https://example.com', pinned: false }])
  await dispatchTabHoverCardAction(
    { action: 'click', buttonId: 'pin', tabId: 1 },
    unpinned.dispatcher,
  )
  assert.deepEqual(unpinned.calls, [['setTabPinned', 1, true]])

  const pinned = createDispatcher([{ tabId: 1, url: 'https://example.com', pinned: true }])
  await dispatchTabHoverCardAction(
    { action: 'click', buttonId: 'pin', tabId: 1 },
    pinned.dispatcher,
  )
  assert.deepEqual(pinned.calls, [['setTabPinned', 1, false]])
})

test('bookmark action creates a bookmark when the exact URL is absent', async () => {
  const calls: unknown[][] = []
  const host: HoverCardBookmarksHost = {
    bookmarks: {
      search: async (query) => {
        calls.push(['search', query])
        return []
      },
      create: async (details) => {
        calls.push(['create', details])
        return { id: 'created', url: details.url }
      },
      remove: async (id) => {
        calls.push(['remove', id])
      },
    },
  }

  const tab = { tabId: 1, title: 'Example', url: 'https://example.com/' }
  await dispatchTabHoverCardAction(
    { action: 'click', buttonId: 'bookmark', tabId: 1 },
    createDispatcher([tab], host).dispatcher,
  )

  assert.deepEqual(calls, [
    ['search', 'https://example.com/'],
    [
      'create',
      {
        parentId: ROOT_BOOKMARKS_BAR_ID,
        title: 'Example',
        url: 'https://example.com/',
      },
    ],
  ])
})

test('bookmark action removes exact URL matches when already bookmarked', async () => {
  const calls: unknown[][] = []
  const host: HoverCardBookmarksHost = {
    bookmarks: {
      search: async (query) => {
        calls.push(['search', query])
        return [
          { id: 'inexact', url: 'https://example.com/other' },
          { id: 'exact-a', url: 'https://example.com/' },
          { id: 'exact-b', url: 'https://example.com/' },
        ]
      },
      create: async (details) => {
        calls.push(['create', details])
        return { id: 'created', url: details.url }
      },
      remove: async (id) => {
        calls.push(['remove', id])
      },
    },
  }

  await toggleBookmarkForTab(host, {
    tabId: 1,
    title: 'Example',
    url: 'https://example.com/',
  })

  assert.deepEqual(calls, [
    ['search', 'https://example.com/'],
    ['remove', 'exact-a'],
    ['remove', 'exact-b'],
  ])
})

test('tab context bookmark helpers list folders and move an existing bookmark', async () => {
  const calls: unknown[][] = []
  const host: HoverCardBookmarksHost = {
    bookmarks: {
      search: async () => [{
        id: 'bookmark',
        parentId: ROOT_BOOKMARKS_BAR_ID,
        url: 'https://example.com/',
      }],
      getTree: async () => [{
        id: '0',
        children: [
          {
            id: ROOT_BOOKMARKS_BAR_ID,
            title: 'Bookmarks bar',
            children: [{
              id: 'design',
              title: 'Design',
              children: [{ id: 'research', title: 'Research' }],
            }],
          },
          { id: '2', title: 'Other bookmarks' },
        ],
      }],
      create: async (details) => ({ id: 'created', ...details }),
      move: async (id, destination) => {
        calls.push(['move', id, destination])
        return { id }
      },
      remove: async () => undefined,
    },
  }

  assert.deepEqual(await listBookmarkFoldersForTab(host), [
    { id: ROOT_BOOKMARKS_BAR_ID, name: 'Bookmarks Bar' },
    { id: 'design', name: 'Bookmarks Bar / Design' },
    { id: 'research', name: 'Bookmarks Bar / Design / Research' },
    { id: '2', name: 'Other Bookmarks' },
  ])
  await addBookmarkToFolder(host, {
    tabId: 1,
    title: 'Example',
    url: 'https://example.com/',
  }, 'design')
  assert.deepEqual(calls, [['move', 'bookmark', { parentId: 'design' }]])
})

test('split click routes canonical and legacy ids to the active-tab split action', async () => {
  for (const buttonId of [HOVER_CARD_SPLIT_BUTTON_ID, LEGACY_HOVER_CARD_SPLIT_BUTTON_ID]) {
    const { calls, dispatcher } = createDispatcher([{ tabId: 1, url: 'https://example.com/' }])
    await dispatchTabHoverCardAction({ action: 'click', buttonId, tabId: 1 }, dispatcher)
    assert.deepEqual(calls, [
      ['clearSplitMenuTimer'],
      ['hideOpenSplitMenu'],
      ['splitSourceWithActiveTab', 1],
    ])
  }
})

test('direct split click opens a new tab when the source is already in the active slot', () => {
  assert.equal(
    shouldDirectSplitOpenNewTab(
      1,
      [
        {
          active: true,
          slotId: 'active-split',
          leaves: [{ tabId: 1 }, { tabId: 2 }],
        },
      ],
      2,
    ),
    true,
  )
  assert.equal(
    shouldDirectSplitOpenNewTab(
      1,
      [
        {
          active: false,
          slotId: 'background-split',
          leaves: [{ tabId: 1 }, { tabId: 2 }],
        },
        {
          active: true,
          slotId: 'active-single',
          leaves: [{ tabId: 3 }],
        },
      ],
      3,
    ),
    false,
  )
  assert.equal(shouldDirectSplitOpenNewTab(1, [], 1), true)
  assert.equal(shouldDirectSplitOpenNewTab(1, [], 2), false)
})

test('split hover schedules and clears the split-with-tab menu', async () => {
  const { calls, dispatcher } = createDispatcher([{ tabId: 1, url: 'https://example.com/' }])

  await dispatchTabHoverCardAction(
    { action: 'hover-enter', buttonId: HOVER_CARD_SPLIT_BUTTON_ID, tabId: 1 },
    dispatcher,
  )
  await dispatchTabHoverCardAction(
    { action: 'hover-leave', buttonId: HOVER_CARD_SPLIT_BUTTON_ID, tabId: 1 },
    dispatcher,
  )

  assert.deepEqual(calls, [
    ['scheduleSplitMenu', HOVER_CARD_SPLIT_BUTTON_ID, 1],
    ['clearSplitMenuTimer'],
  ])
})

test('split menu response applies every structural split command', async () => {
  const calls: unknown[][] = []
  const handlers = {
    splitSourceWithExistingTab: async (sourceTabId: number, selectedTabId: number) => {
      calls.push(['existing', sourceTabId, selectedTabId])
    },
    splitSourceWithNewTab: async (sourceTabId: number) => {
      calls.push(['new', sourceTabId])
    },
    addSplit: async (sourceTabId: number, direction: 'left' | 'right') => {
      calls.push(['add', sourceTabId, direction])
    },
    moveSplit: async (sourceTabId: number, direction: 'left' | 'right') => {
      calls.push(['move', sourceTabId, direction])
    },
    separateSplit: async (sourceTabId: number) => {
      calls.push(['separate', sourceTabId])
    },
  }

  await applySplitWithTabMenuResponse({ action: 'select', tabId: 2 }, 1, handlers)
  await applySplitWithTabMenuResponse({ action: 'new-tab', tabId: null }, 1, handlers)
  await applySplitWithTabMenuResponse({ action: 'add-left-split', tabId: null }, 1, handlers)
  await applySplitWithTabMenuResponse({ action: 'add-right-split', tabId: null }, 1, handlers)
  await applySplitWithTabMenuResponse({ action: 'move-tab-left', tabId: null }, 1, handlers)
  await applySplitWithTabMenuResponse({ action: 'move-tab-right', tabId: null }, 1, handlers)
  await applySplitWithTabMenuResponse({ action: 'separate-tab-from-split', tabId: null }, 1, handlers)
  await applySplitWithTabMenuResponse({ action: 'dismiss', tabId: null }, 1, handlers)

  assert.deepEqual(calls, [
    ['existing', 1, 2],
    ['new', 1],
    ['add', 1, 'left'],
    ['add', 1, 'right'],
    ['move', 1, 'left'],
    ['move', 1, 'right'],
    ['separate', 1],
  ])
})

test('split menu commands expose only valid operations for the source layout', () => {
  assert.deepEqual(buildSplitWithTabMenuCommands(1, [1]), [
    { action: 'new-tab', label: 'New Tab', separatorBefore: false },
    { action: 'add-right-split', label: 'Add Right Split', separatorBefore: true },
    { action: 'add-left-split', label: 'Add Left Split' },
  ])
  assert.deepEqual(buildSplitWithTabMenuCommands(2, [1, 2, 3]), [
    { action: 'move-tab-left', label: 'Move Left', enabled: true },
    { action: 'move-tab-right', label: 'Move Right', enabled: true },
    { action: 'new-tab', label: 'New Tab', separatorBefore: true },
    { action: 'add-right-split', label: 'Add Right Split', separatorBefore: true },
    { action: 'add-left-split', label: 'Add Left Split' },
    {
      action: 'separate-tab-from-split',
      label: 'Separate Tab from Split',
      separatorBefore: true,
    },
  ])
})

test('split menu entries exclude the source tab and preserve cached favicons', () => {
  const entries = buildSplitWithTabMenuEntries(
    1,
    [
      { tabId: 1, title: 'Source', url: 'https://source.test/', favicons: ['source.png'] },
      { tabId: 2, title: 'Target', url: 'https://target.test/', favicons: ['target.png'] },
    ],
    (favicon) => favicon === 'target.png' ? 'data:image/png;base64,target' : null,
  )

  assert.deepEqual(entries, [
    {
      tabId: 2,
      title: 'Target',
      url: 'https://target.test/',
      faviconDataUri: 'data:image/png;base64,target',
      active: false,
    },
  ])
})

test('split menu entries exclude every tab already in the source split', () => {
  const excluded = splitTabIdsForSourceTab(2, [
    {
      leaves: [
        { tabId: 1 },
      ],
    },
    {
      leaves: [
        { tabId: 2 },
        { tabId: 3 },
        { tabId: 4 },
      ],
    },
  ])
  const entries = buildSplitWithTabMenuEntries(
    2,
    [
      { tabId: 1, title: 'Outside', url: 'https://outside.test/' },
      { tabId: 2, title: 'Source', url: 'https://source.test/' },
      { tabId: 3, title: 'Sibling A', url: 'https://a.test/' },
      { tabId: 4, title: 'Sibling B', url: 'https://b.test/' },
    ],
    () => null,
    excluded,
  )

  assert.deepEqual(entries.map((entry) => entry.tabId), [1])
})
