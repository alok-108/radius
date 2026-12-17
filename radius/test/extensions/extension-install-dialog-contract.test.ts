import assert from 'node:assert/strict'
import test from 'node:test'
import '../helpers/electron.ts'
import type { ExtensionInstallDialogDeps } from '../../src/main/features/browser-extensions/install-dialog.ts'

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

test('optional extension permission prompts attach to the window presenting the Space', () => {
  const main = readFileSync(resolve(repoRoot, 'src/main/index.ts'), 'utf8')
  const prompt = main.slice(
    main.indexOf('async function confirmExtensionPermissionRequest('),
    main.indexOf('function registerExtensionPermissionRequestHandlers('),
  )
  assert.match(prompt, /dialog\.showMessageBox\(\s*sourceWindow \? profileSpaceHost\(sourceWindow\) : undefined,/)
})
