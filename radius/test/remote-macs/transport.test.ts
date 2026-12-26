import assert from 'node:assert/strict'
import test from 'node:test'

import {
  createCloudRelayHostTransport,
  createSshHostTransport,
  type MinimalWebSocketClient,
} from '../../src/main/lib/remote-macs/transport.ts'

function fakeWebSocket(options: {
  onSend?: (data: string) => void
  emitCloseOnCloseCall?: boolean
  deferOpen?: boolean
} = {}) {
  let openHandler: (() => void) | undefined
  let messageHandler: ((data: string) => void) | undefined
  let closeHandler: (() => void) | undefined
  let errorHandler: ((err: Error) => void) | undefined
  let closeCalls = 0

  const ws: MinimalWebSocketClient = {
    send(data) {
      options.onSend?.(data)
    },
    close() {
      closeCalls += 1
      if (options.emitCloseOnCloseCall !== false) closeHandler?.()
    },
    onOpen(handler) {
      openHandler = handler
      if (!options.deferOpen) queueMicrotask(() => openHandler?.())
    },
    onMessage(handler) {
      messageHandler = handler
    },
    onClose(handler) {
      closeHandler = handler
    },
    onError(handler) {
      errorHandler = handler
    },
  }

  return {
    ws,
    triggerOpen: () => openHandler?.(),
    triggerMessage: (msg: unknown) => messageHandler?.(JSON.stringify(msg)),
    triggerError: (err: Error) => errorHandler?.(err),
    triggerClose: () => closeHandler?.(),
    closeCalls: () => closeCalls,
  }
}

test('close during in-flight ensureConnected aborts cleanly and closes any newly created socket', async () => {
  let wsCreated = 0
  let tokenResolve!: (value: string | null) => void
  const fake = fakeWebSocket()

  const transport = createCloudRelayHostTransport({
    vmId: 'vm_aaaaaaaaaaaaaaaaaaaaaaaa',
    name: 'cloud-1',
    relayWsUrl: 'wss://relay.example.com',
    getWorkOSAccessToken: () => new Promise((resolve) => {
      tokenResolve = resolve
    }),
    connectWebSocket: () => {
      wsCreated += 1
      return fake.ws
    },
  })

  const healthPromise = transport.health!()
  await new Promise((resolve) => setTimeout(resolve, 5))
  transport.close()
  tokenResolve('token-123')

  await assert.rejects(healthPromise, /disconnected/i)
  assert.equal(wsCreated, 0)

  // Also verify cancellation after connectWebSocket started waiting on open.
  const delayed = fakeWebSocket({ deferOpen: true })
  const transport2 = createCloudRelayHostTransport({
    vmId: 'vm_aaaaaaaaaaaaaaaaaaaaaaaa',
    name: 'cloud-2',
    relayWsUrl: 'wss://relay.example.com',
    getWorkOSAccessToken: async () => 'token-123',
    connectWebSocket: () => delayed.ws,
  })
  const pending = transport2.health!()
  await new Promise((resolve) => setTimeout(resolve, 5))
  transport2.close()
  delayed.triggerOpen()

  await assert.rejects(pending, /disconnected/i)
  assert.equal(delayed.closeCalls(), 1)
})

test('close rejects pending RPCs, terminates active handles, and cleans up WebRTC even without onClose', async () => {
  const fake = fakeWebSocket({
    emitCloseOnCloseCall: false,
    onSend: (raw) => {
      const msg = JSON.parse(raw) as { type: string; requestId?: string; method?: string; vmId: string }
      if (msg.type === 'rpc.request' && msg.method === 'spawn') {
        queueMicrotask(() => {
          fake.triggerMessage({ type: 'rpc.response', requestId: msg.requestId, vmId: msg.vmId, ok: true })
        })
      }
    },
  })

  const transport = createCloudRelayHostTransport({
    vmId: 'vm_bbbbbbbbbbbbbbbbbbbbbbbb',
    name: 'cloud-vm',
    relayWsUrl: 'wss://relay.example.com',
    getWorkOSAccessToken: async () => 'token-123',
    connectWebSocket: () => fake.ws,
  })

  const execPromise = transport.exec('sleep', ['10'])
  const rtc = await transport.openWebRtcSignaling!()
  const offerPromise = rtc.sendOffer('v=0\r\n', 5_000)

  await new Promise((resolve) => setTimeout(resolve, 10))
  transport.close()

  const execResult = await execPromise
  assert.equal(execResult.exitCode, null)
  await assert.rejects(offerPromise, /disconnected/i)
  await assert.rejects(rtc.sendOffer('v=0\r\n', 5_000), /disconnected/i)
  rtc.close()
  await assert.rejects(rtc.sendOffer('v=0\r\n', 5_000), /closed/i)
})

test('sendRpc, WebRTC sendOffer, and post-open socket errors fail cleanly without hanging', async () => {
  let failSend = false
  const fake = fakeWebSocket({
    onSend: (raw) => {
      const msg = JSON.parse(raw) as { type: string }
      if (failSend && (msg.type === 'rpc.request' || msg.type === 'webrtc.offer')) {
        throw new Error('socket send failed')
      }
    },
  })

  const transport = createCloudRelayHostTransport({
    vmId: 'vm_cccccccccccccccccccccccc',
    name: 'cloud-vm',
    relayWsUrl: 'wss://relay.example.com',
    getWorkOSAccessToken: async () => 'token-123',
    connectWebSocket: () => fake.ws,
  })

  failSend = true
  await assert.rejects(transport.health!(), /socket send failed/)
  const rtc = await transport.openWebRtcSignaling!()
  await assert.rejects(rtc.sendOffer('v=0\r\n', 5_000), /socket send failed/)

  // Once connected, an async WebSocket error fails any pending RPC instead of leaving it hung.
  failSend = false
  const inFlightHealth = transport.health!()
  await new Promise((resolve) => setTimeout(resolve, 5))
  fake.triggerError(new Error('unexpected EOF'))
  await assert.rejects(inFlightHealth, /unexpected EOF/)
  transport.close()
})

test('SSH host transport spawn exposes endStdin and survives early child exit', async () => {
  const prevSsh = process.env.RADIUS_SSH
  process.env.RADIUS_SSH = process.execPath
  try {
    const transport = createSshHostTransport({
      name: 'local-fake',
      target: 'local-fake',
    })

    const handle = await transport.spawn('ignored')
    const exited = new Promise<number | null>((resolve) => {
      handle.once('exit', (code) => resolve(code))
    })
    const exitCode = await exited
    handle.writeStdin('ignored\n')
    assert.equal(typeof handle.endStdin, 'function')
    handle.endStdin!()
    assert.ok(exitCode === null || typeof exitCode === 'number')
    transport.close()
  } finally {
    if (prevSsh === undefined) delete process.env.RADIUS_SSH
    else process.env.RADIUS_SSH = prevSsh
  }
})
