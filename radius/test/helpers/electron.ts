// The one stand-in for the `electron` module in node:test files.
//
// Importing this file makes every later `import ... from 'electron'` in the
// process resolve here, so a test can import real main or preload code and
// drive it the way Electron would. Because the hook must be in place before
// the product module is loaded, import that module dynamically:
//
//   import { invoke, resetElectron } from '../helpers/electron.ts'
//   const { registerThingHandlers } = await import('../../src/main/features/thing/thing-ipc.ts')
//
// IPC is a loopback: `ipcRenderer.invoke` reaches the `ipcMain.handle`
// handler, and arguments and results cross it by structured clone, the same
// rule the real boundary applies. See TESTING.md, "Seams".

import { EventEmitter } from 'node:events'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'

type Handler = (event: unknown, ...args: unknown[]) => unknown

const handlers = new Map<string, Handler>()
const mainEvents = new EventEmitter()
const rendererEvents = new EventEmitter()
const appEvents = new EventEmitter()
/** Every `webContents.send` made to a stand-in web contents, in order. */
export const sent: Array<{ channel: string; args: unknown[] }> = []

const clone = <T>(value: T): T => structuredClone(value)

/** Calls the `ipcMain.handle` handler for a channel, as a renderer's `invoke` would. */
export async function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  const handler = handlers.get(channel)
  if (!handler) throw new Error(`No handler registered for '${channel}'`)
  return clone(await handler({ sender: page }, ...clone(args)))
}

/** Like `invoke`, with the event a test supplies, for a handler that checks which page or frame is asking. */
export async function invokeFrom(event: { sender: unknown; senderFrame?: unknown }, channel: string, ...args: unknown[]): Promise<unknown> {
  const handler = handlers.get(channel)
  if (!handler) throw new Error(`No handler registered for '${channel}'`)
  return clone(await handler(event, ...clone(args)))
}

/** Like `ipcRenderer.send`, with the event a test supplies, for a listener that checks which page or frame is asking. */
export function sendFrom(event: { sender: unknown; senderFrame?: unknown }, channel: string, ...args: unknown[]): void {
  mainEvents.emit(channel, event, ...clone(args))
}

/** Forgets every handler, listener and sent message. Call between tests. */
export function resetElectron(): void {
  handlers.clear()
  mainEvents.removeAllListeners()
  rendererEvents.removeAllListeners()
  appEvents.removeAllListeners()
  sent.length = 0
  packaged = false
}

let packaged = false

/** Makes `app.isPackaged` report a release build, until the next `resetElectron`. */
export function setAppPackaged(value: boolean): void {
  packaged = value
}

// The parts of Electron tests assert on.

export const ipcMain = {
  handle(channel: string, handler: Handler) {
    // Electron throws on a second handler; a test must see that too.
    if (handlers.has(channel)) throw new Error(`Attempted to register a second handler for '${channel}'`)
    handlers.set(channel, handler)
  },
  handleOnce(channel: string, handler: Handler) {
    ipcMain.handle(channel, (event, ...args) => { handlers.delete(channel); return handler(event, ...args) })
  },
  removeHandler: (channel: string) => { handlers.delete(channel) },
  on: (channel: string, listener: Handler) => { mainEvents.on(channel, listener); return ipcMain },
  once: (channel: string, listener: Handler) => { mainEvents.once(channel, listener); return ipcMain },
  off: (channel: string, listener: Handler) => { mainEvents.off(channel, listener); return ipcMain },
  removeListener: (channel: string, listener: Handler) => { mainEvents.off(channel, listener); return ipcMain },
  removeAllListeners: (channel?: string) => { mainEvents.removeAllListeners(channel); return ipcMain },
}

const page = {
  id: 1,
  isDestroyed: () => false,
  send(channel: string, ...args: unknown[]) {
    sent.push({ channel, args: clone(args) })
    rendererEvents.emit(channel, {}, ...clone(args))
  },
}

export const webContents = {
  getAllWebContents: () => [page],
  fromId: (id: number) => (id === page.id ? page : undefined),
  getFocusedWebContents: () => page,
}

