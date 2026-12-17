import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'

import { ipcRenderer } from '../helpers/electron.ts'
import {
  BROWSER_HARNESS_CURSOR_ACK_CHANNEL,
  BROWSER_HARNESS_CURSOR_HIDE_EVENT,
  BROWSER_HARNESS_CURSOR_MOVE_EVENT,
  BROWSER_HARNESS_CURSOR_NATIVE_HIDE_CHANNEL,
  BROWSER_HARNESS_CURSOR_NATIVE_MOVE_CHANNEL,
  type BrowserHarnessCursorAck,
  type BrowserHarnessCursorHideEvent,
  type BrowserHarnessCursorMoveEvent,
  type BrowserHarnessCursorNativeMoveRequest,
} from '../../src/shared/browser-harness/cursor-contracts.ts'
import { RADIUS_INTERACTION_DURATION_MS } from '../../src/shared/ui-motion.ts'
import { FakeWebContents, makeHarnessContext } from './helpers/session-fakes.ts'

const cursor = await import('../../src/main/features/browser-harness/cursor/browser-harness-cursor.ts')
const { showCursorBeforeInput } = await import('../../src/main/features/browser-harness/cursor/browser-harness-cursor-input.ts')

cursor.registerBrowserHarnessCursorHandlers()

class Renderer extends FakeWebContents {
  readonly sent: Array<{ channel: string; payload: unknown }> = []
  send(channel: string, payload: unknown): void { this.sent.push({ channel, payload }) }
  get lastMove(): BrowserHarnessCursorMoveEvent { return this.sent.at(-1)!.payload as BrowserHarnessCursorMoveEvent }
}

/** A chat turn whose renderer is the given WebContents id. The stand-in's page, the sender of every ack, is id 1. */
function turn(t: test.TestContext, turnId: string, rendererId = 1) {
  const context = makeHarnessContext({ turnId })
  const lease = context.controlLease!
  const renderer = new Renderer(rendererId)
  cursor.registerBrowserHarnessCursorTurn(lease, renderer.asWebContents())
  t.after(() => cursor.unregisterBrowserHarnessCursorTurn(lease))
  return { context, lease, renderer }
}

const settled = async (promise: Promise<unknown>) => {
  let done = false
  void promise.then(() => { done = true })
  await new Promise(resolve => setImmediate(resolve))
  return done
}

test('browser harness cursor contracts use the expected IPC channels', () => {
  assert.equal(BROWSER_HARNESS_CURSOR_MOVE_EVENT, 'browser-shell:browser-harness-cursor:move')
  assert.equal(BROWSER_HARNESS_CURSOR_HIDE_EVENT, 'browser-shell:browser-harness-cursor:hide')
  assert.equal(BROWSER_HARNESS_CURSOR_ACK_CHANNEL, 'browser-shell:browser-harness-cursor:ack')
  assert.equal(BROWSER_HARNESS_CURSOR_NATIVE_MOVE_CHANNEL, 'browser-shell:browser-harness-cursor:native-move')
  assert.equal(BROWSER_HARNESS_CURSOR_NATIVE_HIDE_CHANNEL, 'browser-shell:browser-harness-cursor:native-hide')
})

test('a cursor move goes to the turn renderer for the explicit target and settles only on its exact ack', async t => {
  const { lease, renderer } = turn(t, 'ack-turn')
  const target = new FakeWebContents(42)

  const pending = cursor.moveBrowserHarnessCursor(lease, target.asWebContents(), {
    action: 'drag', x: 10, y: 20, targetWebContentsId: 77,
    path: [{ x: 1, y: 2 }, { x: Number.NaN, y: 3 }],
  })

  assert.equal(renderer.sent.length, 1)
  assert.equal(renderer.sent[0].channel, BROWSER_HARNESS_CURSOR_MOVE_EVENT)
  const move = renderer.lastMove
  assert.deepEqual(move, {
    sequence: move.sequence, requestId: lease.requestId, turnId: lease.turnId,
    targetWebContentsId: 77, x: 10, y: 20, action: 'drag', path: [{ x: 1, y: 2 }],
  })

  const ack: BrowserHarnessCursorAck = {
    sequence: move.sequence, requestId: move.requestId, turnId: move.turnId,
    targetWebContentsId: 77, visible: true, animated: true,
  }
  ipcRenderer.send(BROWSER_HARNESS_CURSOR_ACK_CHANNEL, { ...ack, targetWebContentsId: 42 })
  ipcRenderer.send(BROWSER_HARNESS_CURSOR_ACK_CHANNEL, { ...ack, requestId: 'another-request' })
  ipcRenderer.send(BROWSER_HARNESS_CURSOR_ACK_CHANNEL, { ...ack, sequence: move.sequence + 1 })
  assert.equal(await settled(pending), false)

  ipcRenderer.send(BROWSER_HARNESS_CURSOR_ACK_CHANNEL, ack)
  assert.deepEqual(await pending, ack)
})

