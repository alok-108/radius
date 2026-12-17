// @vitest-environment jsdom
// OSS builds run with no auth backend: main reports `authDisabled` and the
// gate must hand the app straight to its children instead of a sign-in form.
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { BrowserShellWorkOSAuthSession } from '../../src/shared/workos-auth/contracts'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

afterEach(() => {
  vi.resetModules()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  delete (window as { browserShell?: unknown }).browserShell
})

async function renderGateWith(session: BrowserShellWorkOSAuthSession) {
  Object.assign(window, { browserShell: { auth: { getSession: async () => session, onChanged: () => () => {} } } })
  vi.spyOn(console, 'info').mockImplementation(() => {})
  // The sign-in backdrop is a canvas animation; jsdom has none of its APIs.
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('requestAnimationFrame', () => 0)
  // Fresh module graph so each case gets its own session store.
  const { AuthGate } = await import('../../src/renderer/app/AuthGate')
  const container = document.createElement('div')
  const root = createRoot(container)
  await act(async () => root.render(<AuthGate><p data-testid="app">app</p></AuthGate>))
  return { container, unmount: () => act(async () => root.unmount()) }
}

const signedOut = { authenticated: false, user: null, expiresAt: null, sessionId: null, pendingEmailVerification: null }

it('renders the app, not a sign-in form, when main reports auth disabled', async () => {
  const { container, unmount } = await renderGateWith({ ...signedOut, authDisabled: true })
  expect(container.querySelector('[data-testid="app"]')).not.toBeNull()
  expect(container.querySelector('.radius-auth-gate')).toBeNull()
  await unmount()
})

it('still gates a signed-out session when auth is enabled', async () => {
  const { container, unmount } = await renderGateWith(signedOut)
  expect(container.querySelector('[data-testid="app"]')).toBeNull()
  expect(container.querySelector('.radius-auth-gate')).not.toBeNull()
  await unmount()
})
