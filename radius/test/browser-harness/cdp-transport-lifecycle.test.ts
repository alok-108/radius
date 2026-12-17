import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import type { WebContents } from 'electron'

import { CdpTransport, type CdpTransportHooks } from '../../src/main/features/browser-harness/page-session/cdp-transport.ts'
import { RADIUS_BROWSER_NETWORK_BUFFER_ENV } from '../../src/main/features/browser-harness/page-session/network-buffer.ts'

type CommandRecord = {
  method: string
  params: Record<string, unknown>
  sessionId?: string
}

class ControlledDebugger extends EventEmitter {
  attached = false
  commands: CommandRecord[] = []
  private readonly handlers = new Map<
    string,
    (params: Record<string, unknown>, sessionId?: string) => Promise<Record<string, unknown>>
  >()

  onMethod(
    key: string,
    handler: (params: Record<string, unknown>, sessionId?: string) => Promise<Record<string, unknown>>,
  ): void {
    this.handlers.set(key, handler)
  }

  isAttached(): boolean { return this.attached }
  attach(): void { this.attached = true }
  detach(): void { this.attached = false }

  async sendCommand(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<Record<string, unknown>> {
    this.commands.push({ method, params, sessionId })
    const scoped = this.handlers.get(`${sessionId ?? ''}:${method}`) ?? this.handlers.get(method)
    if (scoped) return await scoped(params, sessionId)
    return {}
  }
}

function makeTransport(hooks: CdpTransportHooks = {}) {
  const dbg = new ControlledDebugger()
  const wc = { id: 42, debugger: dbg, isDestroyed: () => false } as unknown as WebContents
  return { dbg, transport: new CdpTransport(wc, hooks) }
}

test('CdpTransport serializes concurrent attach() calls and keeps domains disabled across mid-attach detach()', async () => {
  const { dbg, transport } = makeTransport()
  let resolvePageEnable!: () => void
  let pageEnableCalls = 0
  dbg.onMethod('Page.enable', async () => {
    pageEnableCalls += 1
    if (pageEnableCalls === 1) {
      await new Promise<void>((resolve) => { resolvePageEnable = resolve })
    }
    return {}
  })

  // Concurrent attach() calls share one enableDomains() pass.
  const firstAttach = transport.attach()
  const secondAttach = transport.attach()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(pageEnableCalls, 1)
  resolvePageEnable()
  await Promise.all([firstAttach, secondAttach])
  assert.equal(dbg.commands.filter((c) => c.method === 'Target.setAutoAttach').length, 1)

  // Mid-attach detach() prevents domainsEnabled from latching true after detach.
  await transport.detach()
  dbg.commands = []
  let resolveSecondPageEnable!: () => void
  dbg.onMethod('Page.enable', async () => {
    pageEnableCalls += 1
    if (pageEnableCalls === 2) {
      await new Promise<void>((resolve) => { resolveSecondPageEnable = resolve })
    }
    return {}
  })

  const midDetachAttach = transport.attach()
  await new Promise((r) => setTimeout(r, 10))
  await transport.detach()
  resolveSecondPageEnable()
  await midDetachAttach

  assert.equal(dbg.commands.filter((c) => c.method === 'Target.setAutoAttach').length, 0)
  // Subsequent attach re-enables domains cleanly.
  await transport.attach()
  assert.equal(dbg.commands.filter((c) => c.method === 'Target.setAutoAttach').length, 1)
})

test('CdpTransport ignores late Page.getFrameTree and hooks for OOPIF detached mid-initialization', async () => {
  const attachedHooks: string[] = []
  const { dbg, transport } = makeTransport({
    onAttachedTarget: async (sessionId) => {
      attachedHooks.push(sessionId)
    },
  })
  await transport.attach()

  let resolveFrameTree!: (res: Record<string, unknown>) => void
  dbg.onMethod('s1:Page.getFrameTree', () => new Promise((resolve) => { resolveFrameTree = resolve }))

  dbg.emit('message', {}, 'Target.attachedToTarget', { sessionId: 's1', targetInfo: { targetId: 't1' } })
  for (let i = 0; i < 40 && !resolveFrameTree; i += 1) {
    await new Promise((r) => setTimeout(r, 5))
  }
  assert.ok(resolveFrameTree)

  // Detach OOPIF before its getFrameTree response resolves.
  dbg.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 's1' })
  resolveFrameTree({ frameTree: { frame: { id: 'oopif-stale' }, childFrames: [] } })
  await new Promise((r) => setTimeout(r, 20))

