import assert from 'node:assert/strict'
import test from 'node:test'
import { RendererWorktreeLifecycleService } from '../../src/renderer/features/tabs/runtime/renderer-worktree-lifecycle-service'
import { browserShellTabExtrasStore as extras } from '../../src/renderer/features/tabs/state/tab-extras-store'
import { projectIdForRootPath } from '../../src/renderer/features/chat/lib/chat-project-domain'
import type { RendererProjectCommandContext } from '../../src/renderer/features/tabs/runtime/renderer-project-command-service'
import type { BrowserShellWorkspaceRecord } from '../../src/shared/worktrees/contracts'

function fixture() {
  extras.clear()
  for (const id of [7, 8]) extras.updateExtras(id, { projectPath: '/old', projectLabel: 'Old',
    workspaceKind: 'worktree', workspaceId: 'old', worktreeStatus: 'failed', worktreeError: 'failure' })
  extras.updateExtras(9, { workspaceId: 'unrelated' })
  let commit!: (value: unknown) => void
  let rejectCommit!: (error: unknown) => void
  const transactions: unknown[] = []
  const publications: unknown[] = []
  const group = { id: 'group', name: 'Old', tabIds: [7, 8, 9], kind: 'project-chat',
    projectId: projectIdForRootPath('/old') }
  const context = { tabGroups: [group], tabs: [7, 8, 9].map(tabId => ({ tabId, metadata: {}, pinned: false })),
    getWebContentsById: (id: number) => group.tabIds.includes(id) ? { id } : null,
    commitNativeWorktreeRename: (input: unknown) => {
      transactions.push(input)
      return new Promise((resolve, reject) => { commit = resolve; rejectCommit = reject })
    },
  } as unknown as RendererProjectCommandContext
  const workspace: BrowserShellWorkspaceRecord = { id: 'new', kind: 'worktree', rootPath: '/new', label: 'New',
    sourceProjectPath: '/source', createdAt: 1, updatedAt: 1, lastUsedAt: 1 }
  const service = new RendererWorktreeLifecycleService(() => context, {
    attach: () => { assert.fail('retry must not clear the draft through reattachment') },
    rename: (ids, record) => { publications.push({ ids, record }) },
  })
  return { service, workspace, transactions, publications, group, context,
    commit: (value: unknown) => commit(value), reject: (error: unknown) => rejectCommit(error) }
}

const revisionConflict = () => Object.assign(new Error('Tab strip transaction expected revision is stale'), { code: 'REVISION_CONFLICT' })
// Waits for the service's retry to reach the native commit, however long the
// machine takes to get there; a fixed delay raced on slow CI runners.
async function attempts(f: { transactions: unknown[] }, count: number): Promise<void> {
  for (let wait = 0; f.transactions.length < count; wait += 1) {
    assert.ok(wait < 2_000, `expected ${count} native commits, saw ${f.transactions.length}`)
    await new Promise(resolve => setTimeout(resolve, 1))
  }
}

test('lifecycle revision conflicts rebuild from current metadata without replacing the operation identity', async () => {
  const f = fixture()
  const pending = f.service.publish({ tabId: 7, groupId: 'group' }, f.workspace, 'ready')
  const first = f.transactions[0] as { operationId: string }
  f.context.tabs[0].metadata = { external: 'preserved' }
  extras.updateExtras(7, { profileId: 'latest-profile' })
  f.reject(revisionConflict())
  await attempts(f, 2)
  assert.equal(f.transactions.length, 2)
  const retry = f.transactions[1] as { operationId: string; tabMetadata: Array<{ metadata: { external: string; radius: { tabExtras: { profileId: string } } } }> }
  assert.equal(retry.operationId, first.operationId)
  assert.equal(retry.tabMetadata[0].metadata.external, 'preserved')
  assert.equal(retry.tabMetadata[0].metadata.radius.tabExtras.profileId, 'latest-profile')
  f.commit({})
  await pending
  assert.equal(extras.getExtras(7)?.worktreeStatus, 'ready')
})

