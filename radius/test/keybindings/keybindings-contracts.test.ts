import test from 'node:test'
import assert from 'node:assert/strict'

import {
  BROWSER_SHORTCUTS,
  BROWSER_SHORTCUT_CATEGORIES,
  buildConflictList,
  formatShortcutForDisplay,
  getDefaultConflictPolicy,
  getDefaultShortcutAccelerator,
  getShortcut,
  isShortcutRemappable,
  normalizeAcceleratorForCompare,
  normalizeAcceleratorForElectron,
  parseAccelerator,
  type BrowserShortcutId,
} from '../../src/shared/shortcuts/contracts.ts'
import { getRadiusCoreSurfaceAllowedHostChannels } from '../../src/shared/radius-core-surfaces/capabilities.ts'

test('keybinding catalog keeps stable command ids and categories', () => {
  const ids = BROWSER_SHORTCUTS.map((shortcut) => shortcut.id)
  assert.equal(new Set(ids).size, ids.length)

  for (const id of [
    'tabs.new',
    'tabs.new-in-active-group',
    'tabs.split-right',
    'worktrees.new',
    'app.open-settings',
    'app.new-incognito-window',
    'page.find',
    'page.zoom-in',
    'page.zoom-out',
    'page.zoom-reset',
    'address-bar.focus',
    'chat.focus-composer',
    'chat.split-with-page',
    'chat.attach-project',
    'chat.copy-branch',
  ] satisfies BrowserShortcutId[]) {
    assert.equal(getShortcut(id)?.id, id)
  }

  assert.deepEqual(
    BROWSER_SHORTCUT_CATEGORIES.map((category) => category.id),
    [
      'radius',
      'file',
      'edit',
      'view',
      'tabs',
      'bookmarks',
      'history',
      'extensions',
      'profiles',
      'window',
      'developer',
      'help',
    ],
  )
})

test('the chat page is allowed the focus intent that delivers the focus-composer shortcut', () => {
  assert.ok(getRadiusCoreSurfaceAllowedHostChannels('chat').includes('newtab:focus-intent'))
})

test('accelerators normalize consistently for comparison and Electron', () => {
  assert.deepEqual(parseAccelerator('CommandOrControl+Shift+t', 'darwin'), {
    key: 'T',
    modifiers: ['shift', 'command'],
  })
  assert.equal(
    normalizeAcceleratorForCompare('CommandOrControl+Shift+t', 'darwin'),
    'shift+command+t',
  )
  assert.equal(
    normalizeAcceleratorForCompare('CommandOrControl+Shift+Plus', 'darwin'),
    'command+plus',
  )
  assert.equal(
    normalizeAcceleratorForCompare('CommandOrControl+=', 'darwin'),
    'command+plus',
  )
  assert.equal(
    normalizeAcceleratorForElectron('cmdorctrl+plus', 'darwin'),
    'Command+Plus',
  )
  assert.equal(
    normalizeAcceleratorForElectron('CommandOrControl+Shift+Plus', 'darwin'),
    'Command+Plus',
  )
  assert.equal(
    normalizeAcceleratorForElectron('CommandOrControl+=', 'darwin'),
    'Command+=',
  )
  assert.equal(
    normalizeAcceleratorForElectron('CommandOrControl+\\', 'darwin'),
    'Command+\\',
  )
  assert.equal(
    normalizeAcceleratorForElectron('CommandOrControl+-', 'darwin'),
    'Command+-',
  )
})