  assert.equal(transport.getSessionForFrame('oopif-stale'), undefined)
  assert.deepEqual(transport.attachedFrameIds(), [])
  assert.deepEqual(attachedHooks, [])
})

test('waitForFrameSession returns immediately when debugger detaches instead of waiting full timeout', async () => {
  const { dbg, transport } = makeTransport()
  await transport.attach()

  const startedAt = Date.now()
  const waitPromise = transport.waitForFrameSession('missing-frame', 10_000)
  await new Promise((r) => setTimeout(r, 10))
  dbg.attached = false
  dbg.emit('detach', {}, 'target closed')

  const session = await waitPromise
  assert.equal(session, undefined)
  assert.ok(Date.now() - startedAt < 1_000)
})

test('acquireNetworkCollection cleans up Network.enable if released in flight and stops disable on re-acquire', async (t) => {
  const prevEnv = process.env[RADIUS_BROWSER_NETWORK_BUFFER_ENV]
  process.env[RADIUS_BROWSER_NETWORK_BUFFER_ENV] = '1'
  t.after(() => {
    if (prevEnv === undefined) delete process.env[RADIUS_BROWSER_NETWORK_BUFFER_ENV]
    else process.env[RADIUS_BROWSER_NETWORK_BUFFER_ENV] = prevEnv
  })

  // Case 1: OOPIF Network.enable starts, collector releases while enable is pending -> automatic Network.disable.
  const { dbg, transport } = makeTransport()
  await transport.attach()
  const release1 = await transport.acquireNetworkCollection()

  let resolveOopifEnable!: () => void
  dbg.onMethod('s1:Page.getFrameTree', async () => ({ frameTree: { frame: { id: 'oopif-1' } } }))
  dbg.onMethod('s1:Network.enable', () => new Promise<Record<string, unknown>>((resolve) => {
    resolveOopifEnable = () => resolve({})
  }))
  dbg.emit('message', {}, 'Target.attachedToTarget', { sessionId: 's1', targetInfo: { targetId: 't1' } })
  for (let i = 0; i < 40 && !resolveOopifEnable; i += 1) {
    await new Promise((r) => setTimeout(r, 5))
  }
  assert.ok(resolveOopifEnable)

  dbg.commands = []
  await release1()
  resolveOopifEnable()
  await new Promise((r) => setTimeout(r, 15))
  assert.ok(dbg.commands.some((c) => c.method === 'Network.disable' && c.sessionId === 's1'))

  // Case 2: Re-acquiring while Network.disable is iterating sessions aborts further Network.disable calls.
  dbg.onMethod('s1:Network.enable', async () => ({}))
  const releaseActive = await transport.acquireNetworkCollection()
  dbg.commands = []
  let resolveFirstDisable!: () => void
  let disableCount = 0
  dbg.onMethod('Network.disable', async () => {
    disableCount += 1
    if (disableCount === 1) {
      await new Promise<void>((resolve) => { resolveFirstDisable = resolve })
    }
    return {}
  })

  const releasingPromise = releaseActive()
  await new Promise((r) => setTimeout(r, 10))
  const release2 = await transport.acquireNetworkCollection()
  resolveFirstDisable()
  await releasingPromise

  assert.equal(disableCount, 1)
  await release2()
})
