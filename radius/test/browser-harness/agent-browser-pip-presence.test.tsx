import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { AgentBrowserPip } from '../../src/renderer/features/browser-harness/agent-browser-pip'
import * as geometry from '../../src/renderer/features/browser-harness/agent-browser-pip-geometry'
import * as preview from '../../src/renderer/features/browser-harness/agent-browser-preview-store'
import * as motion from '../../src/shared/ui-motion'
import type { BrowserHarnessPreviewFrame } from '../../src/shared/browser-harness/preview-contracts'

// Render the production component and store; no test-side presence implementation.

function frame(targetWebContentsId = 7): BrowserHarnessPreviewFrame {
  return { conversationId: 'chat', requestId: 'r', turnId: 't', sequence: targetWebContentsId,
    targetWebContentsId, targetVisible: false, dataUrl: 'data:image/png;base64,eA==',
    width: 600, height: 800, url: 'https://example.test', title: `target-${targetWebContentsId}`, capturedAt: 0 }
}

async function harness(run: (h: {
  document: Document
  show: (targets?: number[]) => Promise<void>
  visible: (target?: number) => void
  settle: () => Promise<void>
}) => Promise<void>, {
  corner = 'bottom-right', width = 1000, height = 800, savedWidth, frameSizes,
}: {
  corner?: geometry.PipCorner
  width?: number
  height?: number
  savedWidth?: number
  frameSizes?: Record<number, geometry.PipSize>
} = {}) {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://local.test' })
  dom.window.localStorage.setItem('radius.agentBrowserPip.placement', JSON.stringify({ corner, width: savedWidth }))
  const keys = ['window', 'document', 'HTMLElement', 'ResizeObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const saved = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const raf = new Map<number, FrameRequestCallback>(); let next = 0
  Object.defineProperties(dom.window.HTMLElement.prototype, { clientWidth: { get: () => width }, clientHeight: { get: () => height } })
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true,
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: (cb: FrameRequestCallback) => { raf.set(++next, cb); return next },
    cancelAnimationFrame: (id: number) => raf.delete(id),
  })
  const store = preview.agentBrowserPreviewStore
  store.reset()
  const root = createRoot(dom.window.document.getElementById('root')!)
  const settle = async () => {
    for (let i = 0; i < 3; i++) await act(async () => {
      const callbacks = [...raf.values()]; raf.clear(); callbacks.forEach(callback => callback(i * 16))
    })
  }
  try {
    await act(async () => root.render(<AgentBrowserPip conversationId="chat" />))
    await run({ document: dom.window.document,
      show: async (targets = [7]) => {
        await act(async () => { for (const target of targets) store.pushFrame({ ...frame(target), ...frameSizes?.[target] }) })
        await settle()
        assert.equal(dom.window.document.querySelector<HTMLElement>('[data-agent-browser-pip]')?.style.opacity, '1')
      },
      visible: (target = 7) => store.setTargetVisible({ conversationId: 'chat', requestId: 'r', turnId: 't', targetWebContentsId: target, targetVisible: true }),
      settle,
    })
  } finally {
    await act(async () => root.unmount())
    store.reset()
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    dom.window.close()
  }
}

test('target-visible update removes the production PiP in the same commit, without Reduced Motion', async () => {
  await harness(async h => {
    await h.show()
    await act(async () => {
      flushSync(() => h.visible())
      assert.equal(h.document.querySelector('[data-agent-browser-pip]'), null, 'no retained fade frame')
    })
    await act(async () => preview.agentBrowserPreviewStore.reset())
    assert.equal(h.document.querySelector('[data-agent-browser-pip]'), null, 'ending the turn cannot resurrect the snapshot')
  })
})

test('ordinary dismissal keeps its exit snapshot for the shared 80 ms transition', async () => {
  await harness(async h => {
    await h.show()
    await act(async () => preview.agentBrowserPreviewStore.dismiss('chat'))
    const tile = h.document.querySelector<HTMLElement>('[data-agent-browser-pip]')
    assert.ok(tile)
    assert.equal(tile.getAttribute('aria-hidden'), 'true')
    assert.match(tile.style.transition, new RegExp(`opacity ${motion.RADIUS_INTERACTION_DURATION_MS}ms`))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, motion.RADIUS_INTERACTION_DURATION_MS + 20)) })
    assert.equal(h.document.querySelector('[data-agent-browser-pip]'), null)
  })
})

test('visibility during a dismissal prunes the exiting snapshot immediately', async () => {
  await harness(async h => {
    await h.show()
    await act(async () => preview.agentBrowserPreviewStore.dismiss('chat'))
    assert.ok(h.document.querySelector('[data-agent-browser-pip]'))
    await act(async () => { flushSync(() => h.visible()) })
    assert.equal(h.document.querySelector('[data-agent-browser-pip]'), null)
  })
})

