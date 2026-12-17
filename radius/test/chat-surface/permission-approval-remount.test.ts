import { toChatPageCommand } from '../../src/renderer/features/tabs/hooks/chat-page-command.ts'
import assert from 'node:assert/strict'
import test from 'node:test'

// Runtime card behavior is covered by chat-ui's PermissionApproval tests.

test('a chat page focus request for a pending question or plan action is accepted only for a numeric tab and a named action', () => {
  for (const actionKind of ['question', 'plan']) {
    const command = { type: 'focus-chat-action', browserTabId: 7, actionKind, actionId: 'id' }
    assert.deepEqual(toChatPageCommand(command), command)
    assert.equal(toChatPageCommand({ ...command, browserTabId: '7' }), null)
    assert.equal(toChatPageCommand({ ...command, actionId: '  ' }), null)
  }
})
