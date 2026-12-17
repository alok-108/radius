// @vitest-environment jsdom
// A favicon that failed to load falls back to the generic icon, but only
// until the page's favicon changes or goes away: the next favicon, including
// a return to the one that failed, gets a fresh attempt.
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'

// The cache resolves every favicon to itself, so the hook's own state is all that decides.
vi.mock('../../src/renderer/shared/lib/favicon-cache', () => ({
  ensureFaviconDataUri: async (raw: string) => raw,
  getFaviconCacheSnapshot: () => 0,
  getPreferredFaviconPixelSize: () => 32,
  getRenderableFaviconSrc: (raw: string | null | undefined) => raw ?? undefined,
  hasFaviconResolverBridge: () => true,
  isDirectlyLoadableFavicon: () => false,
  subscribeFaviconCache: () => () => {},
}))
const { useRenderableFavicon } = await import('../../src/renderer/shared/hooks/use-renderable-favicon')

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const a = 'data:image/png;base64,QQ=='
const b = 'data:image/png;base64,Qg=='

it('a failed favicon is retried once the favicon changes or disappears and comes back', async () => {
  let state!: ReturnType<typeof useRenderableFavicon>
  function Harness({ favicon }: { favicon?: string }) {
    state = useRenderableFavicon(favicon)
    return null
  }
  const root = createRoot(document.createElement('div'))
  const render = (favicon?: string) => act(async () => root.render(<Harness favicon={favicon} />))
  try {
    await render(a)
    expect(state.faviconSrc).toBe(a)
    await act(async () => state.handleFaviconError())
    expect(state).toMatchObject({ faviconSrc: undefined, faviconFailed: true })

    // The page changes its favicon and later changes it back.
    await render(b)
    expect(state).toMatchObject({ faviconSrc: b, faviconFailed: false })
    await render(a)
    expect(state).toMatchObject({ faviconSrc: a, faviconFailed: false })

    // It fails again, the page drops its favicon, then sets the same one.
    await act(async () => state.handleFaviconError())
    expect(state.faviconFailed).toBe(true)
    await render(undefined)
    expect(state).toMatchObject({ faviconSrc: undefined, faviconFailed: false })
    await render(a)
    expect(state).toMatchObject({ faviconSrc: a, faviconFailed: false })
  } finally {
    await act(async () => root.unmount())
  }
})
