import assert from 'node:assert/strict'
import test from 'node:test'
import '../helpers/electron.ts'
import type { BrowserWindow, MessageBoxOptions } from 'electron'
import type { ExtensionInstallDialogDeps } from '../../src/main/features/browser-extensions/install-dialog.ts'
import { confirmExtensionPermissionRequest } from '../../src/main/features/browser-extensions/permission-prompt.ts'

// Dynamic, so the stand-in is in place before the module loads.
const { showExtensionInstallDialog } = await import('../../src/main/features/browser-extensions/install-dialog.ts')

const request = { name: 'Dark  Reader', warnings: ['Read your browsing history', '  '] }

function harness(native: { available: boolean; decision?: string }, response = 0) {
  const shown: string[] = []
  const nativePayloads: Array<{ title: string; permissions?: string[]; primaryLabel: string }> = []
  const boxes: Array<{ parent: unknown; options: { message: string; buttons: string[]; cancelId: number } }> = []
  const deps = {
    getNativeWorktreeDeleteDialogBridge: () => ({
      isExtensionInstallAvailable: () => native.available,
      showExtensionInstallDialog: async (_promptId: string, _handle: unknown, payload: typeof nativePayloads[number]) => {
        shown.push('native')
        nativePayloads.push(payload)
        return native.decision
      },
    }),
    showMessageBox: async (parent: unknown, options: typeof boxes[number]['options']) => {
      shown.push('electron')
      boxes.push({ parent, options })
      return { response }
    },
  } as unknown as ExtensionInstallDialogDeps
  const window = { isDestroyed: () => false, getNativeWindowHandle: () => Buffer.from('window') }
  const show = (source: unknown = window) => showExtensionInstallDialog(
    source as Parameters<typeof showExtensionInstallDialog>[0], request, 'Radius', deps)
  return { show, shown, nativePayloads, boxes, window }
}

test('the native overlay decides the install when it is available', async () => {
  const accepted = harness({ available: true, decision: 'accept' })
  assert.deepEqual(await accepted.show(), { install: true })
  assert.deepEqual(accepted.shown, ['native'])
  assert.equal(accepted.nativePayloads[0].title, 'Add "Dark Reader" to Radius?')
  assert.deepEqual(accepted.nativePayloads[0].permissions, ['Read your browsing history'])
  assert.equal(accepted.nativePayloads[0].primaryLabel, 'Add to Radius')

  for (const decision of ['cancel', 'dismiss']) {
    const declined = harness({ available: true, decision }, 1)
    assert.deepEqual(await declined.show(), { install: false }, decision)
    assert.deepEqual(declined.shown, ['native'])
  }
})

test('the Electron message box asks when the native overlay is unavailable', async () => {
  const accepted = harness({ available: false }, 1)
  assert.deepEqual(await accepted.show(), { install: true })
  assert.deepEqual(accepted.shown, ['electron'])
  assert.equal(accepted.boxes[0].parent, accepted.window)
  assert.equal(accepted.boxes[0].options.message, 'Add "Dark Reader" to Radius?')
  assert.deepEqual(accepted.boxes[0].options.buttons, ['Cancel', 'Add to Radius'])
  assert.equal(accepted.boxes[0].options.cancelId, 0)

  const cancelled = harness({ available: false }, 0)
  assert.deepEqual(await cancelled.show(), { install: false })
})

test('the Electron message box asks when the native overlay fails to show', async () => {
  const h = harness({ available: true, decision: 'show-failed' }, 1)
  assert.deepEqual(await h.show(), { install: true })
  assert.deepEqual(h.shown, ['native', 'electron'])
})

test('a missing or destroyed window is asked without a parent and without the native overlay', async () => {
  for (const source of [null, { isDestroyed: () => true }]) {
    const h = harness({ available: true, decision: 'accept' }, 1)
    assert.deepEqual(await h.show(source), { install: true })
    assert.deepEqual(h.shown, ['electron'])
    assert.equal(h.boxes[0].parent, undefined)
  }
})

test('optional extension permission prompts attach to the window presenting the Space', async () => {
  const owner = { id: 'owner' } as unknown as BrowserWindow
  const host = { id: 'space-host' } as unknown as BrowserWindow
  const asked: Array<{ parent: unknown; message?: string; detail?: string }> = []
  const deps = (response: number) => ({
    isPackaged: true, env: {}, appName: 'Radius',
    presentingWindow: (window: BrowserWindow) => (window === owner ? host : window),
    showMessageBox: async (parent: BrowserWindow | undefined, options: MessageBoxOptions) => {
      asked.push({ parent, message: options.message, detail: options.detail })
      return { response }
    },
  })
  const request = { extensionName: ' Dark Reader ', permissions: ['tabs'], origins: ['https://a.test/*'], warnings: [' ', 'Read history'] }

  assert.equal(await confirmExtensionPermissionRequest(owner, request, deps(0)), true)
  assert.equal(asked[0].parent, host, 'the prompt goes to the window showing the Space, not the one owning the tab')
  assert.equal(asked[0].message, 'Allow "Dark Reader" in Radius?')
  assert.equal(asked[0].detail, 'Dark Reader wants to:\n- Read history\n- Use tabs\n- Read and change site data for https://a.test/*')

  assert.equal(await confirmExtensionPermissionRequest(null, {}, deps(1)), false)
  assert.equal(asked[1].parent, undefined, 'with no source window the prompt has no parent')
  assert.equal(asked[1].detail, 'This extension is requesting additional access.')
})