test('a move falls back to the input target, and an ack from another renderer leaves it to time out after 800 ms', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { lease, renderer } = turn(t, 'timeout-turn', 5)
  const target = new FakeWebContents(42)

  const pending = cursor.moveBrowserHarnessCursor(lease, target.asWebContents(), { action: 'click', x: 1, y: 2 })
  const move = renderer.lastMove
  assert.equal(move.targetWebContentsId, 42)

  ipcRenderer.send(BROWSER_HARNESS_CURSOR_ACK_CHANNEL, {
    sequence: move.sequence, requestId: move.requestId, turnId: move.turnId,
    targetWebContentsId: 42, visible: true, animated: true,
  })
  t.mock.timers.tick(799)
  assert.equal(await settled(pending), false)
  t.mock.timers.tick(1)
  assert.deepEqual(await pending, {
    sequence: move.sequence, requestId: lease.requestId, turnId: lease.turnId,
    targetWebContentsId: 42, visible: false, animated: false, reason: 'ack-timeout',
  })
})

test('a move with no visible turn, a bad coordinate or a destroyed target is invisible and reaches no renderer', async t => {
  const { lease, renderer } = turn(t, 'invisible-turn')
  const target = new FakeWebContents(42)
  const reason = async (...args: Parameters<typeof cursor.moveBrowserHarnessCursor>) => {
    const ack = await cursor.moveBrowserHarnessCursor(...args)
    assert.equal(ack.visible, false)
    return ack.reason
  }

  assert.equal(await reason(undefined, target.asWebContents(), { action: 'move', x: 1, y: 2 }), 'no-visible-chat-turn')
  assert.equal(await reason({ ...lease, token: 'forged' }, target.asWebContents(), { action: 'move', x: 1, y: 2 }), 'no-visible-chat-turn')
  assert.equal(await reason(lease, target.asWebContents(), { action: 'move', x: Number.NaN, y: 2 }), 'invalid-coordinate')
  target.destroy()
  assert.equal(await reason(lease, target.asWebContents(), { action: 'move', x: 1, y: 2 }), 'target-destroyed')
  assert.deepEqual(renderer.sent, [])
})

test('ending a turn hides its cursor in the renderer and settles moves still waiting for an ack', async t => {
  const { lease, renderer } = turn(t, 'ending-turn')
  const pending = cursor.moveBrowserHarnessCursor(lease, new FakeWebContents(42).asWebContents(), { action: 'click', x: 1, y: 2 })

  cursor.unregisterBrowserHarnessCursorTurn(lease)

  assert.deepEqual(renderer.sent.at(-1), {
    channel: BROWSER_HARNESS_CURSOR_HIDE_EVENT,
    payload: { requestId: lease.requestId, turnId: lease.turnId },
  })
  assert.equal((await pending).reason, 'turn-unregistered')
  const after = await cursor.moveBrowserHarnessCursor(lease, new FakeWebContents(42).asWebContents(), { action: 'click', x: 1, y: 2 })
  assert.equal(after.reason, 'no-visible-chat-turn')
})

test('coordinate input shows the cursor on its own target without waiting for the ack', async t => {
  const { context, renderer } = turn(t, 'input-turn')
  const target = new FakeWebContents(42)

  await showCursorBeforeInput(context, target.asWebContents(), { action: 'click', x: 3, y: 4, targetWebContentsId: 77 })

  const move = renderer.lastMove
  assert.equal(move.targetWebContentsId, 42)
  assert.deepEqual([move.action, move.x, move.y], ['click', 3, 4])
})

