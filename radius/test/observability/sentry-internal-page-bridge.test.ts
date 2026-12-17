import assert from 'node:assert/strict'
import test from 'node:test'
import {
  getRadiusCoreSentryDiagnostics,
  installRadiusCoreSurfaceBrowserShellShim,
} from '../../src/renderer/features/radius-core-surfaces/browser-shell-shim'
import {
  invokeRadiusCoreBrowserShellPath,
  subscribeRadiusCoreBrowserShellPath,
} from '../../src/renderer/features/radius-core-surfaces/host-api-dispatch'
import { trackSentryDiagnosticState } from '../../src/shared/observability/sentry-diagnostics'
import { RADIUS_CORE_SURFACES } from '../../src/shared/radius-core-surfaces'
import {
  getRadiusCoreSurfaceAllowedHostChannels,
  getRadiusCoreSurfaceAllowedPageChannels,
  isRadiusCoreHostApiPathAllowedForSurface,
} from '../../src/shared/radius-core-surfaces/capabilities'
import {
  RADIUS_CORE_API_EVENT_CHANNEL,
  RADIUS_CORE_API_READY_CHANNEL,
  RADIUS_CORE_API_READY_REQUEST_CHANNEL,
  RADIUS_CORE_API_REQUEST_CHANNEL,
  RADIUS_CORE_API_RESPONSE_CHANNEL,
  RADIUS_CORE_API_SUBSCRIBE_CHANNEL,
  RADIUS_CORE_API_UNSUBSCRIBE_CHANNEL,
  type RadiusCoreApiRequest,
  type RadiusCoreApiSubscriptionRequest,
} from '../../src/shared/radius-core-surfaces/api-bridge'

for (const { name } of RADIUS_CORE_SURFACES) {
  test(`${name} receives diagnostic state before the shim and follows account changes`, async () => {
    const hostChannels = getRadiusCoreSurfaceAllowedHostChannels(name)
    let config = JSON.stringify({
      allowedPageChannels: getRadiusCoreSurfaceAllowedPageChannels(name),
      allowedEmbedderChannels: hostChannels,
    })
    const timers = new Map<number, () => void>()
    let nextTimer = 0
    const setTimer = (callback: () => void) => { timers.set(++nextTimer, callback); return nextTimer }
    let enabled = true
    const listeners = new Set<(enabled: boolean) => void>()
    const subscriptions = new Map<string, () => void>()
    const requests: string[] = []
    let handshakes = 0
    const host = { browserShell: { sentryDiagnostics: {
      getState: async () => enabled,
      onChanged: (callback: (enabled: boolean) => void) => {
        listeners.add(callback)
        return () => { listeners.delete(callback) }
      },
    } } }
    const withHost = <T,>(run: () => T): T => {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: host })
      try { return run() } finally {
        Object.defineProperty(globalThis, 'window', { configurable: true, value: page })
      }
    }
    const page = {
      location: new URL(`radius://${name}/`), crypto: globalThis.crypto,
      setTimeout: setTimer, setInterval: setTimer,
      clearTimeout: (id: number) => { timers.delete(id) }, clearInterval: (id: number) => { timers.delete(id) },
      __dispatchContentViewPageMessage: undefined as undefined | ((channel: string, payload: unknown) => boolean),
      browserShell: undefined as unknown,
      __electronContentViewPagePostMessage: (channel: string, payload: unknown) => {
        if (channel === RADIUS_CORE_API_READY_REQUEST_CHANNEL) {
          handshakes += 1
          deliver(RADIUS_CORE_API_READY_CHANNEL, { ready: true })
        } else if (channel === RADIUS_CORE_API_REQUEST_CHANNEL) {
          const request = payload as RadiusCoreApiRequest
          requests.push(request.path)
          assert.equal(isRadiusCoreHostApiPathAllowedForSurface(name, request.path, 'request'), true)
          void withHost(() => invokeRadiusCoreBrowserShellPath(request.path, request.args ?? [], { surfaceName: name, chatConversationId: null }))
            .then((result) => deliver(RADIUS_CORE_API_RESPONSE_CHANNEL, { requestId: request.requestId, success: true, result }))
        } else if (channel === RADIUS_CORE_API_SUBSCRIBE_CHANNEL) {
          const request = payload as RadiusCoreApiSubscriptionRequest
          assert.equal(isRadiusCoreHostApiPathAllowedForSurface(name, request.path, 'subscription'), true)
          const unsubscribe = withHost(() => subscribeRadiusCoreBrowserShellPath(request.path, [],
            (value) => deliver(RADIUS_CORE_API_EVENT_CHANNEL, { subscriptionId: request.subscriptionId, payload: value }),
            { surfaceName: name, chatConversationId: null }))
          assert.ok(unsubscribe)
          subscriptions.set(request.subscriptionId, unsubscribe)
        } else if (channel === RADIUS_CORE_API_UNSUBSCRIBE_CHANNEL) {
          subscriptions.get((payload as { subscriptionId: string }).subscriptionId)?.()
        }
      },
    }
    const deliver = (channel: string, payload: unknown) => {
      assert.ok(hostChannels.includes(channel))
      page.__dispatchContentViewPageMessage?.(channel, payload)
    }
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
    const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
    Object.defineProperty(globalThis, 'window', { configurable: true, value: page })
    Object.defineProperty(globalThis, 'document', { configurable: true, value: {
      querySelector: () => ({ getAttribute: () => config, setAttribute: (_key: string, value: string) => { config = value } }),
    } })
    let dispose: (() => void) | undefined
    try {
      // The page bridge is a classic script: each import runs it once more, against this page.
      await import(`../../src/shared/radius-core-surfaces/bridge/contentview-bridge.js?surface=${name}`)
      const updates: boolean[] = []
      assert.equal(page.browserShell, undefined)
      dispose = trackSentryDiagnosticState(getRadiusCoreSentryDiagnostics(), (value) => updates.push(value))
      await new Promise(setImmediate)
      assert.deepEqual(updates, [true])
      assert.deepEqual(requests, ['runtime.getSentryDiagnosticState'])
      installRadiusCoreSurfaceBrowserShellShim()
      assert.equal(handshakes, 1, 'Sentry and the later shim share one transport')
      enabled = false
      listeners.forEach((callback) => callback(enabled))
      enabled = true
      listeners.forEach((callback) => callback(enabled))
      assert.deepEqual(updates, [true, false, true])
      dispose()
      assert.equal(listeners.size, 0)
      assert.equal(timers.size, 0)
    } finally {
      dispose?.()
      if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow)
      else Reflect.deleteProperty(globalThis, 'window')
      if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument)
      else Reflect.deleteProperty(globalThis, 'document')
    }
  })
}
