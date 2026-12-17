import assert from 'node:assert/strict'
import test from 'node:test'

import { resetElectron } from '../helpers/electron.ts'
import type { OmnibarOverlayShowResponse, OmnibarOverlayUpdateRequest } from '@shared/omnibar-overlay/contracts'
import type { OmnibarOverlayDeps } from '../../src/main/features/navigation/omnibar-overlay.ts'

const { mainOmnibarPresenter, registerOmnibarOverlayHandlers } = await import('../../src/main/features/navigation/omnibar-overlay.ts')

// Open the legacy AppKit omnibar through main and record what main sends it.
function openLegacyOmnibar() {
  const updates: Array<{ promptId: string; payload: Record<string, unknown> }> = []
  let respond: (response: OmnibarOverlayShowResponse) => void = () => {}
  resetElectron()
  registerOmnibarOverlayHandlers({
    BrowserWindow: {},
    getNativeOmnibarOverlayBridge: () => ({
      isAvailable: () => true,
      showOmnibarOverlay: () => new Promise<OmnibarOverlayShowResponse>((resolve) => { respond = resolve }),
      updateOmnibarOverlay: (promptId: string, payload: Record<string, unknown>) => { updates.push({ promptId, payload }); return true },
      hideOmnibarOverlay: () => { respond({ action: 'dismiss', value: null }); return true },
    }),
    getNativeBrowserShellBridge: () => ({ isOmniboxAvailable: () => false }),
    getNativeBrowserShellIdForWebContents: () => null,
    getNativeAppearanceForWindow: () => 'light',
    enterNativeBrowserSurface: () => {},
    leaveNativeBrowserSurface: () => {},
  } as unknown as OmnibarOverlayDeps)
  const window = {
    id: 1, isDestroyed: () => false, getContentBounds: () => ({ width: 900 }),
    getNativeWindowHandle: () => Buffer.alloc(8), webContents: {},
  }
  const presenter = mainOmnibarPresenter(window as never)
  const response = presenter.show(
    { promptId: 'prompt', initialValue: 'exa', anchorRect: { x: 10, y: 10, width: 600, height: 32 } },
    () => {},
  )
  const close = async () => { presenter.hide('prompt'); await response }
  return { update: (request: OmnibarOverlayUpdateRequest) => presenter.update(request), updates, close }
}

test('main forwards the unchanged-default signal and the result identity to the native overlay', async () => {
  const omnibar = openLegacyOmnibar()
  const suggestions = [{ id: 'row', title: 'Example', url: 'https://example.test/' }]

  assert.equal(await omnibar.update({
    promptId: 'prompt', suggestions, defaultIndex: 0, defaultMatchChanged: false,
    resultSeq: 3, sessionId: 'native-1', done: true,
  }), true)

  assert.deepEqual(omnibar.updates, [{
    promptId: 'prompt',
    payload: {
      appearance: 'light', suggestions, scope: null, selection: null, defaultIndex: 0,
      defaultMatchChanged: false, resultSeq: 3, sessionId: 'native-1', done: true,
    },
  }])
  await omnibar.close()
})

test('main treats a missing default signal as a changed default and drops a malformed result identity', async () => {
  const omnibar = openLegacyOmnibar()

  assert.equal(await omnibar.update({
    promptId: 'prompt', suggestions: [], resultSeq: 1.5, sessionId: '', done: true,
  }), true)

  const [{ payload }] = omnibar.updates
  assert.equal(payload.defaultMatchChanged, true)
  assert.equal(payload.resultSeq, undefined)
  assert.equal(payload.sessionId, undefined)
  await omnibar.close()
})

test('a result batch older than the one already shown never repaints the native overlay', async () => {
  const omnibar = openLegacyOmnibar()
  const batch = (resultSeq: number) => ({ promptId: 'prompt', suggestions: [], resultSeq, sessionId: 'native-1', done: true })

  await omnibar.update(batch(4))
  await omnibar.update(batch(3))

  assert.deepEqual(omnibar.updates.map(({ payload }) => payload.resultSeq), [4])
  await omnibar.close()
})
