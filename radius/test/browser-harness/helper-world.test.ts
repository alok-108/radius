import test from 'node:test'
import assert from 'node:assert/strict'

import type { CdpTransport } from '../../src/main/features/browser-harness/page-session/cdp-transport.ts'
import { HelperWorld } from '../../src/main/features/browser-harness/page-session/helper-world.ts'

function createFakeTransport() {
  const calls: Array<{ kind: string; method?: string; contextId?: number; sessionId?: string }> = []
  let nextContextId = 100
  let createWorldCalls = 0
  let addScriptCalls = 0
  const waiters: Array<() => void> = []

  const transport = {
    attach: async () => {
      calls.push({ kind: 'attach' })
    },
    getMainFrameId: async () => 'main-frame',
    invalidateMainFrameId: () => {
      calls.push({ kind: 'invalidateMainFrameId' })
    },
    waitForLifecycleOrDelay: async () => {
      calls.push({ kind: 'waitForLifecycleOrDelay' })
    },
    sendBestEffort: async (method: string, _params: Record<string, unknown> = {}, sessionId?: string) => {
      calls.push({ kind: 'sendBestEffort', method, sessionId })
      if (method === 'Page.addScriptToEvaluateOnNewDocument') {
        addScriptCalls += 1
        return { identifier: `script-${addScriptCalls}` }
      }
      return {}
    },
    sendJson: async (method: string, _params: Record<string, unknown> = {}, sessionId?: string) => {
      calls.push({ kind: 'sendJson', method, sessionId })
      if (method === 'Page.createIsolatedWorld') {
        createWorldCalls += 1
        return { executionContextId: nextContextId++ }
      }
      return {}
    },
    send: async (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<{ result: { value: unknown } }> => {
      const contextId = typeof params.contextId === 'number' ? params.contextId : undefined
      calls.push({ kind: 'send', method, contextId, sessionId })
      return { result: { value: 'ok' } }
    },
  }

  return {
    calls,
    getCreateWorldCalls: () => createWorldCalls,
    getAddScriptCalls: () => addScriptCalls,
    waiters,
    transport: transport as unknown as CdpTransport,
    raw: transport,
  }
}

test('concurrent ensureMainWorldContext calls create one isolated world and wait for helper install', async () => {
  const fake = createFakeTransport()
  let installStarted!: () => void
  const installStartedPromise = new Promise<void>(resolve => { installStarted = resolve })
  let releaseInstall!: () => void
  const installGate = new Promise<void>(resolve => { releaseInstall = resolve })

  fake.raw.send = async (method: string, params: Record<string, unknown> = {}, sessionId?: string) => {
    const contextId = typeof params.contextId === 'number' ? params.contextId : undefined
    fake.calls.push({ kind: 'send', method, contextId, sessionId })
    if (contextId !== undefined && fake.calls.filter(c => c.kind === 'send' && c.contextId === contextId).length === 1) {
      installStarted()
      await installGate
    }
    return { result: { value: 'ok' } }
  }

  const helper = new HelperWorld(fake.transport)
  const first = helper.ensureMainWorldContext()
  const second = helper.ensureMainWorldContext()
  await installStartedPromise

  let secondResolvedEarly = false
  void second.then(() => { secondResolvedEarly = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(secondResolvedEarly, false, 'second caller must wait until helper bootstrap completes')
  assert.equal(fake.getAddScriptCalls(), 1)
  assert.equal(fake.getCreateWorldCalls(), 1)

  releaseInstall()
  const [id1, id2] = await Promise.all([first, second])
  assert.equal(id1, 100)
  assert.equal(id2, 100)
})

test('failed helper bootstrap during ensureMainWorldContext does not cache a broken contextId', async () => {
  const fake = createFakeTransport()
  let failInstall = true
  fake.raw.send = async (_method: string, params: Record<string, unknown> = {}) => {
    if (failInstall) {
      failInstall = false
      throw new Error('Execution context was destroyed.')
    }
    return { result: { value: params.contextId } }
  }

  const helper = new HelperWorld(fake.transport)
  await assert.rejects(helper.ensureMainWorldContext(), /Execution context was destroyed/)
  const recovered = await helper.ensureMainWorldContext()
  assert.equal(recovered, 101)
  assert.equal(fake.getCreateWorldCalls(), 2)
})

test('main-frame reset and detach during in-flight world creation prevent stale caching', async () => {
  const fake = createFakeTransport()
  let releaseWorldCreate!: () => void
  let blockFirstWorld = true
  const worldBlocked = new Promise<void>(resolve => { releaseWorldCreate = resolve })

  let nextId = 200
  fake.raw.sendJson = async (method: string) => {
    if (method === 'Page.createIsolatedWorld' && blockFirstWorld) {
      blockFirstWorld = false
      await worldBlocked
      return { executionContextId: 200 }
    }
    return { executionContextId: ++nextId }
  }

  const helper = new HelperWorld(fake.transport)
  const stale = helper.ensureMainWorldContext()
  await new Promise(resolve => setImmediate(resolve))

  helper.onMainFrameReset()
  const fresh = await helper.ensureMainWorldContext()
  assert.equal(fresh, 201)

  releaseWorldCreate()
  await stale

  // Subsequent lookup must still return the fresh context (201), not stale 200.
  assert.equal(await helper.ensureMainWorldContext(), 201)

  // Detach during an in-flight bootstrap must leave helperRegistered false so
  // a later attach re-registers Page.addScriptToEvaluateOnNewDocument.
  const beforeDetachAdds = fake.getAddScriptCalls()
  let releaseAddScript!: () => void
  let blockAddScript = true
  const addScriptBlocked = new Promise<void>(resolve => { releaseAddScript = resolve })
  const originalBestEffort = fake.raw.sendBestEffort
  fake.raw.sendBestEffort = async (method: string, params: Record<string, unknown> = {}, sessionId?: string) => {
    if (method === 'Page.addScriptToEvaluateOnNewDocument' && blockAddScript) {
      blockAddScript = false
      await addScriptBlocked
    }
    return originalBestEffort(method, params, sessionId)
  }

  helper.onDetach()
  const stalledAttach = helper.ensureMainWorldContext()
  await new Promise(resolve => setImmediate(resolve))
  helper.onDetach()
  releaseAddScript()
  await stalledAttach

  await helper.ensureHelperInstalled()
  assert.equal(fake.getAddScriptCalls() > beforeDetachAdds, true)
})

test('concurrent stale-context retries across OOPIF and main world preserve newer contexts', async () => {
  const fake = createFakeTransport()
  let failOldFrameCalls = false
  fake.raw.send = async (_method: string, params: Record<string, unknown> = {}) => {
    if (params.contextId === 100 && failOldFrameCalls) {
      throw new Error('Execution context was destroyed.')
    }
    return { result: { value: params.contextId } }
  }

  const helper = new HelperWorld(fake.transport)
  // Warm up OOPIF context 100 and main-world context 101.
  assert.equal(await helper.callHelperInFrame('s1', 'f1', 'ping', []), 100)
  assert.equal(await helper.evaluatePageFunction('1'), 101)

  // Simulate two concurrent OOPIF calls failing on stale context 100.
  failOldFrameCalls = true
  const [r1, r2] = await Promise.all([
    helper.callHelperInFrame('s1', 'f1', 'ping', []),
    helper.callHelperInFrame('s1', 'f1', 'ping', []),
  ])
  assert.equal(r1, 102)
  assert.equal(r2, 102)
  assert.equal(fake.getCreateWorldCalls(), 3, 'concurrent OOPIF stale retries should create one replacement world')

  // Simulate two concurrent main-world calls failing on stale context 101.
  fake.raw.send = async (_method: string, params: Record<string, unknown> = {}) => {
    if (params.contextId === 101) {
      throw new Error('Execution context was destroyed.')
    }
    return { result: { value: params.contextId } }
  }
  const [m1, m2] = await Promise.all([
    helper.evaluatePageFunction('1'),
    helper.evaluatePageFunction('2'),
  ])
  assert.equal(m1, 103)
  assert.equal(m2, 103)
  assert.equal(fake.getCreateWorldCalls(), 4, 'concurrent main-world stale retries should create one replacement world')
})
