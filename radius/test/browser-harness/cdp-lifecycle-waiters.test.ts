import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'

import { CdpTransport } from '../../src/main/features/browser-harness/page-session/cdp-transport.ts'

class FakeDebugger extends EventEmitter {
  attached = false
  isAttached(): boolean { return this.attached }
  attach(): void { this.attached = true }
  detach(): void { this.attached = false }
  async sendCommand(_method?: string): Promise<Record<string, unknown>> { return {} }
}

function makeTransport() {
  const dbg = new FakeDebugger()
  const wc = { id: 1, debugger: dbg, isDestroyed: () => false } as unknown as WebContents
  return { dbg, transport: new CdpTransport(wc) }
}

function pendingWaiters(transport: CdpTransport): number {
  return (transport as unknown as { lifecycleWaiters: Set<unknown> }).lifecycleWaiters.size
}

// Long enough that the test would hang visibly if the waiter were left to its timer.
const LONG_TIMEOUT_MS = 30_000

async function settlesQuickly(promise: Promise<void>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const result = await Promise.race([
    promise.then(() => true),
    new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), 200) }),
  ])
  clearTimeout(timer)
  return result
}

test('detach() releases pending lifecycle waiters', async () => {
  const { transport } = makeTransport()
  await transport.attach()

  const loadWait = transport.waitForLifecycleOrDelay('load', LONG_TIMEOUT_MS)
  const domWait = transport.waitForLifecycleOrDelay('domcontentloaded', LONG_TIMEOUT_MS)
  assert.equal(pendingWaiters(transport), 2)

  await transport.detach()

  assert.equal(await settlesQuickly(loadWait), true, 'load waiter should resolve on detach')
  assert.equal(await settlesQuickly(domWait), true, 'domcontentloaded waiter should resolve on detach')
  assert.equal(pendingWaiters(transport), 0)
})

test('debugger detach event releases pending lifecycle waiters', async () => {
  const { dbg, transport } = makeTransport()
  await transport.attach()

  const loadWait = transport.waitForLifecycleOrDelay('load', LONG_TIMEOUT_MS)
  assert.equal(pendingWaiters(transport), 1)

  // Chromium-side detach (tab closed, renderer crashed).
  dbg.attached = false
  dbg.emit('detach', {}, 'target closed')

  assert.equal(await settlesQuickly(loadWait), true, 'waiter should resolve on debugger detach')
  assert.equal(pendingWaiters(transport), 0)
})

test('main-frame navigation still keeps waiters pending until the lifecycle event', async () => {
  const { dbg, transport } = makeTransport()
  await transport.attach()

  const loadWait = transport.waitForLifecycleOrDelay('load', LONG_TIMEOUT_MS)
  dbg.emit('message', {}, 'Page.frameStartedLoading', { frameId: 'main-frame' })
  assert.equal(await settlesQuickly(loadWait), false, 'navigation reset must not release the waiter')
  assert.equal(pendingWaiters(transport), 1)

  dbg.emit('message', {}, 'Page.loadEventFired', {})
  assert.equal(await settlesQuickly(loadWait), true)
  assert.equal(pendingWaiters(transport), 0)
})

test('concurrent attach() calls share one domain-enablement pass', async () => {
  const dbg = new FakeDebugger()
  const commands: string[] = []
  let releasePageEnable!: () => void
  const pageEnableBlocked = new Promise<void>(resolve => { releasePageEnable = resolve })
  dbg.sendCommand = async (method: string) => {
    commands.push(method)
    if (method === 'Page.enable') await pageEnableBlocked
    return {}
  }
  const wc = { id: 1, debugger: dbg, isDestroyed: () => false } as unknown as WebContents
  const transport = new CdpTransport(wc)

  const first = transport.attach()
  const second = transport.attach()
  await new Promise(resolve => setImmediate(resolve))

  assert.deepEqual(commands, ['Page.enable'])
  releasePageEnable()
  await Promise.all([first, second])

  assert.deepEqual(commands, [
    'Page.enable',
    'Runtime.enable',
    'DOM.enable',
    'Target.setAutoAttach',
    'Page.setLifecycleEventsEnabled',
  ])
})

test('detach during domain enablement does not poison domainsEnabled for future re-attach', async () => {
  const dbg = new FakeDebugger()
  const commands: string[] = []
  let releaseFirstEnable!: () => void
  let blockFirst = true
  const firstEnableBlocked = new Promise<void>(resolve => { releaseFirstEnable = resolve })
  dbg.sendCommand = async (method: string) => {
    commands.push(method)
    if (method === 'Page.enable' && blockFirst) {
      blockFirst = false
      await firstEnableBlocked
    }
    return {}
  }
  const wc = { id: 1, debugger: dbg, isDestroyed: () => false } as unknown as WebContents
  const transport = new CdpTransport(wc)

  const staleAttach = transport.attach()
  await new Promise(resolve => setImmediate(resolve))

  // Detach while Page.enable is in flight, then immediately re-attach.
  await transport.detach()
  assert.equal(dbg.isAttached(), false)

  const freshAttach = transport.attach()
  assert.equal(dbg.isAttached(), true)

  // Now let the first (stale) Page.enable resolve; it must neither mark
  // domainsEnabled prematurely nor clobber the fresh attach's promise.
  releaseFirstEnable()
  await Promise.all([staleAttach, freshAttach])

  const domainEnableCount = commands.filter(method => method === 'Page.setLifecycleEventsEnabled').length
  assert.equal(domainEnableCount, 1, 'only the active generation should complete domain setup')

  commands.length = 0
  await transport.attach()
  assert.equal(commands.length, 0, 'subsequent attach reuses the cleanly enabled session')

  // If detach fires again before another attach, domains must be re-enabled.
  await transport.detach()
  await transport.attach()
  assert.equal(commands.includes('Page.enable'), true)
})