test('the renderer moves the native cursor only for the mounted contentview bound to the target tab', async () => {
  const dom = new JSDOM('<!doctype html><contentview id="registered"></contentview><contentview id="discovered"></contentview>')
  const acks: BrowserHarnessCursorAck[] = []
  const moved: BrowserHarnessCursorNativeMoveRequest[] = []
  const hidden: string[] = []
  let onMove!: (event: BrowserHarnessCursorMoveEvent) => void
  let onHide!: (event: BrowserHarnessCursorHideEvent) => void
  let nativeAvailable = true
  Object.assign(dom.window, {
    screenX: 100, screenY: 50,
    browserShell: { browserHarnessCursor: {
      onMove: (listener: typeof onMove) => { onMove = listener },
      onHide: (listener: typeof onHide) => { onHide = listener },
      ack: (ack: BrowserHarnessCursorAck) => { acks.push(ack) },
      moveNative: async (request: BrowserHarnessCursorNativeMoveRequest) => { moved.push(request); return nativeAvailable },
      hideNative: async ({ promptId }: { promptId: string }) => { hidden.push(promptId); return true },
    } },
  })
  const keys = ['window', 'document', 'getComputedStyle'] as const
  const saved = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, getComputedStyle: dom.window.getComputedStyle.bind(dom.window) })
  try {
    const { registerBrowserHarnessCursorTarget } = await import('../../src/renderer/features/browser-harness/browser-harness-cursor-registry.ts')
    const contentView = (id: string, webContentsId: number, rect: { left: number; top: number; width: number; height: number }) => {
      const element = dom.window.document.getElementById(id)!
      const state = { webContentsId, rect }
      Object.assign(element, {
        getWebContentsId: () => state.webContentsId,
        getBoundingClientRect: () => state.rect,
      })
      return Object.assign(state, { element: element as unknown as ContentViewElement })
    }
    const registered = contentView('registered', 42, { left: 200, top: 80, width: 800, height: 600 })
    contentView('discovered', 43, { left: 0, top: 0, width: 400, height: 300 })
    const unregister = registerBrowserHarnessCursorTarget(42, registered.element)
    const event = (targetWebContentsId: number, sequence: number): BrowserHarnessCursorMoveEvent => ({
      sequence, requestId: 'request', turnId: 'turn', targetWebContentsId, x: 10, y: 20, action: 'click', path: [{ x: 1, y: 2 }],
    })
    const move = async (targetWebContentsId: number, sequence: number) => {
      onMove(event(targetWebContentsId, sequence))
      await new Promise(resolve => setImmediate(resolve))
      return acks.at(-1)!
    }
    const ackFor = (targetWebContentsId: number, sequence: number, visible: boolean, reason?: string) => ({
      sequence, requestId: 'request', turnId: 'turn', targetWebContentsId,
      visible, animated: visible, ...(reason ? { reason } : {}),
    })

    assert.deepEqual(await move(42, 1), ackFor(42, 1, true))
    assert.equal(moved.length, 1)
    assert.equal(moved[0].promptId, 'browser-harness-cursor:turn:42')
    assert.deepEqual([moved[0].screenX, moved[0].screenY], [100 + 200 + 10, 50 + 80 + 20])
    assert.deepEqual(moved[0].path, [{ x: 100 + 200 + 1, y: 50 + 80 + 2 }])
    assert.deepEqual(moved[0].viewport, { x: 200, y: 80, width: 800, height: 600 })
    assert.equal(moved[0].animationDurationMs, RADIUS_INTERACTION_DURATION_MS)

    assert.deepEqual(await move(43, 2), ackFor(43, 2, true), 'an unregistered but mounted contentview is discovered by its bound id')
    assert.equal(moved[1].promptId, 'browser-harness-cursor:turn:43')

    assert.deepEqual(await move(99, 3), ackFor(99, 3, false, 'target-not-mounted'))
    registered.webContentsId = 7
    assert.deepEqual(await move(42, 4), ackFor(42, 4, false, 'target-rebound'))
    registered.webContentsId = 42
    assert.equal(moved.length, 2, 'unavailable targets never reach the native cursor')

    nativeAvailable = false
    assert.deepEqual(await move(42, 5), ackFor(42, 5, false, 'native-unavailable'))

    onHide({ requestId: 'request', turnId: 'another-turn' })
    assert.deepEqual(hidden, [])
    onHide({ requestId: 'request', turnId: 'turn', targetWebContentsId: 43 })
    assert.deepEqual(hidden, ['browser-harness-cursor:turn:43'])
    unregister()
    assert.deepEqual(hidden, ['browser-harness-cursor:turn:43', 'browser-harness-cursor:turn:42'])

    registered.rect = { left: 200, top: 80, width: 0, height: 0 }
    assert.deepEqual(await move(42, 6), ackFor(42, 6, false, 'target-hidden'))
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    dom.window.close()
  }
})
