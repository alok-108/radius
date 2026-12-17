// @vitest-environment jsdom
// In the fullscreen chat the terminal dock is pinned to the bottom of the
// surface. When it opens, the composer, the transcript's bottom inset and the
// right dock must move up by its height; otherwise the terminal covers the
// composer and nothing can be typed. jsdom does no layout, so this checks the
// offsets the layout hands the browser.
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { ChatSurfaceLayout } from '../../src/renderer/features/chat/components/chat-surface-layout'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let cleanup: (() => Promise<void>) | null = null
afterEach(async () => {
  await cleanup?.()
  cleanup = null
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

async function mount() {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const render = (props: Partial<React.ComponentProps<typeof ChatSurfaceLayout>>) => act(async () => root.render(
    <ChatSurfaceLayout presentation="fullscreen" messagesContent={<p>transcript</p>} inputContent={<textarea />}
      bottomDock={<div data-testid="terminal" />} rightDock={<div />} rightDockWidth={360}
      onRightDockWidthChange={() => {}} {...props} />,
  ))
  cleanup = () => act(async () => root.unmount())
  const q = (selector: string) => container.querySelector<HTMLElement>(selector)!
  return {
    render,
    inputFrame: () => q('[data-chat-input-frame]'),
    surface: () => q('[data-browser-shell-chat-presentation]'),
    separator: () => q('[role="separator"]'),
  }
}

it('an open bottom dock lifts the composer, the transcript inset and the right dock by its height', async () => {
  const view = await mount()
  const inset = () => Number.parseFloat(view.surface().style.getPropertyValue('--chat-transcript-bottom-inset'))
  await view.render({ bottomDockOpen: true, bottomDockHeight: 240, rightDockOpen: true })
  expect(view.inputFrame().style.bottom).toBe('240px')
  expect(view.surface().style.getPropertyValue('--chat-bottom-dock-height')).toBe('240px')
  // The transcript's last message scrolls clear of the dock.
  expect(inset()).toBeGreaterThan(240)
  expect(view.separator().style.bottom).toBe('240px')

  await view.render({ bottomDockOpen: false, bottomDockHeight: 240, rightDockOpen: true })
  expect(view.inputFrame().style.bottom).toBe('0px')
  expect(view.surface().style.getPropertyValue('--chat-bottom-dock-height')).toBe('0px')
  expect(inset()).toBeLessThan(240)
})

it('the right dock width is clamped to its bounds', async () => {
  const view = await mount()
  await view.render({ rightDockOpen: true, rightDockWidth: 900, rightDockMinWidth: 280, rightDockMaxWidth: 640 })
  expect(view.separator().getAttribute('aria-valuenow')).toBe('640')
  await view.render({ rightDockOpen: true, rightDockWidth: 100, rightDockMinWidth: 280, rightDockMaxWidth: 640 })
  expect(view.separator().getAttribute('aria-valuenow')).toBe('280')
})
