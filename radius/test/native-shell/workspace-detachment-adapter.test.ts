import assert from 'node:assert/strict'
import test from 'node:test'
import {
  detachMainWindowWorkspace,
  type WorkspaceDetachmentDeps,
} from '../../src/renderer/browser-runtime/workspace-detachment-adapter'
import { workspaceContextIdentity } from '../../src/shared/tabs/workspace-context'

test('workspace detachment adapter sends only semantic identity and checks its one receipt', async () => {
  const commands: unknown[] = [], metadata = { opaque: 'not sent', radius: { tabExtras: { projectPath: '/repo' } } }
  let result: unknown = { tabId: 1, accepted: true, acceptedRevision: 4, acceptedLayoutRevision: 2,
    conversationId: 'chat', persistenceRootPath: 'scratch:chat', clearedEditingGroupId: 'group' }
  let failure = false
  const deps = { getMainWindowClient: () => ({ getSnapshot: () => ({ model: { states: [{ id: 1, metadata }] } }),
    execute: async (command: unknown) => { commands.push(command); if (failure) throw Error('native rejected'); return result },
  }) } as unknown as WorkspaceDetachmentDeps
  assert.equal((await detachMainWindowWorkspace({ tabId: 1, conversationId: 'chat', profileId: 'owned' }, deps)).clearedEditingGroupId, 'group')
  assert.deepEqual(JSON.parse(JSON.stringify(commands[0])), { type: 'capability', capability: 'workspace-detachment', command: 'detach',
    argument: { tabId: 1, conversationId: 'chat', profileId: 'owned', expectedContext: workspaceContextIdentity(metadata) } })
  assert(!JSON.stringify(commands[0]).includes('not sent'))
  for (const patch of [{ accepted: false }, { acceptedRevision: -1 }, { conversationId: 'other' }, { persistenceRootPath: undefined }]) {
    result = { tabId: 1, accepted: true, acceptedRevision: 4, acceptedLayoutRevision: 2,
      conversationId: 'chat', persistenceRootPath: null, clearedEditingGroupId: null, ...patch }
    await assert.rejects(detachMainWindowWorkspace({ tabId: 1, conversationId: 'chat' }, deps), /Invalid main/)
  }
  failure = true
  const before = commands.length
  await assert.rejects(detachMainWindowWorkspace({ tabId: 1 }, deps), /native rejected/)
  assert.equal(commands.length, before + 1)
})
