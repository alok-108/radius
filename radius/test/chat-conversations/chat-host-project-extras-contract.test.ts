import assert from 'node:assert/strict'
import test from 'node:test'
import {
  chatRestoreMetadataFromNativeMetadata,
  tabMetadataWithChatRestore,
} from '../../src/shared/tabs/chat-restore-metadata.ts'
import { buildAttachedWorkspaceNewtabUrl } from '../../src/shared/tabs/workspace-tab-descriptor.ts'
import { RendererChatConversationService } from '../../src/renderer/features/chat/host/renderer-chat-conversation-service.ts'
import { RendererChatContextService } from '../../src/renderer/features/chat/host/renderer-chat-context-service.ts'
import {
  createInitialBrowserShellChatHostState,
  type BrowserShellChatHostState,
} from '../../src/renderer/features/chat/host/browser-shell-chat-host-state.ts'
import { createProjectRecord } from '../../src/renderer/features/chat/lib/chat-project-domain.ts'
import type { BrowserShellTabExtras } from '../../src/renderer/features/tabs/state/tab-extras-store.ts'
import type { BrowserShellRuntimeSelection } from '../../src/shared/chat/contracts.ts'

const worktree = createProjectRecord('/repo/worktree', 'Worktree', 1, undefined, {
  kind: 'worktree', workspaceId: 'worktree-1', sourceProjectPath: '/repo',
})
const worktreeExtras = {
  projectPath: '/repo/worktree', projectLabel: 'Worktree',
  workspaceKind: 'worktree', workspaceId: 'worktree-1', sourceProjectPath: '/repo',
} as const
const runtime = {
  provider: 'pi', model: 'pi-default', intelligenceLevel: 'xhigh', speed: 'standard',
  agentExecutionMode: 'no-project-browsing', permissionMode: 'ask', chatMode: 'agent',
} as BrowserShellRuntimeSelection

function host(tabExtras: BrowserShellTabExtras, stateOverrides: Partial<BrowserShellChatHostState> = {}) {
  let state: BrowserShellChatHostState = {
    ...createInitialBrowserShellChatHostState(),
    projectsById: { [worktree.id]: worktree },
    ...stateOverrides,
  }
  const byId: Record<number, BrowserShellTabExtras | undefined> = { 7: tabExtras }
  const writes: Array<Partial<BrowserShellTabExtras>> = []
  const extras = {
    getSnapshot: () => byId,
    getExtras: (id: number) => byId[id],
    updateExtras: (id: number, patch: Partial<BrowserShellTabExtras>) => {
      writes.push(patch)
      return (byId[id] = { ...byId[id], ...patch })
    },
    removeExtras: (id: number) => { delete byId[id] },
  }
  const conversations = new RendererChatConversationService({
    getSnapshot: () => state,
    setState: (update) => {
      const next = typeof update === 'function' ? update(state) : update
      const changed = next !== state
      state = next
      return changed
    },
  }, extras, () => 100)
  const contexts = new RendererChatContextService({ getSnapshot: () => state }, extras, { getRuntimeSelection: () => runtime })
  return { conversations, contexts, writes, extras: () => byId[7], state: () => state }
}

test('activating a tab with a project writes its project and workspace identity to tab extras in one update', () => {
  const h = host({
    profileId: 'profile', projectPath: '/old', projectLabel: 'Old',
    workspaceKind: 'project', workspaceId: 'old-workspace', sourceProjectPath: '/old-source',
  })

  assert.equal(h.conversations.setActiveBrowserTabContext({ browserTabId: 7, projectPath: '/repo/worktree' }), true)
  assert.equal(h.writes.length, 1)
  assert.deepEqual({ ...h.writes[0] }, {
    profileId: 'profile', ...worktreeExtras, browsingSessionId: undefined, persistenceRootPath: undefined,
  })
  assert.deepEqual(h.state().tabExtrasById[7], h.extras())

  h.conversations.setActiveBrowserTabContext({ browserTabId: 7, projectPath: '/repo/worktree' })
  assert.equal(h.writes.length, 1, 'an unchanged context is not written again')
})

