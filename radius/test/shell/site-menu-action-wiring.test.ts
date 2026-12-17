import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { MenuItemConstructorOptions } from 'electron'
import '../helpers/electron.ts'
import type { ApplicationMenuCollaborators, ApplicationMenuDeps } from '../../src/main/lib/application-menu'
import type { BrowserShellUpdateState } from '../../src/shared/updates/contracts'

// Dynamic, so the Electron stand-in is in place before the module loads.
const { buildApplicationMenuTemplate } = await import('../../src/main/lib/application-menu.ts')

const repoRoot = resolve(import.meta.dirname, '../..')

function source(path: string): string {
  return readFileSync(resolve(repoRoot, path), 'utf8')
}

test('browser cell top bar forwards all site-menu actions required by the address bar', () => {
  const addressBarSource = source('src/renderer/features/navigation/components/address-bar.tsx')
  const cellActionsSource = source('src/renderer/features/shell/hooks/use-browser-cell-actions.ts')
  const cellTopBarSource = source('src/renderer/features/shell/components/browser-cell-top-bar.tsx')

  assert.match(addressBarSource, /&& getAutoPipEnabled/)
  assert.match(addressBarSource, /&& setAutoPipEnabled/)
  assert.match(cellActionsSource, /getAutoPipEnabled: \(\) => Promise<boolean>/)
  assert.match(cellActionsSource, /setAutoPipEnabled: \(enabled: boolean\) => Promise<void>/)
  assert.match(cellActionsSource, /getAutoPipEnabled: getAutoPipEnabledCell/)
  assert.match(cellActionsSource, /setAutoPipEnabled: setAutoPipEnabledCell/)
  assert.match(cellTopBarSource, /getAutoPipEnabled=\{cell\.actions\.getAutoPipEnabled\}/)
  assert.match(cellTopBarSource, /setAutoPipEnabled=\{cell\.actions\.setAutoPipEnabled\}/)
})

function buildAppSubmenu(deps: ApplicationMenuDeps): MenuItemConstructorOptions[] {
  const template = buildApplicationMenuTemplate(deps, {
    platform: 'darwin',
    isPackaged: true,
    appName: 'Radius',
    showReplayMenu: false,
    shortcutSnapshot: [],
    collaborators: {
      Menu: {} as ApplicationMenuCollaborators['Menu'],
      getEffectiveShortcutEntries: () => [],
      runBrowserShortcut: () => {},
    },
  })
  const appMenu = template.find((item) => item.label === 'Radius')
  assert.ok(Array.isArray(appMenu?.submenu), 'the Radius app menu exists')
  return appMenu.submenu
}

function createMenuDeps(isDefaultBrowser: boolean, calls: string[]): ApplicationMenuDeps {
  const record = (name: string) => () => {
    calls.push(name)
  }
  return {
    createWindow: record('createWindow'),
    createPrivateWindow: record('createPrivateWindow'),
    openSettings: record('openSettings'),
    getUpdateState: () => ({ status: 'idle' }) as BrowserShellUpdateState,
    runUpdateAction: record('runUpdateAction'),
    openProfileWindow: record('openProfileWindow'),
    createSpace: record('createSpace'),
    setDefaultBrowser: record('setDefaultBrowser'),
    keepInDock: record('keepInDock'),
    isDefaultBrowser: () => isDefaultBrowser,
    listProfiles: () => [],
    getFocusedProfileId: () => null,
  }
}

test('application menu exposes the default-browser action', () => {
  const calls: string[] = []
  const item = buildAppSubmenu(createMenuDeps(false, calls))
    .find((entry) => entry.label === 'Set as Default Browser')
  assert.ok(item, 'the app menu has Set as Default Browser')
  assert.equal(item.enabled, true)
  assert.equal(typeof item.click, 'function')
  item.click?.({} as Electron.MenuItem, undefined, {} as Electron.KeyboardEvent)
  assert.deepEqual(calls, ['setDefaultBrowser'])

  // Already the default browser: the item stays visible but cannot be picked.
  const alreadyDefault = buildAppSubmenu(createMenuDeps(true, []))
    .find((entry) => entry.label === 'Set as Default Browser')
  assert.equal(alreadyDefault?.enabled, false)
})
