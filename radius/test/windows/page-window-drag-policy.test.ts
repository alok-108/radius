import assert from 'node:assert/strict'
import test from 'node:test'
import { sanitizeNativeBrowserShellState } from '../../src/shared/native-shell/sanitize'
import type { NativeBrowserShellGeometry } from '../../src/shared/native-shell/contracts'
import { resolvePageWindowDragRect } from '../../src/main/features/window/page-window-drag-policy'

function fixture() {
  const state = sanitizeNativeBrowserShellState({ shellId: 'page-drag', activeTabId: 7, nativeLayoutRevision: 2,
    singlePaneLayout: { enabled: true, targetWebContentsId: 7, layoutRevision: 3 },
    tabs: [{ tabId: 7, active: true, url: 'https://fixture.test' }] })
  const geometry = { shellId: state.shellId, enabled: true, targetWebContentsId: 7,
    layoutRevision: 3, nativeLayoutRevision: 2,
    viewportRect: { x: 306, y: 6, width: 600, height: 700 },
    viewportVisibilityAuthoritative: true, managedViewportTargetWebContentsIds: [7], visibleViewportTargetWebContentsIds: [7],
  } as NativeBrowserShellGeometry
  return { state, geometry }
}

test('only the top of a current unsplit native viewport is eligible, including page zoom', () => {
  const { state, geometry } = fixture()
  for (const zoom of [0.5, 1, 1.25, 2]) {
    assert.deepEqual(resolvePageWindowDragRect(state, geometry, 7, zoom), { x: 306, y: 6, width: 600, height: 32 * zoom })
  }
  // Single refers to one visible pane, not to the number of background tabs.
  state.tabs.push({ ...state.tabs[0]!, tabId: 9, active: false })
  assert.ok(resolvePageWindowDragRect(state, geometry, 7, 1))
  assert.equal(resolvePageWindowDragRect(state, geometry, 9, 1), null)
})

test('splits, fullscreen, hidden content and stale geometry never become page drag regions', () => {
  const { state, geometry } = fixture()
  for (const patch of [
    { singlePaneLayout: { ...state.singlePaneLayout, enabled: false } },
    { contentFullscreen: true }, { contentFullscreenWebContentsId: 7 }, { browserContentHidden: true },
    { activeTabId: 9 }, { nativeLayoutRevision: 3 },
    { singlePaneLayout: { ...state.singlePaneLayout, layoutRevision: 4 } },
  ]) assert.equal(resolvePageWindowDragRect({ ...state, ...patch }, geometry, 7, 1), null)
  for (const patch of [
    { shellId: 'foreign' }, { viewportVisibilityAuthoritative: false },
    { visibleViewportTargetWebContentsIds: [] }, { managedViewportTargetWebContentsIds: [] },
    { viewportRect: { x: NaN, y: 0, width: 100, height: 100 } },
  ]) assert.equal(resolvePageWindowDragRect(state, { ...geometry, ...patch }, 7, 1), null)
  for (const zoom of [NaN, Infinity, 0, -1]) assert.equal(resolvePageWindowDragRect(state, geometry, 7, zoom), null)
  assert.equal(resolvePageWindowDragRect(state, null, 7, 1), null)
})
