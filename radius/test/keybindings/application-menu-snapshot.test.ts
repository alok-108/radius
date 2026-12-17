import assert from 'node:assert/strict'
import test from 'node:test'
import type { MenuItemConstructorOptions } from 'electron'
import '../helpers/electron.ts'
import type { ApplicationMenuCollaborators } from '../../src/main/lib/application-menu.ts'

// Dynamic, so the Electron stand-in is in place before the module loads.
const { installApplicationMenu } = await import('../../src/main/lib/application-menu.ts')

type MenuTemplate = Array<MenuItemConstructorOptions & { submenu?: MenuItemConstructorOptions[] }>

test('all application submenus use one coherent shortcut snapshot per rebuild', t => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' })
  t.after(() => Object.defineProperty(process, 'platform', platform))
  let reads = 0
  const menus: MenuTemplate[] = []
  const dispatched: string[] = []
  const collaborators = {
    Menu: { buildFromTemplate: (template: MenuTemplate) => { menus.push(template); return template }, setApplicationMenu: () => {} },
    runBrowserShortcut: (id: string) => { dispatched.push(id) },
    getEffectiveShortcutEntries: () => {
      reads++
      return [...['app', 'file', 'edit', 'view', 'history', 'developer'].map(menuId => ({
        id: menuId, label: `${menuId}-${reads}`, accelerator: null, menu: { menuId, order: 1 },
      })), { id: 'help.shortcuts', label: 'Keyboard Shortcuts', accelerator: reads === 1 ? 'Command+Shift+/' : 'F8',
        menu: { menuId: 'help', order: 10 } }, { id: 'pane', label: 'Focus Next Split Pane', accelerator: 'Control+Alt+Right',
        scope: 'split-pane', menu: { menuId: 'view', order: 34 } }]
    },
  } as unknown as ApplicationMenuCollaborators
  const deps = {
    getFocusedProfileId: () => 'work', isDefaultBrowser: () => true, listProfiles: () => [],
    getUpdateState: () => ({ status: 'idle', updateChecksEnabled: true, channel: 'nightly', requestedChannel: 'nightly' }),
  } as unknown as Parameters<typeof installApplicationMenu>[0]
  const click = (item: MenuItemConstructorOptions) => (item.click as () => void)()
  installApplicationMenu(deps, collaborators)
  assert.equal(reads, 1)
  for (const name of ['app', 'file', 'edit', 'view', 'history', 'developer']) assert(JSON.stringify(menus[0]).includes(`${name}-1`))
  assert.equal(menus.length, 2, 'application and Dock menus are still installed')
  const edit = menus[0].find(item => item.role === 'editMenu')!.submenu!
  assert.deepEqual(Array.from(edit.flatMap(item => item.role ? [item.role] : [])),
    ['undo', 'redo', 'cut', 'copy', 'paste', 'pasteAndMatchStyle', 'delete', 'selectAll'])
  assert.ok(edit.some(item => item.label === 'Substitutions'))
  assert.ok(edit.some(item => item.label === 'Speech'))
  click(edit.find(item => item.label === 'edit-1')!)
  assert.deepEqual(dispatched.splice(0), ['edit'])
  const view = menus[0].flatMap(item => item.submenu ?? []).find(item => item.label === 'Focus Next Split Pane')
  assert.ok(view)
  assert.equal(view.accelerator, undefined, 'Cocoa must not claim scoped keys on single tabs')
  const help = menus[0].find(item => item.role === 'help')!.submenu![0]
  assert.equal(help.accelerator, 'Command+Shift+/')
  click(help)
  assert.deepEqual(dispatched, ['help.shortcuts'])
  installApplicationMenu(deps, collaborators)
  assert.equal(reads, 2, 'subsequent builds see fresh shortcut configuration')
  const updatedHelp = menus[2].find(item => item.role === 'help')!.submenu![0]
  assert.equal(updatedHelp.accelerator, 'F8', 'Help follows remapping, not a hardcoded Cmd+?')
})

test('no menu item uses an Electron zoom role, which would scale the Radius shell instead of the page', t => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' })
  t.after(() => Object.defineProperty(process, 'platform', platform))
  const menus: MenuTemplate[] = []
  const collaborators = {
    Menu: { buildFromTemplate: (template: MenuTemplate) => { menus.push(template); return template }, setApplicationMenu: () => {} },
    runBrowserShortcut: () => {},
    getEffectiveShortcutEntries: () => [],
  } as unknown as ApplicationMenuCollaborators
  const roles = (items: MenuItemConstructorOptions[]): string[] => items.flatMap(item => [
    ...(item.role ? [String(item.role)] : []),
    ...(Array.isArray(item.submenu) ? roles(item.submenu) : []),
  ])
  for (const showDevMenu of [false, true]) {
    const deps = {
      getFocusedProfileId: () => 'work', isDefaultBrowser: () => true, listProfiles: () => [],
      getUpdateState: () => ({ status: 'idle', updateChecksEnabled: true, channel: 'nightly', requestedChannel: 'nightly' }),
      dev: { showDevMenu, forceUpdateButtonVisible: false, setForceUpdateButtonVisible: () => {} },
    } as unknown as Parameters<typeof installApplicationMenu>[0]
    menus.length = 0
    installApplicationMenu(deps, collaborators)
    const all = menus.flatMap(menu => roles(menu))
    assert.ok(all.includes('togglefullscreen'), 'the walk reaches the View menu')
    // viewMenu is Electron's stock View menu, which contains the zoom roles.
    for (const role of ['zoomIn', 'zoomOut', 'resetZoom', 'viewMenu']) {
      assert.ok(!all.some(found => found.toLowerCase() === role.toLowerCase()), `${role} with showDevMenu=${showDevMenu}`)
    }
  }
})
