import {
  BrowserWindow,
  Menu,
  app,
  shell,
  type ContextMenuParams,
  type MenuItemConstructorOptions,
  type WebContents,
} from 'electron'

import { showExternalProtocolDialog } from '@main/features/navigation/external-protocol-dialog'

import { electronClipboard } from './electron-clipboard.ts'
import {
  classifyContextMenuLinkUrl,
  routeContextMenuLink,
  type ContextMenuLinkRoute,
  type TextContextMenuHandlers,
} from './text-context-menu-routing.ts'

export {
  classifyContextMenuLinkUrl,
  routeContextMenuLink,
  type ContextMenuLinkRoute,
  type TextContextMenuHandlers,
}

/**
 * Show a native text context menu (Cut/Copy/Paste/Select All, plus link and
 * spellcheck affordances) whenever the OS raises a `context-menu` event from
 * any WebContents in the app.
 *
 * Electron does NOT install a default text context menu — you have to do it
 * yourself. Without this handler, right-clicking selected text in any of our
 * renderer surfaces (the chat side panel, settings windows, etc.) is silently
 * a no-op for end users.
 *
 * The menu is built from `params.editFlags` so it tracks Chromium's view of
 * what the focused element supports — `Copy` only shows when there is a
 * selection, `Paste` only when an editable element is focused with clipboard
 * content available, etc.
 */
export function installTextContextMenu(handlers: TextContextMenuHandlers = {}): void {
  const resolvedHandlers: TextContextMenuHandlers = {
    confirmExternalProtocol: showExternalProtocolDialog,
    openExternal: (url) => shell.openExternal(url),
    getOwnerWindow: (wc) => BrowserWindow.fromWebContents(wc),
    ...handlers,
  }

  app.on('web-contents-created', (_event, wc) => {
    wc.on('context-menu', (_evt, params) => {
      const template = buildTemplate(wc, params, resolvedHandlers)
      if (template.length === 0) return
      const menu = Menu.buildFromTemplate(template)
      const ownerWindow = BrowserWindow.fromWebContents(wc)
      menu.popup({
        ...(ownerWindow ? { window: ownerWindow } : {}),
        frame: params.frame,
      })
    })
  })
}

function buildTemplate(
  wc: WebContents,
  params: ContextMenuParams,
  handlers: TextContextMenuHandlers,
): MenuItemConstructorOptions[] {
  const items: MenuItemConstructorOptions[] = []

  appendLinkItems(items, wc, params, handlers)

  // Preserve app-wide editor and selected-text menus first. Fullscreen chat image
  // previews clear accidental selection before the context menu opens, so the
  // image fallback below still provides Copy Image without stealing Copy text.
  if (params.isEditable === true) {
    appendEditableItems(items, wc, params)
  } else if ((params.selectionText ?? '').length > 0) {
    appendSelectionItems(items, params)
  } else if (params.mediaType === 'image') {
    appendImageItems(items, wc, params)
  }

  return trimTrailingSeparators(items)
}

function appendLinkItems(
  items: MenuItemConstructorOptions[],
  wc: WebContents,
  params: ContextMenuParams,
  handlers: TextContextMenuHandlers,
): void {
  const linkURL = params.linkURL ?? ''
  if (linkURL.length === 0) return

  const route = classifyContextMenuLinkUrl(linkURL)
  if (route.action !== 'reject') {
    items.push({
      label: 'Open Link in New Tab',
      click: () => {
        void routeContextMenuLink(linkURL, wc, handlers).catch((error) => {
          console.warn('[browser-shell:context-menu] failed to route link', error)
        })
      },
    })
  }

  items.push(
    {
      label: 'Copy Link',
      click: () => {
        void electronClipboard.writeText(linkURL).catch(() => undefined)
      },
    },
    { type: 'separator' },
  )
}

function appendImageItems(
  items: MenuItemConstructorOptions[],
  wc: WebContents,
  params: ContextMenuParams,
): void {
  const copyImageAt = (
    wc as WebContents & { copyImageAt?: (x: number, y: number) => void }
  ).copyImageAt
  const srcURL = params.srcURL ?? ''
  const canCopyImage = typeof copyImageAt === 'function'

  items.push({
    label: 'Copy Image',
    enabled: canCopyImage,
    click: () => {
      if (!canCopyImage) return
      copyImageAt.call(wc, params.x, params.y)
    },
  })

  if (srcURL.length > 0 && !srcURL.toLowerCase().startsWith('data:')) {
    items.push({
      label: 'Copy Image Address',
      click: () => {
        void electronClipboard.writeText(srcURL).catch(() => undefined)
      },
    })
  }

  items.push({ type: 'separator' })
}

function appendEditableItems(
  items: MenuItemConstructorOptions[],
  wc: WebContents,
  params: ContextMenuParams,
): void {
  const { editFlags } = params

  appendSpellingSuggestions(items, wc, params)

  items.push(
    { label: 'Undo', enabled: editFlags.canUndo, role: 'undo' },
    { label: 'Redo', enabled: editFlags.canRedo, role: 'redo' },
    { type: 'separator' },
    { label: 'Cut', enabled: editFlags.canCut, role: 'cut' },
    { label: 'Copy', enabled: editFlags.canCopy, role: 'copy' },
    { label: 'Paste', enabled: editFlags.canPaste, role: 'paste' },
    { label: 'Select All', enabled: editFlags.canSelectAll, role: 'selectAll' },
  )
}

function appendSpellingSuggestions(
  items: MenuItemConstructorOptions[],
  wc: WebContents,
  params: ContextMenuParams,
): void {
  if (!params.misspelledWord || !params.dictionarySuggestions?.length) return

  for (const suggestion of params.dictionarySuggestions.slice(0, MAX_SPELLING_SUGGESTIONS)) {
    items.push({
      label: suggestion,
      click: () => wc.replaceMisspelling(suggestion),
    })
  }
  items.push({ type: 'separator' })
}

function appendSelectionItems(
  items: MenuItemConstructorOptions[],
  params: ContextMenuParams,
): void {
  const { editFlags } = params
  items.push(
    { label: 'Copy', enabled: editFlags.canCopy, role: 'copy' },
    { label: 'Select All', enabled: editFlags.canSelectAll, role: 'selectAll' },
  )
}

function trimTrailingSeparators(
  items: MenuItemConstructorOptions[],
): MenuItemConstructorOptions[] {
  while (items.length > 0 && items[items.length - 1].type === 'separator') {
    items.pop()
  }
  return items
}

const MAX_SPELLING_SUGGESTIONS = 5
