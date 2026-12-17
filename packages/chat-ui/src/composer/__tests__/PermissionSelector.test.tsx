// @vitest-environment jsdom
// The composer's permission menu opens upward over the transcript and the
// start-chat project controls. It is portaled to <body> so no ancestor's
// overflow or stacking context can clip or cover it.
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it } from 'vitest'
import { PermissionSelector } from '../PermissionSelector'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

afterEach(() => { document.body.innerHTML = '' })

it('opens its menu in a portal on the body, and picking an option reports it', async () => {
  const picked: string[] = []
  const container = document.createElement('div')
  container.style.overflow = 'hidden'
  document.body.append(container)
  const root = createRoot(container)
  await act(async () => root.render(
    <PermissionSelector value="default" onChange={mode => picked.push(mode)}
      options={[{ id: 'default', label: 'Ask first' }, { id: 'full', label: 'Full access' }]} />,
  ))
  try {
    expect(document.querySelector('[data-chat-permission-menu]')).toBeNull()
    await act(async () => container.querySelector('button')!.click())
    const menu = document.querySelector<HTMLElement>('[data-chat-permission-menu]')!
    expect(menu).not.toBeNull()
    expect(menu.parentElement).toBe(document.body)
    expect(container.contains(menu)).toBe(false)

    const fullAccess = [...menu.querySelectorAll('button')].find(button => button.textContent?.includes('Full access'))!
    await act(async () => fullAccess.click())
    expect(picked).toEqual(['full'])
    expect(document.querySelector('[data-chat-permission-menu]')).toBeNull()
  } finally {
    await act(async () => root.unmount())
  }
})
