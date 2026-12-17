import assert from 'node:assert/strict'
import test from 'node:test'

import { createChatTurnService, fakeHarness, fakeWebContents, startRequest } from './chat-turn-service-harness.ts'

// An agent turn must get the restricted automation token. The user token lets
// a caller foreground tabs, drive the browser outside the agent's tabs and
// post into chats, which the server refuses only for `access: 'agent'`.

test('a harness turn runs with the agent automation access, not the user one', async (t) => {
  const harness = fakeHarness('test-harness')
  const { service, cwd } = createChatTurnService(t, [harness])
  const started = await service.startTurn(
    startRequest({ requestId: 'request-1', provider: 'test-harness', model: 'model-1', cwd }),
    fakeWebContents().webContents,
  )
  const handedToHarness = harness.nextStart()
  service.continueTurn({ turnId: started.turnId! })
  const input = await handedToHarness

  assert.equal(input.environment?.RADIUS_AUTOMATION_ACCESS, 'agent')
})

test('a Pi turn runs with the agent automation access, not the user one', async (t) => {
  const { service, nextPiRun, cwd } = createChatTurnService(t)
  const started = await service.startTurn(
    startRequest({ requestId: 'request-1', provider: 'pi', model: 'model-1', cwd }),
    fakeWebContents().webContents,
  )
  assert.equal(started.ok, true)
  const handedToPi = nextPiRun()
  service.continueTurn({ turnId: started.turnId! })
  const run = await handedToPi

  assert.equal(run.environment?.RADIUS_AUTOMATION_ACCESS, 'agent')
})
