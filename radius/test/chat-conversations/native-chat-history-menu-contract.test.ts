import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { MenuItemConstructorOptions } from 'electron'
import '../helpers/electron.ts'
import type { ApplicationMenuCollaborators, ApplicationMenuDeps } from '../../src/main/lib/application-menu'
import type { BrowserShellChatConversationIndexEntry } from '../../src/shared/chat/history-contracts'
import type { BrowserShellUpdateState } from '../../src/shared/updates/contracts'

// Dynamic, so the Electron stand-in is in place before the module loads.
const { buildApplicationMenuTemplate } = await import('../../src/main/lib/application-menu.ts')

function source(path: string): string {
  return readFileSync(join(process.cwd(), path), 'utf8')
}

const PRELOAD_SOURCE = source('src/preload/lib/browser-shell.ts')
const CHAT_TAB_ROUTING_SOURCE = source(
  'src/renderer/features/tabs/runtime/renderer-chat-tab-routing-service.ts',
)
const CHAT_HOST_SOURCE = source('src/renderer/features/chat/host/browser-shell-chat-host.tsx')
const CHAT_HOST_STORE_SOURCE = source('src/renderer/features/chat/host/renderer-chat-host-store.ts')
const CHAT_INDEX_SYNC_SOURCE = source('src/renderer/features/chat/host/chat-conversation-index-sync.ts')
const HISTORY_CONTRACTS_SOURCE = source('src/shared/chat/history-contracts.ts')

function chatEntry(
  id: string,
  createdAt: Date,
  updatedAt: Date = createdAt,
  extra: Partial<BrowserShellChatConversationIndexEntry> = {},
): BrowserShellChatConversationIndexEntry {
  return {
    conversationId: id,
    sessionId: `session-${id}`,
    scopeId: 'scope-1',
    persistenceRootPath: '/tmp/radius-chats',
    label: `Chat ${id}`,
    createdAt: createdAt.getTime(),
    updatedAt: updatedAt.getTime(),
    lastUsedAt: updatedAt.getTime(),
    workspaceKind: 'no-project',
    ...extra,
  }
}

function buildHistoryMenu(
  recentChats: BrowserShellChatConversationIndexEntry[] | undefined,
  opened: string[],
): MenuItemConstructorOptions[] {
  const deps: ApplicationMenuDeps = {
    createWindow: () => {},
    createPrivateWindow: () => {},
    openSettings: () => {},
    getUpdateState: () => ({ status: 'idle' }) as BrowserShellUpdateState,
    runUpdateAction: () => {},
    openProfileWindow: () => {},
    createSpace: () => {},
    setDefaultBrowser: () => {},
    keepInDock: () => {},
    isDefaultBrowser: () => false,
    listProfiles: () => [],
    getFocusedProfileId: () => null,
    ...(recentChats
      ? {
          listRecentChats: () => recentChats,
          openRecentChat: (entry: BrowserShellChatConversationIndexEntry) => {
            opened.push(entry.conversationId)
          },
        }
      : {}),
  }
  const template = buildApplicationMenuTemplate(deps, {
    platform: 'darwin',
    isPackaged: false,
    appName: 'Radius',
    showReplayMenu: false,
    shortcutSnapshot: [],
    collaborators: {
      Menu: {} as ApplicationMenuCollaborators['Menu'],
      getEffectiveShortcutEntries: () => [],
      runBrowserShortcut: () => {},
    },
  })
  const history = template.find((item) => item.label === 'History')
  assert.ok(Array.isArray(history?.submenu), 'the History menu exists')
  return history.submenu
}

function clickItem(item: MenuItemConstructorOptions | undefined): void {
  assert.ok(item?.click, `${item?.label} is clickable`)
  item.click({} as Electron.MenuItem, undefined, {} as Electron.KeyboardEvent)
}

