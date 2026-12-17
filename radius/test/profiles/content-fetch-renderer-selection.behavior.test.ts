import assert from 'node:assert/strict'
import test from 'node:test'

import '../helpers/electron.ts'
import type { ContentFetchIpcBridgeDeps } from '../../src/main/lib/content-fetch/ipc-bridge.ts'

// Replaces the removed nux-renderer-routing extraction tests. Those executed
// pickRendererWebContents, which b16b961d54 replaced with a candidate list. This
// runs the real ipc-bridge module with fake windows and asserts which shell
// renderers a page read is offered to, and in what order.
const { installContentFetchIpcBridge } = await import('../../src/main/lib/content-fetch/ipc-bridge.ts')

type FakeContents = { id: number; destroyed: boolean; isDestroyed(): boolean }
type FakeWindow = { id: number; destroyed: boolean; webContents: FakeContents; isDestroyed(): boolean }

function makeWindow(id: number): FakeWindow {
  return {
    id, destroyed: false, isDestroyed() { return this.destroyed },
    webContents: { id, destroyed: false, isDestroyed() { return this.destroyed } },
  }
}

function fixture() {
  // A Space host window shows a selected hidden runtime; inactive is another
  // runtime of the same host; standalone is an ordinary window; settings has
  // no shell runtime at all.
  const host = makeWindow(1), selected = makeWindow(2), inactive = makeWindow(3)
  const standalone = makeWindow(4), settings = makeWindow(5)
  const windows: FakeWindow[] = [host, selected, inactive, standalone, settings]
  let focused: FakeWindow | null = host
  let active = selected
  let transport: ((request: unknown) => Promise<unknown>) | null = null
  let offered: FakeContents[] = []

  const uninstall = installContentFetchIpcBridge({
    BrowserWindow: { getFocusedWindow: () => focused, getAllWindows: () => windows },
    browserShellWindowForWindow: (window: FakeWindow | null) => {
      if (!window || window.destroyed || window === settings) return null
      return [host, selected, inactive].includes(window) ? active : window
    },
    requestFromOwningWindow: async (candidates: FakeContents[]) => { offered = candidates; return { ok: true } },
    setRendererTransport: (next: typeof transport) => { transport = next },
  } as unknown as ContentFetchIpcBridgeDeps)

  return {
    host, selected, inactive, standalone, settings, windows, uninstall,
    focus: (window: FakeWindow | null) => { focused = window },
    select: (window: FakeWindow) => { active = window },
    async offeredTo(): Promise<number[]> {
      assert.ok(transport, 'installing the bridge registers a renderer transport')
      await transport({ requestId: 'r1', tabId: 1 })
      return Array.from(offered, (contents) => contents.id)
    },
  }
}

test('a read from a background window goes to the Space host\'s selected runtime, never the empty host', async () => {
  const h = fixture()
  try {
    h.focus(null)
    assert.deepEqual(await h.offeredTo(), [h.selected.id, h.standalone.id])
    h.select(h.inactive)
    assert.deepEqual(await h.offeredTo(), [h.inactive.id, h.standalone.id])
  } finally { h.uninstall() }
})

test('the focused window\'s shell is offered the read first, each shell only once', async () => {
  const h = fixture()
  try {
    assert.deepEqual(await h.offeredTo(), [h.selected.id, h.standalone.id])
    h.focus(h.standalone)
    assert.deepEqual(await h.offeredTo(), [h.standalone.id, h.selected.id])
  } finally { h.uninstall() }
})

test('settings windows, destroyed runtimes and destroyed renderer contents are skipped', async () => {
  const h = fixture()
  try {
    h.focus(h.settings)
    h.windows.unshift(h.settings)
    h.selected.destroyed = true
    assert.deepEqual(await h.offeredTo(), [h.standalone.id])
    h.selected.destroyed = false
    h.selected.webContents.destroyed = true
    assert.deepEqual(await h.offeredTo(), [h.standalone.id])
    h.standalone.destroyed = true
    assert.deepEqual(await h.offeredTo(), [])
  } finally { h.uninstall() }
})
