import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { RadiusCliError, requestInstance } from '../src/client.js'
import { AutomationConnection } from '../src/connection.js'
import type { RadiusAutomationInstanceDescriptor } from '../src/protocol.js'

function makeTestEndpoint(name: string): { endpoint: string; cleanup: () => void } {
  if (process.platform === 'win32') {
    return {
      endpoint: `\\\\.\\pipe\\radius-cli-test-${name}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      cleanup: () => undefined,
    }
  }
  const dir = mkdtempSync(join(tmpdir(), 'radius-cli-conn-'))
  return {
    endpoint: join(dir, `${name}.sock`),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

function makeDescriptor(endpoint: string): RadiusAutomationInstanceDescriptor {
  return {
    appVersion: '9.9.9',
    channel: 'dev',
    endpoint,
    instanceId: 'test-instance',
    pid: process.pid,
    protocol: { min: 1, max: 1 },
    token: 'secret-token',
    updatedAt: new Date().toISOString(),
  }
}

test('AutomationConnection.open cleans up temporary listeners and handles requests cleanly', async () => {
  const { endpoint, cleanup } = makeTestEndpoint('open')
  const serverSockets: Socket[] = []
  const server = createServer((socket) => {
    serverSockets.push(socket)
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      for (const line of chunk.split('\n')) {
        if (!line.trim()) continue
        const req = JSON.parse(line) as { id: string }
        socket.write(`${JSON.stringify({ id: req.id, ok: true, value: { pong: true } })}\n`)
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(endpoint, resolve))

  try {
    const conn = await AutomationConnection.open(makeDescriptor(endpoint), 5_000)
    const internalSocket = (conn as unknown as { socket: Socket }).socket
    // Only AutomationConnection's own error listener should remain after open() settles.
    assert.equal(internalSocket.listenerCount('error'), 1)
    assert.equal(internalSocket.listenerCount('connect'), 0)

    const result = await conn.request('handshake', {}, 5_000)
    assert.deepEqual(result, { pong: true })

    conn.close()
    await assert.rejects(
      () => conn.request('handshake', {}, 5_000),
      (error: unknown) => error instanceof RadiusCliError && error.code === 'RADIUS_NOT_RUNNING',
    )
  } finally {
    for (const socket of serverSockets) socket.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    cleanup()
  }
})

test('AutomationConnection.open rejects cleanly when endpoint is unreachable', async () => {
  const { endpoint, cleanup } = makeTestEndpoint('missing')
  try {
    await assert.rejects(
      () => AutomationConnection.open(makeDescriptor(endpoint), 5_000),
      (error: unknown) => error instanceof RadiusCliError && error.code === 'RADIUS_NOT_RUNNING',
    )
  } finally {
    cleanup()
  }
})

test('AutomationConnection.request cleans up pending state if socket write throws', async () => {
  const { endpoint, cleanup } = makeTestEndpoint('write-throw')
  const serverSockets: Socket[] = []
  const server = createServer((socket) => {
    serverSockets.push(socket)
  })
  await new Promise<void>((resolve) => server.listen(endpoint, resolve))

  try {
    const conn = await AutomationConnection.open(makeDescriptor(endpoint), 5_000)
    const internal = conn as unknown as { socket: Socket; pending: Map<string, unknown> }
    internal.socket.write = () => {
      throw new Error('EPIPE broken pipe')
    }

    await assert.rejects(
      () => conn.request('handshake', {}, 5_000),
      (error: unknown) => error instanceof RadiusCliError && error.code === 'RADIUS_NOT_RUNNING' && /EPIPE/.test(error.message),
    )
    assert.equal(internal.pending.size, 0)
    conn.close()
  } finally {
    for (const socket of serverSockets) socket.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    cleanup()
  }
})

test('requestInstance fails promptly when server closes the socket before answering', async () => {
  const { endpoint, cleanup } = makeTestEndpoint('early-close')
  const server = createServer((socket) => {
    socket.once('data', () => {
      socket.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(endpoint, resolve))

  try {
    const started = Date.now()
    await assert.rejects(
      () => requestInstance(makeDescriptor(endpoint), 'handshake', {}, 20_000),
      (error: unknown) => error instanceof RadiusCliError && error.code === 'RADIUS_NOT_RUNNING',
    )
    assert.ok(Date.now() - started < 2_000, 'expected prompt failure on premature socket close')
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    cleanup()
  }
})