test('lifecycle conflict retries stop when the tab leaves its original workspace or group', async () => {
  for (const change of ['closed', 'reattached']) {
    const f = fixture()
    const pending = f.service.publish({ tabId: 7, groupId: 'group' }, f.workspace, 'ready')
    if (change === 'closed') f.group.tabIds = [8, 9]
    else extras.updateExtras(7, { workspaceId: 'someone-else' })
    f.reject(revisionConflict())
    await pending
    assert.equal(f.transactions.length, 1)
    assert.deepEqual(f.publications, [])
  }
})

test('lifecycle retries are bounded and do not publish after repeated conflicts', async () => {
  const f = fixture()
  const pending = f.service.publish({ tabId: 7, groupId: 'group' }, f.workspace, 'ready')
  const rejected = assert.rejects(pending, /expected revision is stale/)
  for (let attempt = 0; attempt < 4; attempt += 1) {
    assert.equal(f.transactions.length, attempt + 1)
    f.reject(revisionConflict())
    if (attempt < 3) await attempts(f, attempt + 2)
  }
  await rejected
  assert.equal(extras.getExtras(7)?.worktreeStatus, 'failed')
  assert.deepEqual(f.publications, [])
})

test('worktree replacement commits its project identity before publishing lifecycle and chat bindings', async () => {
  const f = fixture()
  const pending = f.service.publish({ tabId: 7, groupId: 'group' }, f.workspace, 'ready')
  assert.equal(extras.getExtras(7)?.workspaceId, 'old')
  assert.deepEqual(f.publications, [])
  const transaction = f.transactions[0] as { project: unknown; tabMetadata: Array<{ tabId: number }> }
  assert.deepEqual(transaction.project, { projectId: projectIdForRootPath('/new'), workspaceKind: 'worktree' })
  assert.deepEqual(transaction.tabMetadata.map(tab => tab.tabId), [7, 8])
  f.commit({})
  await pending
  assert.equal(extras.getExtras(7)?.workspaceId, 'new')
  assert.equal(extras.getExtras(7)?.worktreeStatus, 'ready')
  assert.equal(extras.getExtras(7)?.worktreeError, undefined)
  assert.equal(extras.getExtras(9)?.workspaceId, 'unrelated')
  assert.deepEqual(f.publications, [{ ids: [7, 8], record: f.workspace }])
})

test('rejected native lifecycle commits cannot publish optimistic workspace state', async () => {
  const f = fixture()
  const pending = f.service.publish({ tabId: 7, groupId: 'group' }, f.workspace, 'ready')
  f.commit(null)
  await assert.rejects(pending, /rejected/)
  assert.equal(extras.getExtras(7)?.workspaceId, 'old')
  assert.deepEqual(f.publications, [])
})

test('closed, moved, or reattached worktree owners are not resurrected after a pending commit', async () => {
  for (const change of ['closed', 'moved', 'reattached']) {
    const f = fixture()
    const pending = f.service.publish({ tabId: 7, groupId: 'group' }, f.workspace, 'failed', 'error')
    if (change === 'reattached') extras.updateExtras(7, { workspaceId: 'someone-else' })
    else f.group.tabIds = [8, 9]
    f.commit({})
    await pending
    assert.deepEqual(f.publications, [], change)
    assert.notEqual(extras.getExtras(7)?.workspaceId, 'new', change)
  }
})

test('failure actions require the live failed workspace and reject duplicate retry or wrong-group requests', () => {
  const f = fixture()
  assert.ok(f.service.resolveFailure(7, 'old'))
  assert.equal(f.service.resolveFailure(7, 'stale'), null)
  extras.updateExtras(7, { worktreeRetrying: true })
  assert.equal(f.service.resolveFailure(7, 'old'), null)
  extras.updateExtras(7, { worktreeRetrying: false })
  f.group.projectId = 'another-project'
  assert.equal(f.service.resolveFailure(7, 'old'), null)
})