test('offscreen previews stagger diagonally as the stack grows', async () => {
  await harness(async h => {
    const tiles = () => Array.from(h.document.querySelectorAll<HTMLElement>('[data-pip-tile]'))
    await h.show([7])
    assert.deepEqual(tiles().map(tile => tile.style.transform), ['translate(0px, 0px) scale(1)'])
    await h.show([8])
    assert.deepEqual(tiles().map(tile => tile.style.transform), [
      'translate(0px, 0px) scale(1)',
      'translate(-28px, -14px) scale(1)',
    ])
    await h.show([9, 10])
    assert.equal(tiles()[2].style.transform, 'translate(-56px, -28px) scale(1)')
    assert.equal(tiles()[3].style.opacity, '0')
  })
})

test('a small chat reduces the cascade and keeps the controls inside the pane', async () => {
  await harness(async h => {
    await h.show([7, 8, 9])
    const pip = h.document.querySelector<HTMLElement>('[data-agent-browser-pip]')!
    const tiles = pip.querySelectorAll<HTMLElement>('[data-pip-tile]')
    assert.equal(tiles[1].style.transform, 'translate(15px, 7px) scale(1)')
    assert.equal(tiles[2].style.transform, 'translate(30px, 14px) scale(1)')

    const expand = pip.querySelector<HTMLButtonElement>('[aria-label="Make preview larger"]')!
    const controls = expand.parentElement!
    const checkControlBounds = () => {
      const [x, y] = pip.style.transform.match(/^translate3d\(([-.\d]+)px, ([-.\d]+)px, 0\) scale\(1\)$/)!.slice(1).map(Number)
      const width = parseFloat(controls.style.width)
      const right = x + parseFloat(pip.style.width) - parseFloat(controls.style.right)
      const top = y + parseFloat(controls.style.top)
      assert.equal(width, 52, 'both buttons retain their full widths and gap')
      assert.ok(right - width >= 0 && right <= 160, 'both controls fit horizontally')
      assert.ok(top >= 0 && top + parseFloat(controls.style.height) <= 150, 'both controls fit vertically')
    }
    assert.ok(parseFloat(pip.style.width) < 52, 'the preview is narrower than its controls')
    checkControlBounds()

    await act(async () => { expand.click() })
    assert.equal(expand.getAttribute('aria-label'), 'Make preview smaller')
    checkControlBounds()
    const close = controls.querySelector<HTMLButtonElement>('[aria-label="Close browser preview"]')!
    await act(async () => { close.click() })
    assert.equal(pip.getAttribute('aria-hidden'), 'true')
  }, { corner: 'top-left', width: 160, height: 150 })
})

test('a narrow chat bounds the whole mixed-aspect stack through promotion, expand, and resize', async () => {
  await harness(async h => {
    await h.show([7, 8, 9])
    const pip = h.document.querySelector<HTMLElement>('[data-agent-browser-pip]')!
    const { PointerEvent } = h.document.defaultView!
    const pointer = (target: HTMLElement, type: string, clientX = 300) => target.dispatchEvent(
      new PointerEvent(type, { bubbles: true, pointerId: 1, button: 0, clientX, clientY: 350 }),
    )
    const checkStack = (maxWidth: number, maxHeight: number) => {
      const boxes = Array.from(pip.querySelectorAll<HTMLElement>('[data-pip-tile]'))
        .filter(tile => tile.style.opacity === '1')
        .map(tile => tile.style.transform.match(/^translate\((-?\d+)px, (-?\d+)px\) scale\(1\)$/)!)
      assert.equal(boxes.length, 3)
      const spreadX = Math.max(...boxes.map(box => Math.abs(Number(box[1]))))
      const spreadY = Math.max(...boxes.map(box => Math.abs(Number(box[2]))))
      assert.ok(parseFloat(pip.style.width) + spreadX <= maxWidth, 'all three cards fit horizontally')
      assert.ok(parseFloat(pip.style.height) + spreadY <= maxHeight, 'all three cards fit vertically')
    }
    checkStack(300, 200)
    const portrait = pip.querySelector<HTMLElement>('[data-pip-tile="8"]')!
    pip.setPointerCapture = () => {}
    await act(async () => { pointer(portrait, 'pointerdown') })
    await act(async () => { pointer(portrait, 'pointerup') })
    assert.equal(pip.getAttribute('aria-label'), 'Agent browser preview: target-8')
    checkStack(300, 200)
    const compactHeight = parseFloat(pip.style.height)
    assert.equal(compactHeight, Math.round(parseFloat(pip.style.width) * 16 / 9))

    const expand = pip.querySelector<HTMLButtonElement>('[aria-label="Make preview larger"]')!
    await act(async () => { expand.click() })
    assert.ok(parseFloat(pip.style.height) > compactHeight)
    checkStack(340, 300)

    const handle = pip.querySelector<HTMLElement>('[data-pip-resize-handle]')!
    handle.setPointerCapture = () => {}
    await act(async () => { pointer(handle, 'pointerdown') })
    await act(async () => { pointer(handle, 'pointermove', -300) })
    await act(async () => { pointer(handle, 'pointerup', -300) })
    checkStack(340, 300)
    const shrink = pip.querySelector<HTMLButtonElement>('[aria-label="Make preview smaller"]')!
    await act(async () => { shrink.click() })
    checkStack(300, 200)
  }, {
    width: 400,
    height: 500,
    savedWidth: 640,
    frameSizes: { 7: { width: 1600, height: 900 }, 8: { width: 900, height: 1600 } },
  })
})