test('shortcut display uses macOS menu glyphs', () => {
  assert.equal(formatShortcutForDisplay('CommandOrControl+T', 'darwin'), '⌘T')
  assert.equal(formatShortcutForDisplay('CommandOrControl+Shift+N', 'darwin'), '⇧⌘N')
  assert.equal(formatShortcutForDisplay('CommandOrControl+Alt+N', 'darwin'), '⌥⌘N')
  assert.equal(formatShortcutForDisplay('Alt+CommandOrControl+I', 'darwin'), '⌥⌘I')
  assert.equal(formatShortcutForDisplay('CommandOrControl+Plus', 'darwin'), '⌘+')
  assert.equal(formatShortcutForDisplay('CommandOrControl+-', 'darwin'), '⌘-')
  // Windows and Linux spell shortcuts out with Ctrl/Alt/Shift.
  for (const platform of ['win32', 'linux'] as const) {
    assert.equal(formatShortcutForDisplay('CommandOrControl+T', platform), 'Ctrl+T')
    assert.equal(formatShortcutForDisplay('CommandOrControl+Shift+N', platform), 'Ctrl+Shift+N')
    assert.equal(formatShortcutForDisplay('Alt+CommandOrControl+I', platform), 'Ctrl+Alt+I')
    assert.equal(formatShortcutForDisplay('Control+Alt+Up', platform), 'Ctrl+Alt+↑')
    assert.equal(formatShortcutForDisplay('CommandOrControl+Plus', platform), 'Ctrl++')
    assert.equal(formatShortcutForDisplay('CommandOrControl+Enter', platform), 'Ctrl+Enter')
    assert.equal(formatShortcutForDisplay('Command+K', platform), 'Win+K')
  }
})

test('platform defaults and remapping flags are exposed from the catalog', () => {
  assert.equal(getDefaultShortcutAccelerator('tabs.new', 'darwin'), 'CommandOrControl+T')
  assert.equal(getDefaultShortcutAccelerator('tabs.new-in-active-group', 'darwin'), 'CommandOrControl+N')
  assert.equal(getDefaultShortcutAccelerator('worktrees.new', 'darwin'), 'CommandOrControl+Alt+N')
  assert.equal(BROWSER_SHORTCUTS.some(shortcut => shortcut.id === 'chat.toggle-side-panel'), false)
  assert.equal(getDefaultShortcutAccelerator('chat.focus-composer', 'darwin'), 'CommandOrControl+E')
  assert.equal(getDefaultShortcutAccelerator('chat.attach-project', 'darwin'), 'CommandOrControl+O')
  assert.equal(getShortcut('app.new-window' as BrowserShortcutId), undefined)
  assert.equal(normalizeAcceleratorForElectron(
    getDefaultShortcutAccelerator('tabs.new-in-active-group', 'darwin'),
    'darwin',
  ), 'Command+N')
  assert.equal(
    getDefaultShortcutAccelerator('chat.copy-branch', 'darwin'),
    null,
    'copy branch should ship unbound so web apps can own Cmd+Shift+Period',
  )
  assert.equal(getDefaultShortcutAccelerator('app.new-incognito-window', 'darwin'), 'CommandOrControl+Shift+N')
  assert.equal(getDefaultShortcutAccelerator('page.zoom-in', 'darwin'), 'CommandOrControl+Plus')
  assert.deepEqual(getShortcut('page.zoom-in')?.alternateAccelerators, [
    'CommandOrControl+=',
    'CommandOrControl+Shift+=',
  ])
  assert.equal(getDefaultShortcutAccelerator('page.zoom-out', 'darwin'), 'CommandOrControl+-')
  assert.deepEqual(getShortcut('page.zoom-out')?.alternateAccelerators, [
    'CommandOrControl+Shift+-',
  ])
  assert.equal(getDefaultShortcutAccelerator('page.zoom-reset', 'darwin'), 'CommandOrControl+0')
  assert.equal(getDefaultShortcutAccelerator('tabs.select-1', 'darwin'), 'Command+1')
  assert.equal(getDefaultShortcutAccelerator('tabs.select-8', 'darwin'), 'Command+8')
  assert.equal(getDefaultShortcutAccelerator('tabs.select-9', 'darwin'), 'Command+9')
  assert.equal(getDefaultShortcutAccelerator('tabs.select-1', 'linux'), null)
  assert.equal(getDefaultShortcutAccelerator('tabs.select-1', 'win32'), null)
  assert.equal(getDefaultShortcutAccelerator('app.close-window', 'darwin'), null)
  assert.equal(getDefaultShortcutAccelerator('app.close-window', 'win32'), 'CommandOrControl+Shift+W')
  assert.equal(isShortcutRemappable(getShortcut('tabs.new')!), true)
  assert.equal(isShortcutRemappable(getShortcut('nav.stop')!), false)
  assert.equal(getDefaultConflictPolicy(getShortcut('tabs.new')!), 'radius-first')
  assert.equal(getDefaultConflictPolicy(getShortcut('page.find')!), 'website-first')
  assert.equal(getDefaultConflictPolicy(getShortcut('page.find-next')!), 'website-first')
  assert.equal(getDefaultConflictPolicy(getShortcut('page.find-prev')!), 'website-first')
})

