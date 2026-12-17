import assert from 'node:assert/strict'
import test from 'node:test'

import { TabWorkspaceModel } from '../../src/renderer/features/tabs/workspace/tab-workspace-model.ts'
import type { TabGroup } from '../../src/renderer/features/tabs/groups/tab-groups.ts'

type NativeTransaction = {
  operations: Array<{ type: string; groupId?: number; index?: number; properties?: { metadata?: unknown } }>
}

function workspaceWithEmptyProjectFolder(folder: Partial<TabGroup>) {
  const model = new TabWorkspaceModel()
  const transactions: NativeTransaction[] = []
  model.foldNativeCommit({
    revision: 3,
    layoutRevision: 1,
    ids: [10],
    activeTabId: 10,
    statesById: new Map([[10, { groupId: -1, highlighted: true }]]),
  }, {
    groups: [{
      id: 'project-chat:p1',
      name: 'Project One',
      kind: 'project-chat',
      projectId: 'p1',
      tabIds: [],
      collapsed: false,
      createdAt: 1,
      ...folder,
    } as TabGroup],
  })
  model.bindNativeCapabilities({
    applyTransaction: (transaction: NativeTransaction) => {
      transactions.push(transaction)
      return { acceptedRevision: 4, acceptedLayoutRevision: 1, createdTabs: {}, createdTabIds: {}, groupIds: {} }
    },
    resolveLiveNativeGroupId: () => 22,
  } as unknown as Parameters<TabWorkspaceModel['bindNativeCapabilities']>[0])
  return { model, transactions }
}

function pinnedInNativeMetadata(transaction: NativeTransaction | undefined): unknown {
  const update = transaction?.operations.find(operation => operation.type === 'updateTabGroup')
  const metadata = update?.properties?.metadata as { radius?: { group?: { pinned?: boolean } } } | undefined
  return metadata?.radius?.group?.pinned
}

test('pinning an empty project folder carries the pinned state into the native reorder commit', () => {
  const { model, transactions } = workspaceWithEmptyProjectFolder({})

  const outcome = model.reorderGroup('project-chat:p1', 0, { pinned: true, pinnedGroupIndex: 0 })

  assert.equal(outcome?.kind, 'empty')
  assert.equal(outcome?.groups.find(group => group.id === 'project-chat:p1')?.pinned, true)
  assert.equal(model.getLatest().groups.find(group => group.id === 'project-chat:p1')?.pinned, true)
  assert.equal(transactions.length, 1)
  assert.deepEqual(
    transactions[0]?.operations.map(operation => [operation.type, operation.groupId, operation.index]),
    [['moveTabGroup', 22, 0], ['updateTabGroup', 22, undefined]],
  )
  assert.equal(pinnedInNativeMetadata(transactions[0]), true)
})

test('unpinning an empty project folder carries the unpinned state and slot into the native reorder commit', () => {
  const { model, transactions } = workspaceWithEmptyProjectFolder({ pinned: true })

  const outcome = model.reorderGroup('project-chat:p1', 2, { pinned: false, normalGroupOrderIndex: 2 })

  assert.equal(outcome?.kind, 'empty')
  const folder = model.getLatest().groups.find(group => group.id === 'project-chat:p1')
  assert.equal(folder?.pinned, undefined)
  assert.equal(folder?.emptyGroupOrderIndex, 2)
  assert.equal(transactions.length, 1)
  assert.equal(pinnedInNativeMetadata(transactions[0]), false)
})