test('a trackpad pan follows the gesture off the PiP and saves its snapped corner', async () => {
  await harness(async h => {
    await h.show([7, 8])
    const pip = h.document.querySelector<HTMLElement>('[data-agent-browser-pip]')!
    const tile = pip.querySelector('[data-pip-tile]')!
    const wheel = (target: Element, options: WheelEventInit) => target.dispatchEvent(
      new h.document.defaultView!.WheelEvent('wheel', { bubbles: true, cancelable: true, ...options }),
    )
    assert.equal(wheel(h.document.body, { deltaY: 200 }), true)
    assert.equal(wheel(tile, { ctrlKey: true, deltaY: 200 }), true)
    assert.equal(wheel(tile, { deltaMode: 1, deltaY: 3 }), true)
    assert.match(pip.style.transform, /^translate3d\(758\.5px, 482px, 0\)/)

    await act(async () => {
      assert.equal(wheel(tile, { deltaX: 200, deltaY: 180 }), false)
    })
    assert.match(pip.style.transform, /^translate3d\(558\.5px, 302px, 0\)/)
    await act(async () => {
      assert.equal(wheel(h.document.body, { deltaX: 180, deltaY: 180 }), false)
    })
    assert.match(pip.style.transform, /^translate3d\(378\.5px, 122px, 0\)/)
    assert.equal(pip.style.transition, 'none')

    await act(async () => { await new Promise(resolve => setTimeout(resolve, 170)) })
    assert.equal(pip.dataset.corner, 'top-left')
    assert.match(pip.style.transform, /^translate3d\(12px, 12px, 0\)/)
    assert.equal(
      h.document.defaultView!.localStorage.getItem('radius.agentBrowserPip.placement'),
      JSON.stringify({ corner: 'top-left', width: 280 }),
    )
    assert.equal(wheel(h.document.body, { deltaY: 200 }), true)
  })
})

test('grabbing the PiP during a trackpad pan keeps its position until the pointer moves', async () => {
  await harness(async h => {
    await h.show()
    const pip = h.document.querySelector<HTMLElement>('[data-agent-browser-pip]')!
    const tile = pip.querySelector('[data-pip-tile]')!
    const { WheelEvent, PointerEvent } = h.document.defaultView!
    pip.setPointerCapture = () => {}
    const pointer = (type: string, clientX: number, clientY: number) => tile.dispatchEvent(
      new PointerEvent(type, { bubbles: true, pointerId: 1, button: 0, clientX, clientY }),
    )

    await act(async () => {
      flushSync(() => {
        tile.dispatchEvent(new WheelEvent('wheel', {
          bubbles: true, cancelable: true, deltaX: 410, deltaY: 360,
        }))
      })
      const pannedTransform = pip.style.transform
      assert.match(pannedTransform, /^translate3d\(338px, 108px, 0\)/)

      flushSync(() => { pointer('pointerdown', 400, 100) })
      assert.equal(pip.style.transform, pannedTransform)
      assert.equal(pip.dataset.corner, 'bottom-right')
    })
    assert.equal(h.document.body.dispatchEvent(new WheelEvent('wheel', {
      bubbles: true, cancelable: true, deltaY: 100,
    })), true)

    await act(async () => { pointer('pointermove', 425, 115) })
    assert.match(pip.style.transform, /^translate3d\(363px, 123px, 0\)/)

    // Cancel the drag to settle at the nearest corner without flick velocity.
    await act(async () => { pointer('pointercancel', 425, 115) })
    assert.equal(pip.dataset.corner, 'top-left')
    assert.match(pip.style.transform, /^translate3d\(12px, 12px, 0\)/)
  })
})

test('a visible stack member is removed without hiding a still-offscreen target', async () => {
  await harness(async h => {
    await h.show([7, 8])
    await act(async () => { flushSync(() => h.visible(7)) })
    assert.equal(h.document.querySelector('[data-pip-tile="7"]'), null)
    assert.ok(h.document.querySelector('[data-pip-tile="8"]'))
    await act(async () => { flushSync(() => h.visible(8)) })
    assert.equal(h.document.querySelector('[data-agent-browser-pip]'), null)
  })
})

test('ordinary end-of-turn removal still animates with the shared duration', async () => {
  await harness(async h => {
    await h.show()
    await act(async () => preview.agentBrowserPreviewStore.reset())
    const tile = h.document.querySelector<HTMLElement>('[data-agent-browser-pip]')
    assert.ok(tile)
    assert.match(tile.style.transition, new RegExp(`opacity ${motion.RADIUS_INTERACTION_DURATION_MS}ms`))
  })
})
