import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'

import { CdpTransport } from '../../src/main/features/browser-harness/page-session/cdp-transport.ts'

class FakeDebugger extends EventEmitter {
  attached = false
  // sessionId -> frame tree returned by Page.getFrameTree for that session.
  frameTrees: Record<string, unknown> = {
    main: { frame: { id: 'main-frame' } },
    s1: { frame: { id: 'oopif-1' }, childFrames: [{ frame: { id: 'oopif-1-sub' } }] },
    s2: { frame: { id: 'oopif-2' } },
  }

  isAttached(): boolean { return this.attached }
  attach(): void { this.attached = true }
  detach(): void { this.attached = false }

  async sendCommand(method: string, _params?: Record<string, unknown>, sessionId?: string): Promise<Record<string, unknown>> {
    if (method === 'Page.getFrameTree') {
      return { frameTree: this.frameTrees[sessionId ?? 'main'] ?? { frame: { id: 'main-frame' } } }
    }
    return {}
  }
}

function makeTransport() {
  const dbg = new FakeDebugger()
  const wc = { debugger: dbg, isDestroyed: () => false } as unknown as WebContents
  return { dbg, transport: new CdpTransport(wc) }
}

const tick = () => new Promise((r) => setTimeout(r, 20))

test('records OOPIF content frame -> session mapping on attach', async () => {
  const { dbg, transport } = makeTransport()
  await transport.attach()
  dbg.emit('message', {}, 'Target.attachedToTarget', { sessionId: 's1', targetInfo: { targetId: 't1' } })
  dbg.emit('message', {}, 'Target.attachedToTarget', { sessionId: 's2', targetInfo: { targetId: 't2' } })
  await tick()

  assert.equal(transport.getSessionForFrame('oopif-1'), 's1')
  assert.equal(transport.getSessionForFrame('oopif-1-sub'), 's1', 'same-process descendants share the session')
  assert.equal(transport.getSessionForFrame('oopif-2'), 's2')
  assert.equal(transport.getSessionForFrame('unknown'), undefined)
  assert.deepEqual(transport.attachedFrameIds().sort(), ['oopif-1', 'oopif-1-sub', 'oopif-2'])
})

test('drops frame mapping when the OOPIF session detaches', async () => {
  const { dbg, transport } = makeTransport()
  await transport.attach()
  dbg.emit('message', {}, 'Target.attachedToTarget', { sessionId: 's1', targetInfo: { targetId: 't1' } })
  await tick()
  assert.equal(transport.getSessionForFrame('oopif-1'), 's1')

  dbg.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 's1' })
  assert.equal(transport.getSessionForFrame('oopif-1'), undefined)
  assert.equal(transport.getSessionForFrame('oopif-1-sub'), undefined)
})

test('detaching an OOPIF while its initialization is in flight drops stale frame mappings and skips onAttachedTarget', async () => {
  const dbg = new FakeDebugger()
  let releaseFrameTree!: () => void
  const frameTreeBlocked = new Promise<void>(resolve => { releaseFrameTree = resolve })
  dbg.sendCommand = async (method: string, _params?: Record<string, unknown>, sessionId?: string) => {
    if (method === 'Page.getFrameTree' && sessionId === 's1') {
      await frameTreeBlocked
      return { frameTree: dbg.frameTrees.s1 }
    }
    return {}
  }
  const attachedHooks: string[] = []
  const wc = { debugger: dbg, isDestroyed: () => false } as unknown as WebContents
  const transport = new CdpTransport(wc, {
    onAttachedTarget: async (sessionId) => { attachedHooks.push(sessionId) },
  })
  await transport.attach()

  dbg.emit('message', {}, 'Target.attachedToTarget', { sessionId: 's1', targetInfo: { targetId: 't1' } })
  await tick()

  // OOPIF detaches before Page.getFrameTree responds.
  dbg.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 's1', targetId: 't1' })
  releaseFrameTree()
  await tick()

  assert.equal(transport.getSessionForFrame('oopif-1'), undefined)
  assert.deepEqual(transport.attachedFrameIds(), [])
  assert.deepEqual(attachedHooks, [])
})

test('detaching an OOPIF by targetId clears its frame mapping even if sessionId is omitted', async () => {
  const { dbg, transport } = makeTransport()
  await transport.attach()
  dbg.emit('message', {}, 'Target.attachedToTarget', { sessionId: 's1', targetInfo: { targetId: 't1' } })
  await tick()
  assert.equal(transport.getSessionForFrame('oopif-1'), 's1')

  dbg.emit('message', {}, 'Target.detachedFromTarget', { targetId: 't1' })
  assert.equal(transport.getSessionForFrame('oopif-1'), undefined)
  assert.deepEqual(transport.attachedFrameIds(), [])
})
