import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import type { ContextMenuParams, MenuItemConstructorOptions } from 'electron'

import '../helpers/electron.ts'
import type { TextContextMenuDeps } from '../../src/main/lib/text-context-menu.ts'

// Runs the real context-menu installer against a fake app, menu and clipboard,
// and raises `context-menu` the way a page does.
const { installTextContextMenu } = await import('../../src/main/lib/text-context-menu.ts')

function harness(page: EventEmitter = new EventEmitter()) {
  const app = new EventEmitter()
  const ownerWindow = { id: 1 }
  const popups: Array<{ template: MenuItemConstructorOptions[]; options: unknown }> = []
  const copied: string[] = []
  installTextContextMenu({
    app,
    BrowserWindow: { fromWebContents: () => ownerWindow },
    Menu: {
      buildFromTemplate: (template: MenuItemConstructorOptions[]) => ({
        popup: (options: unknown) => { popups.push({ template, options }) },
      }),
    },
    electronClipboard: { writeText: async (text: string) => { copied.push(text) } },
    shell: { openExternal: async () => {} },
  } as unknown as TextContextMenuDeps)
  app.emit('web-contents-created', {}, page)
  const show = (params: Partial<ContextMenuParams>) => {
    page.emit('context-menu', {}, { editFlags: {}, ...params })
    return popups.at(-1)
  }
  const choose = (label: string) => {
    const item = popups.at(-1)?.template.find((entry) => entry.label === label)
    assert.ok(item?.click, `Missing menu item: ${label}`)
    ;(item.click as () => void)()
  }
  return { show, choose, copied, ownerWindow, popups }
}

const labels = (template: MenuItemConstructorOptions[] | undefined) =>
  template?.flatMap((item) => (item.label ? [item.label] : []))

test('page context menus retain the originating frame for edit commands', () => {
  const { show, ownerWindow, popups } = harness()
  const frame = { routingId: 7 }

  const popup = show({ isEditable: true, frame } as unknown as Partial<ContextMenuParams>)
  assert.deepEqual(labels(popup?.template), ['Undo', 'Redo', 'Cut', 'Copy', 'Paste', 'Select All'])
  assert.deepEqual(Object.keys(popup?.options as object).sort(), ['frame', 'window'])
  assert.equal((popup?.options as { frame: unknown }).frame, frame)
  assert.equal((popup?.options as { window: unknown }).window, ownerWindow)

  show({})
  assert.equal(popups.length, 1, 'a click with nothing to offer opens no menu')
})

test('page context menus copy a link address to the clipboard', () => {
  const { show, choose, copied } = harness()

  const popup = show({ linkURL: 'https://example.test/docs' })
  assert.deepEqual(labels(popup?.template), ['Open Link in New Tab', 'Copy Link'])
  choose('Copy Link')
  assert.deepEqual(copied, ['https://example.test/docs'])
})

test('page context menus copy the image under the pointer and its address', () => {
  const imageCopies: number[][] = []
  const page = Object.assign(new EventEmitter(), {
    copyImageAt: (x: number, y: number) => { imageCopies.push([x, y]) },
  })
  const { show, choose, copied } = harness(page)

  const popup = show({ mediaType: 'image', srcURL: 'https://example.test/cat.png', x: 12, y: 34 })
  assert.deepEqual(labels(popup?.template), ['Copy Image', 'Copy Image Address'])
  choose('Copy Image')
  assert.deepEqual(imageCopies, [[12, 34]])
  choose('Copy Image Address')
  assert.deepEqual(copied, ['https://example.test/cat.png'])

  const inline = show({ mediaType: 'image', srcURL: 'data:image/png;base64,AAAA', x: 1, y: 2 })
  assert.deepEqual(labels(inline?.template), ['Copy Image'], 'an inline image has no address worth copying')
})