test('a tab whose workspace identity alone is stale is rewritten', () => {
  for (const stale of [
    { workspaceKind: 'project' }, { workspaceId: 'stale-workspace' }, { sourceProjectPath: '/stale-source' },
  ] as const) {
    const h = host({ profileId: 'profile', ...worktreeExtras, ...stale })
    h.conversations.setActiveBrowserTabContext({ browserTabId: 7, projectPath: '/repo/worktree' })
    assert.equal(h.writes.length, 1, Object.keys(stale)[0])
    assert.deepEqual(h.extras(), { profileId: 'profile', ...worktreeExtras, browsingSessionId: undefined, persistenceRootPath: undefined })
  }

  const changedRoot = host({ profileId: 'profile', ...worktreeExtras, persistenceRootPath: '/root-a' })
  changedRoot.conversations.setActiveBrowserTabContext({ browserTabId: 7, persistenceRootPath: '/root-b' })
  assert.equal(changedRoot.writes.length, 1)
  assert.equal(changedRoot.extras()?.persistenceRootPath, '/root-b')
})

test('activating a tab without naming a project keeps its attachment, and an explicit null clears all of it', () => {
  const kept = host({ profileId: 'profile', ...worktreeExtras })
  kept.conversations.setActiveBrowserTabContext({ browserTabId: 7, profileId: 'other-profile' })
  assert.deepEqual(kept.extras(), {
    profileId: 'other-profile', ...worktreeExtras, browsingSessionId: undefined, persistenceRootPath: undefined,
  })

  const cleared = host({ profileId: 'profile', ...worktreeExtras })
  cleared.conversations.setActiveBrowserTabContext({ browserTabId: 7, projectPath: null })
  assert.equal(cleared.writes.length, 1)
  for (const field of ['projectPath', 'projectLabel', 'workspaceKind', 'workspaceId', 'sourceProjectPath'] as const) {
    assert.equal(cleared.extras()?.[field], undefined, field)
  }
  assert.equal(cleared.extras()?.profileId, 'profile')
})

test('an attached-workspace newtab URL carries the project label and never the checkout path', () => {
  const url = new URL(buildAttachedWorkspaceNewtabUrl({ rootPath: '/checkouts/private', label: 'New project' }))
  assert.equal(url.searchParams.get('projectAttached'), '1')
  assert.equal(url.searchParams.get('projectLabel'), 'New project')
  assert.ok(!decodeURIComponent(url.href).includes('/checkouts/private'))
})

test('chat tab restore metadata carries workspace identity', () => {
  const chat = {
    conversationId: 'chat', workspaceKind: 'worktree' as const,
    workspaceId: 'w', sourceProjectPath: '/source', projectPath: '/checkout',
  }
  const original = { radius: { unrelated: true } }
  const saved = tabMetadataWithChatRestore(original, chat)
  assert.deepEqual(chatRestoreMetadataFromNativeMetadata(saved), chat)
  assert.deepEqual(tabMetadataWithChatRestore(saved, null), original)
  assert.deepEqual(original, { radius: { unrelated: true } })
  assert.equal(chatRestoreMetadataFromNativeMetadata({ radius: { chat: { ...chat, conversationId: ' ' } } }), undefined)
})

test('chat context identity carries workspace metadata for URL-only restores', () => {
  const conversation = { id: 'chat', label: 'Chat', createdAt: 1, lastUsedAt: 1 }
  const restored = host({ profileId: 'profile', ...worktreeExtras }, { projectsById: {} })
  const fromExtras = restored.contexts.resolveChatContext({ browserTabId: 7, scopeId: 'scope', conversation })!.identity
  assert.equal(fromExtras.projectPath, '/repo/worktree')
  assert.equal(fromExtras.projectLabel, 'Worktree')
  assert.equal(fromExtras.workspaceKind, 'worktree')
  assert.equal(fromExtras.workspaceId, 'worktree-1')
  assert.equal(fromExtras.sourceProjectPath, '/repo')

  const known = host({
    profileId: 'profile', projectPath: '/stale', projectLabel: 'Stale',
    workspaceKind: 'project', workspaceId: 'stale-workspace', sourceProjectPath: '/stale-source',
  })
  const fromProject = known.contexts.resolveChatContext({
    browserTabId: 7, scopeId: 'scope', conversation: { ...conversation, projectId: worktree.id },
  })!.identity
  assert.equal(fromProject.projectPath, '/repo/worktree')
  assert.equal(fromProject.projectLabel, 'Worktree')
  assert.equal(fromProject.workspaceKind, 'worktree')
  assert.equal(fromProject.workspaceId, 'worktree-1')
  assert.equal(fromProject.sourceProjectPath, '/repo')
})