test('conflict detection distinguishes remappable, native, and reserved owners', () => {
  const effective: Partial<Record<BrowserShortcutId, string | null>> = {
    'tabs.new': 'CommandOrControl+A',
    'tabs.close': 'CommandOrControl+A',
  }

  assert.deepEqual(
    buildConflictList('tabs.new', 'CommandOrControl+A', effective, 'darwin')
      .map((conflict) => ({
        id: conflict.id,
        kind: conflict.kind,
        remappable: conflict.remappable,
        severity: conflict.severity,
      })),
    [
      {
        id: 'tabs.close',
        kind: 'command',
        remappable: true,
        severity: 'blocked',
      },
      {
        id: 'native.select-all',
        kind: 'native',
        remappable: false,
        severity: 'warning',
      },
    ],
  )

  assert.deepEqual(
    buildConflictList('tabs.new', 'Command+Tab', {}, 'darwin')
      .map((conflict) => ({
        id: conflict.id,
        kind: conflict.kind,
        severity: conflict.severity,
      })),
    [
      {
        id: 'reserved.app-switcher',
        kind: 'reserved',
        severity: 'blocked',
      },
    ],
  )

  assert.deepEqual(
    buildConflictList('tabs.new', 'CommandOrControl+K', {}, 'darwin')
      .map((conflict) => ({
        id: conflict.id,
        kind: conflict.kind,
        severity: conflict.severity,
      })),
    [
      {
        id: 'website.command-palette',
        kind: 'website',
        severity: 'warning',
      },
    ],
  )
})

test('command-d splits right on Mac without conflicting with bookmarks or split options', () => {
  const split = getShortcut('tabs.split-right')!
  assert.equal(getDefaultShortcutAccelerator(split.id, 'darwin'), 'Command+D')
  assert.equal(split.target, 'renderer')
  assert.equal(isShortcutRemappable(split), true)
  assert.equal(getDefaultConflictPolicy(split), 'radius-first')
  assert.equal(split.menu?.menuId, 'view')
  assert.equal(getDefaultShortcutAccelerator('bookmark.toggle', 'darwin'), null)
  assert.equal(getDefaultShortcutAccelerator('tabs.split', 'darwin'), 'CommandOrControl+\\')
  const effective = Object.fromEntries(BROWSER_SHORTCUTS.map(shortcut => [
    shortcut.id, getDefaultShortcutAccelerator(shortcut.id, 'darwin'),
  ]))
  assert.deepEqual(buildConflictList(split.id, 'Command+D', effective, 'darwin'), [])
  for (const platform of ['win32', 'linux'] as const) {
    assert.equal(getDefaultShortcutAccelerator(split.id, platform), null)
    assert.equal(getDefaultShortcutAccelerator('bookmark.toggle', platform), 'CommandOrControl+D')
  }

})

