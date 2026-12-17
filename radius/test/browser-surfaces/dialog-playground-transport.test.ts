import assert from 'node:assert/strict'
import test from 'node:test'

import { installRadiusCoreSurfaceBrowserShellShim } from '../../src/renderer/features/radius-core-surfaces/browser-shell-shim'
import type { DialogPlaygroundRequest, DialogPlaygroundResult } from '../../src/shared/dialogs/playground'
import { RADIUS_CORE_SURFACES, buildRadiusCoreExtensionSurfaceUrl } from '../../src/shared/radius-core-surfaces'
import {
  getRadiusCoreSurfaceAllowedHostChannels,
  getRadiusCoreSurfaceAllowedPageChannels,
  getRadiusCoreSurfaceAllowedRequestPaths,
  getRadiusCoreSurfaceAllowedSubscriptionPaths,
} from '../../src/shared/radius-core-surfaces/capabilities'
import {
  RADIUS_CORE_API_READY_CHANNEL,
  RADIUS_CORE_API_READY_REQUEST_CHANNEL,
  RADIUS_CORE_API_REQUEST_CHANNEL,
  RADIUS_CORE_API_RESPONSE_CHANNEL,
  RADIUS_CORE_API_EVENT_CHANNEL,
  RADIUS_CORE_API_SUBSCRIBE_CHANNEL,
  RADIUS_CORE_API_UNSUBSCRIBE_CHANNEL,
  type RadiusCoreApiRequest,
} from '../../src/shared/radius-core-surfaces/api-bridge'

test('every API-enabled surface declares the transport channels needed for its handshake and responses', () => {
  for (const { name } of RADIUS_CORE_SURFACES) {
    const subscriptions = getRadiusCoreSurfaceAllowedSubscriptionPaths(name)
    if (!getRadiusCoreSurfaceAllowedRequestPaths(name).length && !subscriptions.length) continue
    const pageChannels = getRadiusCoreSurfaceAllowedPageChannels(name)
    const hostChannels = getRadiusCoreSurfaceAllowedHostChannels(name)
    for (const channel of [RADIUS_CORE_API_READY_REQUEST_CHANNEL, RADIUS_CORE_API_REQUEST_CHANNEL]) {
      assert.ok(pageChannels.includes(channel), `${name} must allow page → host ${channel}`)
    }
    for (const channel of [RADIUS_CORE_API_READY_CHANNEL, RADIUS_CORE_API_RESPONSE_CHANNEL]) {
      assert.ok(hostChannels.includes(channel), `${name} must allow host → page ${channel}`)
    }
    if (subscriptions.length) {
      assert.ok(pageChannels.includes(RADIUS_CORE_API_SUBSCRIBE_CHANNEL), `${name} must allow subscriptions`)
      assert.ok(pageChannels.includes(RADIUS_CORE_API_UNSUBSCRIBE_CHANNEL), `${name} must allow unsubscribe`)
      assert.ok(hostChannels.includes(RADIUS_CORE_API_EVENT_CHANNEL), `${name} must allow events`)
    }
  }
})

type PlaygroundWindow = {
  location: URL
  crypto: Crypto
  setTimeout: (callback: () => void, delay: number) => number
  setInterval: (callback: () => void, delay: number) => number
  clearTimeout: (id: number) => void
  clearInterval: (id: number) => void
  __electronContentViewPagePostMessage: (channel: string, payload: unknown) => void
  __dispatchContentViewPageMessage?: (channel: string, payload: unknown) => boolean
  contentViewPage?: { postMessage: (channel: string, payload: unknown) => void }
  chrome?: { corona: { ready: Promise<{ hostReady: boolean }> } }
  browserShell?: { dialogPlayground: {
    show: (request: DialogPlaygroundRequest) => Promise<DialogPlaygroundResult>
    cancel: () => Promise<boolean>
  } }
}

