import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BrowserHarnessRpcServer } from '../../src/main/features/browser-harness/rpc/browser-harness-rpc-core.ts'
import { browserHarnessRpcRequest } from '../../src/main/lib/browser-use/rpc.ts'
import { browserHarnessRpcRequest as piBrowserHarnessRpcRequest } from '../../src/main/lib/pi/runtime-extension/browser-harness/rpc-client.ts'

async function postRpc(url: string, token: string | null, body: unknown): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  })
}

test('browser harness RPC bridge requires auth and preserves JSON-RPC correlation', async () => {
  const calls: unknown[] = []
  const server = new BrowserHarnessRpcServer(async (payload) => {
    calls.push(payload)
    return { echoed: payload.method }
  })
  try {
    const config = await server.ensureStarted()
    const denied = await postRpc(config.url, null, {
      jsonrpc: '2.0',
      id: 'denied',
      method: 'browser_state',
    })
    assert.equal(denied.status, 401)
    assert.equal(calls.length, 0)

    const allowed = await postRpc(config.url, config.token, {
      jsonrpc: '2.0',
      id: 'request-1',
      method: 'browser_state',
      params: { input: {} },
    })
    assert.equal(allowed.status, 200)
    assert.deepEqual(await allowed.json(), {
      jsonrpc: '2.0',
      id: 'request-1',
      result: { echoed: 'browser_state' },
    })
    assert.deepEqual(calls, [{
      method: 'browser_state',
      params: { input: {} },
    }])
  } finally {
    server.close()
  }
})

test('browser harness RPC bridge returns structured errors instead of process exceptions', async () => {
  const server = new BrowserHarnessRpcServer(async () => {
    throw new Error('boom')
  })
  try {
    const config = await server.ensureStarted()
    const response = await postRpc(config.url, config.token, {
      jsonrpc: '2.0',
      id: 'request-2',
      method: 'browser_run',
    })

    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), {
      jsonrpc: '2.0',
      id: null,
      error: {
        code: -32000,
        message: 'boom',
      },
    })
  } finally {
    server.close()
  }
})

test('the shared RPC client authenticates, carries input and context, and surfaces server and HTTP errors', async () => {
  const calls: unknown[] = []
  const server = new BrowserHarnessRpcServer(async (payload) => {
    calls.push(payload)
    if (payload.method === 'browser_run') throw new Error('boom')
    return { echoed: payload.method }
  })
  try {
    const config = await server.ensureStarted()

    assert.deepEqual(
      await browserHarnessRpcRequest(config, 'browser_state', { a: 1 }, { conversationId: 'chat' }),
      { echoed: 'browser_state' },
    )
    assert.deepEqual(calls, [{ method: 'browser_state', params: { input: { a: 1 }, context: { conversationId: 'chat' } } }])

    await assert.rejects(browserHarnessRpcRequest(config, 'browser_run', {}, null), /^Error: boom$/)
    await assert.rejects(
      browserHarnessRpcRequest({ ...config, token: 'wrong' }, 'browser_state', {}, null),
      /Browser harness RPC failed with HTTP 401\./,
    )
    assert.equal(calls.length, 2)
    await assert.rejects(
      browserHarnessRpcRequest({ url: 'not a url', token: config.token }, 'browser_state', {}, null),
      /Browser harness RPC URL is invalid\./,
    )
  } finally {
    server.close()
  }
})

test('the shared RPC client gives each method its socket timeout and fails the call when it fires', async (t) => {
  const requests: Array<EventEmitter & { timeout: unknown }> = []
  t.mock.method(http, 'request', (options: { timeout?: number }) => {
    const request = Object.assign(new EventEmitter(), {
      timeout: options.timeout,
      end: () => {},
      destroy: (error: Error) => { request.emit('error', error) },
    })
    requests.push(request)
    return request
  })
  const endpoint = { url: 'http://127.0.0.1:1/rpc', token: 'token' }
  const call = (method: string, input: unknown = {}, timeoutMs?: number) => {
    const pending = browserHarnessRpcRequest(endpoint, method, input, null, timeoutMs)
    pending.catch(() => {})
    return pending
  }

  call('browser_state')
  call('browser_claim_tab')
  call('figma_copy_svg')
  call('browser_run', { timeoutMs: 5_000 })
  const explicit = call('browser_state', {}, 1_234)

  assert.deepEqual(requests.map(request => request.timeout), [35_000, 45_000, 120_000, 20_000, 1_234])
  requests[4].emit('timeout')
  await assert.rejects(explicit, /Browser harness RPC request timed out\./)
})