test('application menu exposes recent chat history from durable metadata only', () => {
  // No metadata, or nothing to open it with: a disabled placeholder.
  for (const recentChats of [undefined, []]) {
    const empty = buildHistoryMenu(recentChats, [])
    assert.deepEqual(
      empty.map((item) => [item.label, item.enabled]),
      [['Recent Chats', false], ['No Recent Chats', false]],
    )
  }

  // Five or fewer chats: no archive that would repeat them.
  const few = buildHistoryMenu([chatEntry('a', new Date(2026, 11, 16, 9))], [])
  assert.deepEqual(few.map((item) => item.label), ['Recent Chats', 'Chat a'])

  // Activity order, as the index returns it. `old` was created on Dec 14 but
  // reopened today; the archive files it under the day it was created.
  const opened: string[] = []
  const recentChats = [
    chatEntry('old', new Date(2026, 11, 14, 10), new Date(2026, 11, 17, 12), { projectLabel: 'radius' }),
    chatEntry('b', new Date(2026, 11, 16, 15)),
    chatEntry('c', new Date(2026, 11, 16, 14)),
    chatEntry('d', new Date(2026, 11, 15, 11)),
    chatEntry('e', new Date(2026, 11, 15, 10)),
    chatEntry('f', new Date(2026, 11, 14, 9)),
  ]
  const menu = buildHistoryMenu(recentChats, opened)
  assert.deepEqual(menu.map((item) => item.label ?? item.type), [
    'Recent Chats',
    'Chat old (radius)',
    'Chat b',
    'Chat c',
    'Chat d',
    'Chat e',
    'separator',
    'See More',
  ])

  const seeMore = menu.at(-1)?.submenu
  assert.ok(Array.isArray(seeMore))
  assert.deepEqual(
    seeMore.map((day) => [day.label, (day.submenu as MenuItemConstructorOptions[]).map((item) => item.label)]),
    [
      ['Wednesday, December 16, 2026', ['Chat b', 'Chat c']],
      ['Tuesday, December 15, 2026', ['Chat d', 'Chat e']],
      ['Monday, December 14, 2026', ['Chat old (radius)', 'Chat f']],
    ],
  )

  clickItem(menu[2])
  clickItem((seeMore[2].submenu as MenuItemConstructorOptions[])[1])
  assert.deepEqual(opened, ['b', 'f'])
})

test('renderer publishes chat metadata and opens native history selections', () => {
  assert.match(PRELOAD_SOURCE, /upsertChatConversations/)
  assert.match(PRELOAD_SOURCE, /onOpenChatFromHistory/)
  assert.match(PRELOAD_SOURCE, /pendingOpenChatFromHistoryRequests/)
  assert.match(CHAT_TAB_ROUTING_SOURCE, /onOpenChatFromHistory/)
  assert.match(CHAT_TAB_ROUTING_SOURCE, /openOrFocusChatTab\(\{\s*chatId:\s*historyItem\.conversationId,\s*historyItem,/)
  assert.doesNotMatch(CHAT_HOST_SOURCE, /buildChatConversationIndexEntries/)
  assert.match(CHAT_HOST_STORE_SOURCE, /buildChatConversationIndexEntries/)
  assert.match(CHAT_HOST_STORE_SOURCE, /upsertChatConversations/)
  assert.match(CHAT_INDEX_SYNC_SOURCE, /conversationHistoryByScopeId/)
  assert.match(CHAT_INDEX_SYNC_SOURCE, /persistenceRootForConversation/)
})

test('chat history contract contains durable conversation metadata channels', () => {
  assert.match(HISTORY_CONTRACTS_SOURCE, /CHAT_CONVERSATIONS_UPSERT_CHANNEL/)
  assert.match(HISTORY_CONTRACTS_SOURCE, /CHAT_CONVERSATION_OPEN_FROM_HISTORY_EVENT/)
  assert.match(HISTORY_CONTRACTS_SOURCE, /BrowserShellChatConversationIndexEntry/)
  assert.match(HISTORY_CONTRACTS_SOURCE, /persistenceRootPath:\s*string/)
  assert.match(HISTORY_CONTRACTS_SOURCE, /workspaceKind:\s*BrowserShellChatConversationWorkspaceKind/)
})
