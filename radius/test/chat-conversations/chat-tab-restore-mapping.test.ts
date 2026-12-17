import assert from 'node:assert/strict'
import test from 'node:test'

import {
  chatRestoreMetadataForTab,
  chatTabExtrasFromRestore,
} from '../../src/renderer/features/chat/tab-restore/chat-tab-restore-mapping.ts'
import { chatRestoreMetadataFromNativeMetadata, tabMetadataWithChatRestore } from '../../src/shared/tabs/chat-restore-metadata.ts'

const worktreeChatExtras = {
  activeConversationId: 'conv-1',
  profileId: 'p1',
  projectPath: '/repo/.worktrees/feature',
  projectLabel: 'feature',
  workspaceKind: 'worktree' as const,
  workspaceId: 'ws-feature',
  sourceProjectPath: '/repo',
  browsingSessionId: 'bs-1',
}

test('a worktree chat keeps its workspace identity through save and restore', () => {
  const saved = chatRestoreMetadataForTab({
    conversationId: 'conv-1', extras: worktreeChatExtras, resolved: {}, currentProfileId: 'p-current',
  })
  const persisted = chatRestoreMetadataFromNativeMetadata(tabMetadataWithChatRestore(undefined, saved))
  assert.ok(persisted)
  const restored = chatTabExtrasFromRestore(persisted, 'p-current')
  assert.equal(restored.workspaceKind, 'worktree')
  assert.equal(restored.workspaceId, 'ws-feature')
  assert.equal(restored.sourceProjectPath, '/repo')
  assert.deepEqual(restored, {
    ...worktreeChatExtras,
    persistenceRootPath: undefined,
  })
})

test('the resolved chat context wins over stale tab extras, and the window profile fills a gap', () => {
  const saved = chatRestoreMetadataForTab({
    conversationId: 'conv-2',
    extras: { projectPath: '/old', persistenceRootPath: '/old-root' },
    currentProfileId: 'p-current',
    resolved: {
      scopeId: 'scope-1',
      context: { projectPath: '/repo', projectLabel: 'repo', workspaceRootPath: '/repo-root' },
    },
  })
  assert.deepEqual(saved, {
    conversationId: 'conv-2',
    scopeId: 'scope-1',
    profileId: 'p-current',
    projectPath: '/repo',
    projectLabel: 'repo',
    persistenceRootPath: '/repo-root',
  })
  assert.equal(chatTabExtrasFromRestore({ conversationId: 'conv-3' }, 'p-window').profileId, 'p-window')
})

test('a scratch chat persists its scratch root when no context root is known', () => {
  const saved = chatRestoreMetadataForTab({
    conversationId: 'conv-4', extras: undefined, resolved: { scratchPersistenceRootPath: '/scratch/1' },
  })
  assert.equal(saved.persistenceRootPath, '/scratch/1')
})
