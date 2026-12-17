// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { useSidebarWidth } from '../../src/renderer/features/tabs/hooks/use-sidebar-width'
import { SIDEBAR_WIDTH_STORAGE_KEY } from '../../src/renderer/features/tabs/lib/sidebar-width'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true

let root: Root | null = null
let frames: Map<number, FrameRequestCallback>

beforeEach(() => {
  window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, '220')
  Object.defineProperty(window, 'browserShell', {
    configurable: true, value: { platform: { macOSMajorVersion: 15 } },
  })
  frames = new Map()
  let nextFrame = 1
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    frames.set(nextFrame, callback)
    return nextFrame++
  })
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => { frames.delete(id) })
})

afterEach(() => {
  act(() => root?.unmount())
  root = null
  vi.restoreAllMocks()
  window.localStorage.clear()
})

function mountSidebarWidth() {
  let current: ReturnType<typeof useSidebarWidth> | null = null
  function Host() {
    current = useSidebarWidth()
    return null
  }
  root = createRoot(document.createElement('div'))
  act(() => root!.render(<Host />))
  return () => current!
}

function pointer(type: string, clientX: number): void {
  act(() => { window.dispatchEvent(Object.assign(new Event(type), { pointerId: 1, clientX })) })
}

function runFrames(): void {
  const pending = [...frames.values()]
  frames.clear()
  act(() => { for (const callback of pending) callback(0) })
}

it('a resize gesture renders one width per frame and persists only the final width on release', () => {
  const sidebar = mountSidebarWidth()
  expect(sidebar().sidebarWidth).toBe(220)
  act(() => sidebar().handleResizePointerDown({
    button: 0, pointerId: 1, clientX: 100, preventDefault() {},
  } as unknown as Parameters<ReturnType<typeof useSidebarWidth>['handleResizePointerDown']>[0]))

  pointer('pointermove', 110)
  pointer('pointermove', 120)
  pointer('pointermove', 130)
  expect(frames.size).toBe(1)
  expect(sidebar().sidebarWidth).toBe(220)
  runFrames()
  expect(sidebar().sidebarWidth).toBe(250)
  expect(window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)).toBe('220')

  pointer('pointermove', 140)
  expect(frames.size).toBe(1)
  pointer('pointerup', 140)
  expect(frames.size).toBe(0)
  expect(sidebar().sidebarWidth).toBe(260)
  expect(sidebar().isResizingSidebar).toBe(false)
  expect(window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)).toBe('260')
})

it('a cancelled gesture also flushes and persists its last width', () => {
  const sidebar = mountSidebarWidth()
  act(() => sidebar().handleResizePointerDown({
    button: 0, pointerId: 1, clientX: 100, preventDefault() {},
  } as unknown as Parameters<ReturnType<typeof useSidebarWidth>['handleResizePointerDown']>[0]))
  pointer('pointermove', 130)
  pointer('pointercancel', 130)
  expect(sidebar().sidebarWidth).toBe(250)
  expect(window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)).toBe('250')
})
