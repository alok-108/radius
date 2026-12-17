import { BrowserWindow } from 'electron'
import { activeProfileSpaceWindow, isProfileSpacePresentationHost } from '../features/profiles/window-manager/profile-space-presentation'

// Tracks which BrowserWindow ids belong to the browser-shell (vs. settings,
// dev tools, etc.). Set once during startup by the main entry point and read
// by any module that needs to dispatch into the shell — currently the tab
// switcher and the browser-shortcut dispatcher.
let isBrowserShellWindowImpl: (windowId: number) => boolean = () => false
const browserShellAuxiliaryWindowOwners = new Map<number, number>()

const defaultDeps = {
  getFocusedWindow: (): BrowserWindow | null => BrowserWindow.getFocusedWindow(),
  windowFromId: (id: number): BrowserWindow | null => BrowserWindow.fromId(id),
}

/** What window lookup reaches in Electron outside this file. The app uses the defaults; a test passes its own. */
export type BrowserShellWindowsDeps = typeof defaultDeps

export function setIsBrowserShellWindow(predicate: (windowId: number) => boolean): void {
  isBrowserShellWindowImpl = predicate
}

export function isBrowserShellWindow(windowId: number): boolean {
  return isBrowserShellWindowImpl(windowId)
}

export function registerBrowserShellAuxiliaryWindow(
  auxiliaryWindow: BrowserWindow,
  ownerWindow: BrowserWindow,
): () => void {
  if (auxiliaryWindow.isDestroyed() || ownerWindow.isDestroyed()) return () => {}
  browserShellAuxiliaryWindowOwners.set(auxiliaryWindow.id, ownerWindow.id)

  const unregister = () => {
    browserShellAuxiliaryWindowOwners.delete(auxiliaryWindow.id)
    auxiliaryWindow.off('closed', unregister)
    ownerWindow.off('closed', unregister)
  }

  auxiliaryWindow.once('closed', unregister)
  ownerWindow.once('closed', unregister)
  return unregister
}

function ownerWindowForAuxiliaryWindow(window: BrowserWindow, deps: BrowserShellWindowsDeps): BrowserWindow | null {
  const ownerWindowId = browserShellAuxiliaryWindowOwners.get(window.id)
  if (ownerWindowId === undefined) return null

  const ownerWindow = deps.windowFromId(ownerWindowId)
  if (
    !ownerWindow ||
    ownerWindow.isDestroyed() ||
    (!isBrowserShellWindowImpl(ownerWindow.id) && !isProfileSpacePresentationHost(ownerWindow))
  ) {
    browserShellAuxiliaryWindowOwners.delete(window.id)
    return null
  }
  return ownerWindow
}

export function browserShellWindowForWindow(
  window: BrowserWindow | null,
  deps: BrowserShellWindowsDeps = defaultDeps,
): BrowserWindow | null {
  if (!window || window.isDestroyed()) return null
  if (isBrowserShellWindowImpl(window.id) || isProfileSpacePresentationHost(window)) return activeProfileSpaceWindow(window)
  const owner = ownerWindowForAuxiliaryWindow(window, deps)
  return owner ? activeProfileSpaceWindow(owner) : null
}

export function getFocusedBrowserShellWindow(deps: BrowserShellWindowsDeps = defaultDeps): BrowserWindow | null {
  return browserShellWindowForWindow(deps.getFocusedWindow(), deps)
}

// Pick the most reasonable browser-shell BrowserWindow to dispatch into.
// Prefers the focused window (matches what the user just interacted with);
// if an owned auxiliary popup is focused, dispatches into its owner instead.
// Otherwise returns the first visible browser-shell window. Returns null if no
// browser-shell window is present (e.g. only a settings window is open).
export function findHostBrowserShellWindow(): BrowserWindow | null {
  const focused = getFocusedBrowserShellWindow()
  if (focused) return focused
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed() && window.isVisible()
      && (isBrowserShellWindowImpl(window.id) || isProfileSpacePresentationHost(window))) {
      return activeProfileSpaceWindow(window)
    }
  }
  return null
}