test('command-j and control-backtick share one remappable terminal split command', () => {
  const split = getShortcut('terminal.split-down')
  assert.ok(split)
  assert.equal(getDefaultShortcutAccelerator(split.id, 'darwin'), 'Command+J')
  assert.equal(split.target, 'renderer')
  assert.equal(isShortcutRemappable(split), true)
  assert.equal(getDefaultConflictPolicy(split), 'radius-first')
  assert.equal(split.menu?.menuId, 'view')
  assert.ok(!BROWSER_SHORTCUTS.some(shortcut => shortcut.id === 'terminal.toggle' as BrowserShortcutId))
  assert.deepEqual(split.alternateAccelerators, ['Control+`'])
  assert.equal(getDefaultShortcutAccelerator(split.id, 'win32'), 'Control+`')
  assert.equal(getDefaultShortcutAccelerator(split.id, 'linux'), 'Control+`')
})

test('Radius internal pages forward shortcut keys to the host for website-first fallback; Chromium and DevTools pages do not', async () => {
  const sent: Array<{ channel: string; payload: unknown }> = []
  const listeners: Array<(event: KeyboardEvent) => void> = []
  const location = { protocol: 'radius:' }
  // A subframe: the window-drag and picture-in-picture installers stay out of the way.
  const window = { top: null, location, setTimeout: (callback: () => void) => { callback(); return 0 } }
  const document = {
    addEventListener: (type: string, listener: (event: KeyboardEvent) => void) => { if (type === 'keydown') listeners.push(listener) },
  }
  const page = { window: { ...window, document }, document, location,
    hostBridge: { send: (channel: string, payload: unknown) => { sent.push({ channel, payload }) } } }
  Object.assign(globalThis, page)
  try {
    await import('../../src/preload/contentview-keybindings.ts')
    const press = (protocol: string, event: Partial<KeyboardEvent>) => {
      location.protocol = protocol
      for (const listener of listeners) {
        listener({ isTrusted: true, isComposing: false, defaultPrevented: false,
          metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...event } as KeyboardEvent)
      }
      return sent.splice(0)
    }
    const forwarded = (accelerator: string, defaultPrevented = false) => [
      { channel: 'browser-shell:keybinding-event', payload: { accelerator, defaultPrevented } },
    ]
    assert.equal(listeners.length, 1)
    assert.deepEqual(press('radius:', { key: 'f', metaKey: true }), forwarded('Command+F'))
    assert.deepEqual(press('https:', { key: '+', ctrlKey: true, shiftKey: true, defaultPrevented: true }), forwarded('Control+Shift+Plus', true))
    assert.deepEqual(press('radius:', { key: 'Escape' }), forwarded('Esc'))
    assert.deepEqual(press('chrome:', { key: 'f', metaKey: true }), [])
    assert.deepEqual(press('devtools:', { key: 'f', metaKey: true }), [])
    assert.deepEqual(press('radius:', { key: 'f', metaKey: true, isTrusted: false }), [], 'a page-synthesized key is not a shortcut')
    assert.deepEqual(press('radius:', { key: 'f' }), [], 'plain typing stays in the page')
    assert.deepEqual(press('radius:', { key: 'f', metaKey: true, isComposing: true }), [])
  } finally {
    for (const name of Object.keys(page)) delete (globalThis as Record<string, unknown>)[name]
  }
})


test('command-shift-d splits below on Mac and no longer toggles the theme', () => {
  const split = getShortcut('tabs.split-down')!
  assert.equal(getDefaultShortcutAccelerator(split.id, 'darwin'), 'Command+Shift+D')
  assert.equal(getDefaultShortcutAccelerator('theme.toggle', 'darwin'), null)
  assert.equal(split.target, 'renderer')
  assert.equal(getDefaultConflictPolicy(split), 'radius-first')
  const effective = Object.fromEntries(BROWSER_SHORTCUTS.map(shortcut => [
    shortcut.id, getDefaultShortcutAccelerator(shortcut.id, 'darwin'),
  ]))
  assert.deepEqual(buildConflictList(split.id, 'Command+Shift+D', effective, 'darwin'), [])
})
