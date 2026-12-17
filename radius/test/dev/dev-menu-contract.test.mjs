import test from 'node:test'
import assert from 'node:assert/strict'
import '../helpers/electron.ts'

// Dynamic, so the Electron stand-in is in place before the module loads.
const { buildApplicationMenuTemplate, buildDockMenuTemplate } = await import('../../src/main/lib/application-menu.ts')
const { getEffectiveShortcutEntries } = await import('../../src/main/lib/keybindings/keybindings-store.ts')

/** Records every call made to a deps function, by name. */
function createDeps({ dev } = {}) {
  const calls = []
  const record = (name) => (...args) => {
    calls.push([name, ...args])
  }
  const deps = {
    createWindow: record('createWindow'),
    createPrivateWindow: record('createPrivateWindow'),
    openSettings: record('openSettings'),
    getUpdateState: () => ({ status: 'idle' }),
    runUpdateAction: record('runUpdateAction'),
    openProfileWindow: record('openProfileWindow'),
    createSpace: record('createSpace'),
    setDefaultBrowser: record('setDefaultBrowser'),
    keepInDock: record('keepInDock'),
    isDefaultBrowser: () => false,
    listProfiles: () => [],
    getFocusedProfileId: () => null,
    ...(dev ? { dev: dev(record) } : {}),
  }
  return { deps, calls }
}

function createDevDeps(overrides = {}) {
  return createDeps({
    dev: (record) => ({
      showDevMenu: true,
      forceUpdateButtonVisible: false,
      setForceUpdateButtonVisible: record('dev.setForceUpdateButtonVisible'),
      showUpdateProgressWindowPreview: record('dev.showUpdateProgressWindowPreview'),
      openJavaScriptDialogPlayground: record('dev.openJavaScriptDialogPlayground'),
      worktreeCreationDebugScenario: 'normal',
      setWorktreeCreationDebugScenario: record('dev.setWorktreeCreationDebugScenario'),
      populateNewUserEducationTabs: record('dev.populateNewUserEducationTabs'),
      ...overrides,
    }),
  })
}

function buildMenu(deps, options = {}) {
  const shortcuts = []
  const template = buildApplicationMenuTemplate(deps, {
    platform: 'darwin',
    isPackaged: false,
    appName: 'Radius',
    showReplayMenu: false,
    shortcutSnapshot: [],
    collaborators: {
      Menu: {},
      getEffectiveShortcutEntries: () => [],
      runBrowserShortcut: (id) => {
        shortcuts.push(id)
      },
    },
    ...options,
  })
  return { template, shortcuts }
}

function topMenu(template, label) {
  return template.find((item) => item.label === label)
}

function findItem(items, label) {
  for (const item of items ?? []) {
    if (item.label === label) return item
    const nested = Array.isArray(item.submenu) ? findItem(item.submenu, label) : undefined
    if (nested) return nested
  }
  return undefined
}

function click(item, menuItem = {}) {
  assert.ok(item, 'menu item exists')
  assert.equal(typeof item.click, 'function', `${item.label} is clickable`)
  item.click(menuItem, undefined, {})
}

test('development builds expose a Dev menu with the update-button override', () => {
  assert.equal(topMenu(buildMenu(createDeps().deps).template, 'Dev'), undefined)
  assert.equal(
    topMenu(buildMenu(createDevDeps({ showDevMenu: false }).deps).template, 'Dev'),
    undefined,
  )

  const { deps, calls } = createDevDeps({ forceUpdateButtonVisible: true })
  const dev = topMenu(buildMenu(deps).template, 'Dev')
  assert.ok(dev, 'Dev menu is shown')

  const override = findItem(dev.submenu, 'Override to Show Update Button')
  assert.equal(override.type, 'checkbox')
  assert.equal(override.checked, true)
  // Electron flips `checked` before calling click; the menu forwards that value.
  click(override, { checked: false })
  click(override, { checked: true })
  click(findItem(dev.submenu, 'Show Update Progress Window Preview'))

  assert.deepEqual(calls, [
    ['dev.setForceUpdateButtonVisible', false],
    ['dev.setForceUpdateButtonVisible', true],
    ['dev.showUpdateProgressWindowPreview'],
  ])
})

test('the Dev menu opens the dialog playground in a Radius tab', () => {
  const { deps, calls } = createDevDeps()
  click(findItem(topMenu(buildMenu(deps).template, 'Dev').submenu, 'Dialog Playground'))
  assert.deepEqual(calls, [['dev.openJavaScriptDialogPlayground']])

  const withoutPlayground = createDevDeps({ openJavaScriptDialogPlayground: undefined })
  assert.equal(
    findItem(topMenu(buildMenu(withoutPlayground.deps).template, 'Dev').submenu, 'Dialog Playground'),
    undefined,
  )
})

test('incognito windows are exposed through shortcuts and menus', () => {
  // The File menu item comes from the shortcut registry, with its accelerator,
  // and dispatches the registry shortcut.
  const { deps, calls } = createDeps()
  const { template, shortcuts } = buildMenu(deps, { shortcutSnapshot: getEffectiveShortcutEntries('darwin') })
  const fileItem = findItem(topMenu(template, 'File').submenu, 'New Incognito Window')
  assert.ok(fileItem, 'File menu has New Incognito Window')
  assert.equal(fileItem.accelerator, 'CommandOrControl+Shift+N')
  click(fileItem)
  assert.deepEqual(shortcuts, ['app.new-incognito-window'])

  // The Dock menu opens a private window directly.
  const dockItem = findItem(buildDockMenuTemplate(deps), 'New Incognito Window')
  click(dockItem)
  assert.deepEqual(calls, [['createPrivateWindow']])
})