test('the Pi RPC client reads its endpoint from the environment and sends the runtime browser context', async (t) => {
  const calls: unknown[] = []
  const server = new BrowserHarnessRpcServer(async (payload) => {
    calls.push(payload)
    return { ok: true }
  })
  const names = ['INSPECTOR_BROWSER_HARNESS_RPC_URL', 'INSPECTOR_BROWSER_HARNESS_RPC_TOKEN', 'INSPECTOR_PI_RUNTIME_OPTIONS_FILE'] as const
  const saved = names.map(name => [name, process.env[name]] as const)
  const directory = mkdtempSync(join(tmpdir(), 'radius-pi-rpc-'))
  t.after(() => {
    server.close()
    rmSync(directory, { recursive: true, force: true })
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
  for (const name of names) delete process.env[name]

  await assert.rejects(piBrowserHarnessRpcRequest('browser_state', {}), /not configured for this Pi session/)

  const config = await server.ensureStarted()
  process.env.INSPECTOR_BROWSER_HARNESS_RPC_URL = config.url
  process.env.INSPECTOR_BROWSER_HARNESS_RPC_TOKEN = config.token
  process.env.INSPECTOR_PI_RUNTIME_OPTIONS_FILE = join(directory, 'runtime-options.json')
  writeFileSync(process.env.INSPECTOR_PI_RUNTIME_OPTIONS_FILE, JSON.stringify({ browserHarness: { conversationId: 'chat' } }))

  assert.deepEqual(await piBrowserHarnessRpcRequest('browser_state', { a: 1 }), { ok: true })
  assert.deepEqual(calls, [{ method: 'browser_state', params: { input: { a: 1 }, context: { conversationId: 'chat' } } }])
})

test('geometry subscriptions require auth and release listeners on disconnect and server shutdown', async () => {
  let calls = 0, disposed = 0
  const server = new BrowserHarnessRpcServer(async () => null, (targetId, send) => {
    calls++
    assert.equal(targetId, 'target-1')
    send({ revisions: [], throughMs: 123 })
    return () => { disposed++ }
  })
  try {
    const config = await server.ensureStarted()
    const url = new URL('/recording-geometry?targetId=target-1', config.url)
    assert.equal((await fetch(url)).status, 401)
    assert.equal(calls, 0)
    const controller = new AbortController()
    const response = await fetch(url, { headers: { authorization: `Bearer ${config.token}` }, signal: controller.signal })
    assert.match(response.headers.get('content-type')!, /ndjson/)
    const reader = response.body!.getReader()
    assert.deepEqual(JSON.parse(new TextDecoder().decode((await reader.read()).value)), { revisions: [], throughMs: 123 })
    controller.abort()
    for (let i = 0; i < 50 && disposed === 0; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(disposed, 1)
    const second = await fetch(url, { headers: { authorization: `Bearer ${config.token}` } })
    server.close()
    await second.body!.cancel()
    for (let i = 0; i < 50 && disposed < 2; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(disposed, 2)
  } finally { server.close() }
})

test('an initial geometry history larger than the HTTP high-water mark remains readable', async () => {
  const history = { revisions: Array.from({ length: 512 }, (_, revision) => ({ revision, changedAtMs: revision,
    updating: false, viewport: { width: 1024, height: 640 }, scale: 0.5, zoomFactor: 1 })), throughMs: 999 }
  const server = new BrowserHarnessRpcServer(async () => null, (_, send) => { send(history); return () => {} })
  const controller = new AbortController()
  try {
    const config = await server.ensureStarted()
    const response = await fetch(new URL('/recording-geometry?targetId=A', config.url), {
      headers: { authorization: `Bearer ${config.token}` }, signal: controller.signal,
    })
    const reader = response.body!.getReader()
    let text = ''
    while (!text.includes('\n')) {
      const chunk = await reader.read()
      assert.equal(chunk.done, false)
      text += new TextDecoder().decode(chunk.value)
    }
    assert.deepEqual(JSON.parse(text), history)
  } finally { controller.abort(); server.close() }
})
