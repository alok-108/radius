import assert from 'node:assert/strict'
import test from 'node:test'

import '../helpers/electron.ts'
import type { UpdateStateBroadcastDeps } from '../../src/main/lib/updates/update-controller.ts'
import { UPDATE_STATE_EVENT, type BrowserShellUpdateState } from '../../src/shared/updates/contracts.ts'

const { broadcastState } = await import('../../src/main/lib/updates/update-controller.ts')

const state = { status: 'update-available', version: '1.2.3' } as BrowserShellUpdateState

function page(condition: 'live' | 'window-destroyed' | 'page-destroyed' | 'page-crashed' | 'send-throws' = 'live') {
  const received: unknown[][] = []
  const window = {
    received,
    isDestroyed: () => condition === 'window-destroyed',
    get webContents() {
      assert.notEqual(condition, 'window-destroyed', 'A destroyed window has no page to read')
      return {
        isDestroyed: () => condition === 'page-destroyed',
        isCrashed: () => condition === 'page-crashed',
        send: (...args: unknown[]) => {
          if (condition !== 'live') throw new Error(`Render frame was disposed (${condition})`)
          received.push(args)
        },
      }
    },
  }
  return window
}

const broadcastTo = (windows: Array<ReturnType<typeof page>>) =>
  broadcastState(state, { BrowserWindow: { getAllWindows: () => windows } } as unknown as UpdateStateBroadcastDeps)

test('an update state broadcast reaches every live page and never tries a destroyed or crashed one', (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  const live = [page(), page()]
  broadcastTo([page('window-destroyed'), live[0], page('page-destroyed'), page('page-crashed'), live[1]])
  for (const window of live) assert.deepEqual(window.received, [[UPDATE_STATE_EVENT, state]])
  assert.equal(warn.mock.callCount(), 0, 'Sending to a dead page would have thrown')
})

test('a page that fails to receive the state is logged and does not stop the broadcast', (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  const after = page()
  broadcastTo([page('send-throws'), after])
  assert.deepEqual(after.received, [[UPDATE_STATE_EVENT, state]])
  assert.equal(warn.mock.callCount(), 1)
  assert.equal(warn.mock.calls[0].arguments[0], '[updates] Failed to broadcast update state:')
})