export const ipcRenderer = {
  invoke,
  send: (channel: string, ...args: unknown[]) => { mainEvents.emit(channel, { sender: page }, ...clone(args)) },
  /** Reaches the `ipcMain.on` listener and returns what it stored in `event.returnValue`, as a real sendSync does. */
  sendSync(channel: string, ...args: unknown[]): unknown {
    const event: { sender: unknown; returnValue?: unknown } = { sender: page }
    mainEvents.emit(channel, event, ...clone(args))
    return clone(event.returnValue)
  },
  on: (channel: string, listener: Handler) => { rendererEvents.on(channel, listener); return ipcRenderer },
  once: (channel: string, listener: Handler) => { rendererEvents.once(channel, listener); return ipcRenderer },
  off: (channel: string, listener: Handler) => { rendererEvents.off(channel, listener); return ipcRenderer },
  removeListener: (channel: string, listener: Handler) => { rendererEvents.off(channel, listener); return ipcRenderer },
  removeAllListeners: (channel?: string) => { rendererEvents.removeAllListeners(channel); return ipcRenderer },
}

// Everything else is inert: any property read or call succeeds and does
// nothing, so a module that only mentions an API at load time still imports.
// A test that needs one of these to behave adds it above, typed, for everyone.
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- stands in for any Electron API, whatever its shape
function inert(name: string, known: Record<string, unknown> = {}): any {
  return new Proxy(function () {}, {
    get: (_target, key) => (key in known ? known[key as string] : key === 'then' ? undefined : inert(`${name}.${String(key)}`)),
    apply: () => inert(`${name}()`),
    construct: () => inert(`new ${name}`),
  })
}

export const app = inert('app', {
  getPath: () => tmpdir(),
  getAppPath: () => process.cwd(),
  getName: () => 'Radius',
  getVersion: () => '0.0.0',
  getLocale: () => 'en-US',
  get isPackaged() { return packaged },
  isReady: () => false,
  // Never resolves: nothing that waits for the app to be ready starts in a unit test.
  whenReady: () => new Promise(() => {}),
  commandLine: { hasSwitch: () => false, getSwitchValue: () => '', appendSwitch() {} },
  // App events are real: a test can emit one and count what is listening.
  on: (event: string, listener: (...args: unknown[]) => void) => { appEvents.on(event, listener); return app },
  once: (event: string, listener: (...args: unknown[]) => void) => { appEvents.once(event, listener); return app },
  off: (event: string, listener: (...args: unknown[]) => void) => { appEvents.off(event, listener); return app },
  removeListener: (event: string, listener: (...args: unknown[]) => void) => { appEvents.off(event, listener); return app },
  emit: (event: string, ...args: unknown[]) => appEvents.emit(event, ...args),
  listenerCount: (event: string) => appEvents.listenerCount(event),
})

export const BaseWindow = inert('BaseWindow')
export const BrowserWindow = inert('BrowserWindow')
export const ImageView = inert('ImageView')
export const Menu = inert('Menu')
export const MenuItem = inert('MenuItem')
export const MessageChannelMain = inert('MessageChannelMain')
export const Notification = inert('Notification')
export const ShareMenu = inert('ShareMenu')
export const TouchBar = inert('TouchBar')
export const Tray = inert('Tray')
export const View = inert('View')
export const WebContentsView = inert('WebContentsView')
export const autoUpdater = inert('autoUpdater')
export const clipboard = inert('clipboard')
export const contentTracing = inert('contentTracing')
export const contextBridge = inert('contextBridge')
export const crashReporter = inert('crashReporter')
export const desktopCapturer = inert('desktopCapturer')
export const dialog = inert('dialog')
export const globalShortcut = inert('globalShortcut')
export const nativeImage = inert('nativeImage')
export const nativeTheme = inert('nativeTheme')
export const net = inert('net')
export const netLog = inert('netLog')
export const powerMonitor = inert('powerMonitor')
export const powerSaveBlocker = inert('powerSaveBlocker')
export const protocol = inert('protocol')
export const safeStorage = inert('safeStorage')
export const screen = inert('screen')
export const session = inert('session')
export const shell = inert('shell')
export const systemPreferences = inert('systemPreferences')
export const utilityProcess = inert('utilityProcess')
export const webFrame = inert('webFrame')
export const webUtils = inert('webUtils')

export default {
  BaseWindow, BrowserWindow, ImageView, Menu, MenuItem, MessageChannelMain, Notification, ShareMenu, TouchBar, Tray, View,
  WebContentsView, app, autoUpdater, clipboard, contentTracing, contextBridge, crashReporter, desktopCapturer, dialog,
  globalShortcut, ipcMain, ipcRenderer, nativeImage, nativeTheme, net, netLog, powerMonitor, powerSaveBlocker, protocol,
  safeStorage, screen, session, shell, systemPreferences, utilityProcess, webContents, webFrame, webUtils,
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (/^electron(?:\/(?:main|renderer|common))?$/.test(specifier)) return { url: import.meta.url, shortCircuit: true }
    return nextResolve(specifier, context)
  },
})
