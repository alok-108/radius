import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import * as channels from '../../src/shared/tabs/agent-tabs'
import { AgentTabsOwnershipStore } from '../../src/shared/tabs/agent-tabs-ownership-store'
import { invokeFrom, resetElectron } from '../helpers/electron.ts'
import type { AgentTabsProjectionIpcDeps } from '../../src/main/features/browser-harness/agent-tabs/agent-tabs-projection-ipc.ts'

// Runs the real Agent Tabs projection handlers against the Electron stand-in,
// with the ownership store standing in for the native window registry.
const { registerAgentTabsProjectionIpc } = await import('../../src/main/features/browser-harness/agent-tabs/agent-tabs-projection-ipc.ts')

function fixture() {
  const frame = { url: 'radius://trusted-shell' }
  const sent: unknown[] = []
  const sender = Object.assign(new EventEmitter(), { id: 5, mainFrame: frame, isDestroyed: () => false,
    send: (channel: string, payload: unknown) => { sent.push({channel,payload}) } })
  const window = { webContents: sender, isDestroyed: () => false }
  const policy = new AgentTabsOwnershipStore()
  policy.set(42, { ownership: 'owned', controlLease: { requestId: 'request', turnId: 'turn', token: 'secret' } }, 'private-owner-key')
  resetElectron()
  registerAgentTabsProjectionIpc((_window, url) => url === 'radius://trusted-shell', {
    agentTabsProjection: () => policy.snapshot(new Set([42])),
    observeAgentTabsProjection: policy.subscribe,
    windowFromWebContents: (contents: unknown) => contents === sender ? window : null,
  } as unknown as AgentTabsProjectionIpcDeps)
  const event = { sender, senderFrame: frame }
  const invoke = (channel: string, token: unknown) => invokeFrom(event, channel, token)
  return { event, invoke, sender, sent, policy }
}

test('only the trusted owning document receives agent policy and lease projections', async () => {
  const f = fixture()
  f.event.senderFrame = { url: f.sender.mainFrame.url }
  await assert.rejects(f.invoke(channels.AGENT_TABS_CONNECT, 'token'), /Untrusted/)
  f.event.senderFrame = f.sender.mainFrame
  f.sender.mainFrame.url = 'https://unrelated.test/'
  await assert.rejects(f.invoke(channels.AGENT_TABS_CONNECT, 'token'), /Untrusted/)
  f.sender.mainFrame.url = 'radius://trusted-shell'
  for (const token of ['', null, 'x'.repeat(129)]) await assert.rejects(f.invoke(channels.AGENT_TABS_CONNECT, token), /Invalid/)
  const initial = await f.invoke(channels.AGENT_TABS_CONNECT, 'owner')
  assert.equal(JSON.stringify(initial).includes('private-owner-key'), false)
  assert.equal(JSON.stringify(initial).includes('secret'), true)
  f.policy.setOwnerControlState('private-owner-key', 'stale')
  assert.equal(f.sent.length, 1)
  f.sender.emit('did-start-navigation', {}, 'https://replacement.test/', false, true)
  f.policy.setOwnerControlState('private-owner-key', 'active')
  assert.equal(f.sent.length, 1, 'navigation detaches secret-bearing projections immediately')
  assert.deepEqual([...f.policy.ownedTabIds()], [42], 'UI detachment does not release policy')
})

test('late disconnect cannot dispose a replacement subscription; crash detaches only UI', async () => {
  const f = fixture()
  await f.invoke(channels.AGENT_TABS_CONNECT, 'old')
  await f.invoke(channels.AGENT_TABS_CONNECT, 'new')
  await f.invoke(channels.AGENT_TABS_DISCONNECT, 'old')
  f.policy.deleteOwner('private-owner-key')
  assert.equal(f.sent.length, 1)
  f.sender.emit('render-process-gone')
  f.policy.set(42, {ownership:'borrowed'}, 'new-owner')
  assert.equal(f.sent.length, 1)
})
