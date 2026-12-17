import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { BrowserWindow } from 'electron'
import * as contracts from '../../src/shared/shortcuts/contracts.ts'
import '../helpers/electron.ts'
import type { BrowserShortcutsDeps } from '../../src/main/lib/browser-shortcuts.ts'

// The real keybindings store over a real config.toml in a throwaway Radius home.
const home = mkdtempSync(join(tmpdir(), 'radius-zoom-registration-'))
const previousHome = process.env.RADIUS_HOME
process.env.RADIUS_HOME = home
test.after(() => {
  if (previousHome === undefined) delete process.env.RADIUS_HOME
  else process.env.RADIUS_HOME = previousHome
  rmSync(home, { recursive: true, force: true })
})

// Dynamic, so the Electron stand-in is in place before the modules load.
const { getRadiusConfig } = await import('../../src/main/features/settings/radius-config.ts')
const store = await import('../../src/main/lib/keybindings/keybindings-store.ts')
const main = await import('../../src/main/lib/browser-shortcuts.ts')

function configureZoomIn(config: { keys?: string[]; conflict?: contracts.BrowserShortcutConflictPolicy } = {}): void {
  getRadiusConfig().update([
    { path: ['shortcuts', 'page.zoom-in'], value: config.keys },
    { path: ['shortcut_conflicts', 'page.zoom-in'], value: config.conflict },
  ])
}

function onPlatform(t: { after: (fn: () => void) => void }, platform: NodeJS.Platform): void {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { ...original, value: platform })
  t.after(() => {
    Object.defineProperty(process, 'platform', original)
    configureZoomIn()
  })
}

for (const [platform, modifier] of [['darwin', 'Command'], ['win32', 'Control'], ['linux', 'Control']] as const) {
  test(`physical equals bindings survive comparison canonicalization on ${platform}`, t => {
    onPlatform(t, platform)
    assert.equal(contracts.normalizeAcceleratorForElectron('CommandOrControl+=', platform), `${modifier}+=`)
    assert.equal(contracts.normalizeAcceleratorForElectron('CommandOrControl+Shift+=', platform), `Shift+${modifier}+=`.replace('Shift+Control', 'Control+Shift'))
    assert.equal(contracts.normalizeAcceleratorForCompare('CommandOrControl+=', platform),
      contracts.normalizeAcceleratorForCompare('CommandOrControl+Plus', platform))
    const entry = () => store.getEffectiveShortcutEntries(platform).find(e => e.id === 'page.zoom-in')!
    assert.ok(entry().registrationAccelerators?.includes(`${modifier}+=`))
    assert.ok(entry().registrationAccelerators?.includes(`${modifier}+Plus`))
    assert.deepEqual(entry().normalizedAlternateAccelerators, [], 'Comparison aliases may remain deduplicated')
    configureZoomIn({ keys: ['F8', 'CommandOrControl+='] })
    assert.deepEqual(entry().registrationAccelerators, ['F8', `${modifier}+=`])
    configureZoomIn({ keys: ['CommandOrControl+='] })
    assert.equal(entry().accelerator, `${modifier}+=`)
    assert.deepEqual(entry().registrationAccelerators, [`${modifier}+=`])
    configureZoomIn({ keys: ['F9'] })
    assert.deepEqual(entry().registrationAccelerators, ['F9'], 'Remapping must remove default aliases')
    configureZoomIn({ keys: [] })
    assert.deepEqual(entry().registrationAccelerators, [], 'Disabled means no native registrations')
  })
}

test('main registry uses physical zoom aliases through blur, refocus, remapping and disable', t => {
  onPlatform(t, 'darwin')
  const registered = new Map<string, () => void>()
  const sent: string[] = []
  let focused = true
  const owner = { id: 7, isDestroyed: () => false, webContents: { id: 70,
    send: (_channel: string, payload: { id: string }) => sent.push(payload.id) } } as unknown as BrowserWindow
  main.registerBrowserShortcuts({ mainHandlers: {} }, {
    globalShortcut: { isRegistered: (key: string) => registered.has(key),
      register: (key: string, callback: () => void) => { registered.set(key, callback); return true },
      unregister: (key: string) => { registered.delete(key) } },
    getFocusedBrowserShellWindow: () => focused ? owner : null,
  } as unknown as BrowserShortcutsDeps)
  for (const key of ['Command+=', 'Command+Plus', 'Shift+Command+=']) {
    assert.ok(registered.has(key), key)
    registered.get(key)!()
    assert.equal(sent.at(-1), 'page.zoom-in')
  }
  focused = false; main.refreshBrowserShortcuts()
  assert.equal(registered.size, 0)
  focused = true; main.refreshBrowserShortcuts()
  assert.ok(registered.has('Command+='))
  configureZoomIn({ conflict: 'website-first' }); main.refreshBrowserShortcuts()
  assert.equal(registered.has('Command+='), false, 'Website-first must not intercept the page')
  configureZoomIn({ keys: ['F8'] }); main.refreshBrowserShortcuts()
  assert.ok(registered.has('F8'))
  assert.equal(registered.has('Command+='), false)
  configureZoomIn({ keys: [] }); main.refreshBrowserShortcuts()
  assert.equal(registered.has('F8'), false)
})