for (const [index, url] of ['radius://dialog-playground/', buildRadiusCoreExtensionSurfaceUrl('dialog-playground')].entries()) {
  test(`playground shim completes readiness, show, and cancel through channel-gated page transport: ${url}`, async () => {
    const pageChannels = getRadiusCoreSurfaceAllowedPageChannels('dialog-playground')
    const hostChannels = getRadiusCoreSurfaceAllowedHostChannels('dialog-playground')
    let config = JSON.stringify({ allowedPageChannels: pageChannels, allowedEmbedderChannels: hostChannels })
    const timers = new Map<number, { callback: () => void; delay: number }>()
    const requests: Array<{ channel: string; payload: unknown }> = []
    let nextTimer = 0
    const setTimer = (callback: () => void, delay: number) => {
      timers.set(++nextTimer, { callback, delay })
      return nextTimer
    }
    const elapse = () => {
      for (const [id, { callback }] of [...timers]) {
        timers.delete(id)
        callback()
      }
    }
    const page: PlaygroundWindow = {
      location: new URL(url), crypto: globalThis.crypto,
      setTimeout: setTimer, setInterval: setTimer,
      clearTimeout: (id) => { timers.delete(id) }, clearInterval: (id) => { timers.delete(id) },
      __electronContentViewPagePostMessage: (channel, payload) => {
        requests.push({ channel, payload })
        if (channel === RADIUS_CORE_API_READY_REQUEST_CHANNEL) deliver(RADIUS_CORE_API_READY_CHANNEL, { ready: true })
      },
    }
    const deliver = (channel: string, payload: unknown) => {
      // The native embedder/preload applies this second directional allowlist.
      if (hostChannels.includes(channel)) page.__dispatchContentViewPageMessage?.(channel, payload)
    }
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
    const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
    Object.defineProperty(globalThis, 'window', { configurable: true, value: page })
    Object.defineProperty(globalThis, 'document', { configurable: true, value: {
      querySelector: () => ({ getAttribute: () => config, setAttribute: (_name: string, value: string) => { config = value } }),
    } })
    try {
      // The page bridge is a classic script: each import runs it once more, against this page.
      await import(`../../src/shared/radius-core-surfaces/bridge/contentview-bridge.js?page=${index}`)
      installRadiusCoreSurfaceBrowserShellShim()
      assert.ok(requests.some((request) => request.channel === RADIUS_CORE_API_READY_REQUEST_CHANNEL), 'The real page bridge must forward the readiness request')
      assert.equal(timers.size, 0, 'The allowed ready reply must clear the handshake deadline and retry timer')
      assert.equal((await page.chrome?.corona.ready)?.hostReady, true)
      const api = page.browserShell?.dialogPlayground
      assert.ok(api)

      const pending = api.show({ scenarioId: 'worktree-delete', variant: 'default' })
      await Promise.resolve()
      const request = requests.findLast((entry) => entry.channel === RADIUS_CORE_API_REQUEST_CHANNEL)?.payload as RadiusCoreApiRequest
      assert.equal(request?.path, 'dialogPlayground.show')
      assert.deepEqual(request.args, [{ scenarioId: 'worktree-delete', variant: 'default' }])
      // However long a person takes to answer, the preview must not time out.
      elapse()
      deliver(RADIUS_CORE_API_RESPONSE_CHANNEL, { requestId: request.requestId, success: true, result: { action: 'cancel' } })
      assert.deepEqual(await pending, { action: 'cancel' })

      const cancelling = api.cancel()
      await Promise.resolve()
      const cancelRequest = requests.findLast((entry) => entry.channel === RADIUS_CORE_API_REQUEST_CHANNEL)?.payload as RadiusCoreApiRequest
      assert.equal(cancelRequest?.path, 'dialogPlayground.cancel')
      deliver(RADIUS_CORE_API_RESPONSE_CHANNEL, { requestId: cancelRequest.requestId, success: true, result: false })
      assert.equal(await cancelling, false)
      assert.equal(timers.size, 0)

      const unanswered = api.cancel()
      await Promise.resolve()
      elapse()
      await assert.rejects(unanswered, /timed out/, 'Every other API call keeps its response deadline')

      const count = requests.length
      page.contentViewPage?.postMessage('chat:command', { type: 'send' })
      assert.equal(requests.length, count, 'Unrelated page channels must remain blocked')
    } finally {
      if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow)
      else Reflect.deleteProperty(globalThis, 'window')
      if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument)
      else Reflect.deleteProperty(globalThis, 'document')
    }
  })
}
