import assert from 'node:assert/strict'
import test from 'node:test'
import type { BrowserWindow } from 'electron'
import '../helpers/electron.ts'
import type { BrowserShortcutsDeps, ExtensionCommandShortcut } from '../../src/main/lib/browser-shortcuts.ts'

// Dynamic, so the Electron stand-in is in place before the module loads.
const main = await import('../../src/main/lib/browser-shortcuts.ts')

// Extension `commands` come from third-party manifests. Electron throws a
// TypeError for an accelerator it cannot parse; that must not escape from a
// focus change, which would take down the main process.

function electronGlobalShortcut() {
  const registered = new Map<string, () => void>()
  const parse = (accelerator: string) => {
    if (accelerator.endsWith('+')) throw new TypeError(`Error processing argument at index 0, conversion failure from ${accelerator}`)
  }
  return {
    registered,
    globalShortcut: {
      isRegistered: (accelerator: string) => { parse(accelerator); return registered.has(accelerator) },
      register: (accelerator: string, callback: () => void) => { parse(accelerator); registered.set(accelerator, callback); return true },
      unregister: (accelerator: string) => { parse(accelerator); registered.delete(accelerator) },
    },
  }
}

const shortcut = (accelerator: string, commandName: string): ExtensionCommandShortcut =>
  ({ accelerator, extensionId: 'extension-1', commandName })

test('a malformed extension accelerator is skipped, and the extension\'s valid ones still register and run', (t) => {
  const { registered, globalShortcut } = electronGlobalShortcut()
  let focused = true
  const owner = { id: 7, isDestroyed: () => false, webContents: { id: 70, send() {} } } as unknown as BrowserWindow
  const errors = t.mock.method(console, 'error', () => {})
  main.registerBrowserShortcuts({ mainHandlers: {} }, {
    globalShortcut,
    getFocusedBrowserShellWindow: () => focused ? owner : null,
  } as unknown as BrowserShortcutsDeps)

  const executed: string[] = []
  main.configureExtensionCommandShortcuts({
    list: () => [shortcut('Alt+Bad+', 'broken'), shortcut('Alt+Shift+K', 'works')],
    execute: ({ commandName }) => { executed.push(commandName) },
  })
  registered.get('Alt+Shift+K')!()
  assert.deepEqual(executed, ['works'])
  assert.ok(errors.mock.callCount() > 0, 'the bad accelerator is reported')

  // Blur and refocus re-run registration with the bad accelerator still listed.
  focused = false
  main.refreshBrowserShortcutRegistration()
  assert.equal(registered.has('Alt+Shift+K'), false)
  focused = true
  main.refreshBrowserShortcutRegistration()
  assert.ok(registered.has('Alt+Shift+K'))
  main.configureExtensionCommandShortcuts(null)
})
