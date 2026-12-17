import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { connect as tcpConnect } from 'node:net'
import test from 'node:test'

import { BrowserHarnessRpcServer } from '../../src/main/features/browser-harness/rpc/browser-harness-rpc-core.ts'
import { browserHarnessRpcRequest } from '../../src/main/lib/browser-use/rpc.ts'

test('BrowserHarnessRpcServer.close aborts in-flight ensureStarted cleanly and allows restart', async () => {
  const server = new BrowserHarnessRpcServer(async () => ({ ok: true }))
  const startPromise = server.ensureStarted()
  server.close()

  await assert.rejects(() => startPromise, /closed before listening/)

  // Server remains restartable after closing mid-startup.
  const config = await server.ensureStarted()
  try {
    const res = await browserHarnessRpcRequest(config, 'browser_ping', {}, null)
    assert.deepEqual(res, { ok: true })
  } finally {
    server.close()
  }
})

test('BrowserHarnessRpcServer handles truncated request bodies and post-header stream errors safely', async () => {
  const server = new BrowserHarnessRpcServer(
    async () => ({ ok: true }),
    (_targetId, send) => {
      send({ ok: true })
      throw new Error('stream failure after headers')
    },
  )
  const config = await server.ensureStarted()
  try {
    // 1. Client disconnects mid-POST body before finishing -> server rejects body read cleanly and stays healthy.
    const url = new URL(config.url)
    const sock = tcpConnect(Number(url.port), url.hostname)
    await new Promise<void>((resolve, reject) => {
      sock.once('error', reject)
      sock.once('connect', () => {
        sock.write(
          `POST /rpc HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${config.token}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"partial":`,
          () => {
            sock.destroy()
            resolve()
          },
        )
      })
    })
    await new Promise((r) => setTimeout(r, 20))

    // 2. subscribeGeometry throwing after writing a chunk does not trigger ERR_HTTP_HEADERS_SENT crash.
    const streamRes = await fetch(new URL('/recording-geometry?targetId=t1', config.url), {
      headers: { authorization: `Bearer ${config.token}` },
    }).catch(() => null)
    if (streamRes?.body) await streamRes.body.cancel().catch(() => {})

    // Server still responds normally afterwards.
    const ok = await browserHarnessRpcRequest(config, 'browser_ping', {}, null)
    assert.deepEqual(ok, { ok: true })
  } finally {
    server.close()
  }
})

test('browserHarnessRpcRequest settles promptly on premature response close, stalled body stream, and large payloads', async (t) => {
  let mode: 'truncate' | 'stall' | 'large' = 'truncate'
  const rawServer = createServer((_req, res) => {
    if (mode === 'truncate') {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '500' })
      res.write('{"jsonrpc":"2.0","id":"1","res')
      res.socket?.destroy()
      return
    }
    if (mode === 'stall') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{"jsonrpc":"2.0"')
      // Never finish or send more bytes.
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ jsonrpc: '2.0', id: '1', result: { payload: 'x'.repeat(256_000) } }))
  })
  await new Promise<void>((resolve, reject) => {
    rawServer.once('error', reject)
    rawServer.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => {
    rawServer.closeAllConnections?.()
    rawServer.close()
  })
  const addr = rawServer.address()
  assert(addr && typeof addr !== 'string')
  const endpoint = { url: `http://127.0.0.1:${addr.port}/rpc`, token: 'tok' }

  // 1. Truncated stream rejects promptly instead of hanging.
  const t1 = Date.now()
  await assert.rejects(
    () => browserHarnessRpcRequest(endpoint, 'browser_state', {}, null, 5_000),
    /aborted|closed prematurely|socket hang up/i,
  )
  assert.ok(Date.now() - t1 < 1_000)

  // 2. Stalled stream hits overall request deadline cleanly.
  mode = 'stall'
  const t2 = Date.now()
  await assert.rejects(
    () => browserHarnessRpcRequest(endpoint, 'browser_state', {}, null, 40),
    /timed out/,
  )
  assert.ok(Date.now() - t2 < 1_000)

  // 3. Large multi-chunk payload joins and parses cleanly.
  mode = 'large'
  const largeRes = await browserHarnessRpcRequest(endpoint, 'browser_state', {}, null, 5_000) as { payload: string }
  assert.equal(largeRes.payload.length, 256_000)
})
