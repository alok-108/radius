import { BrowserWindow, ipcMain, type WebContents } from 'electron'
import { AGENT_TABS_CONNECT, AGENT_TABS_DISCONNECT, AGENT_TABS_PROJECTION } from '@shared/tabs/agent-tabs'
import { agentTabsProjection, observeAgentTabsProjection } from './native-agent-tabs-registry'

const defaultDeps = {
  agentTabsProjection,
  observeAgentTabsProjection,
  windowFromWebContents: (contents: WebContents) => BrowserWindow.fromWebContents(contents),
}

/** What the handlers call outside this file. The app uses the defaults; a test passes its own. */
export type AgentTabsProjectionIpcDeps = typeof defaultDeps

/** Projection leases are document-scoped; ownership is native-window-scoped. */
export function registerAgentTabsProjectionIpc(trusted: (window: BrowserWindow, url: string) => boolean,
  deps: AgentTabsProjectionIpcDeps = defaultDeps): void {
  const { agentTabsProjection, observeAgentTabsProjection, windowFromWebContents } = deps
  const clients = new Map<number, { token: string; dispose(): void }>()
  ipcMain.handle(AGENT_TABS_CONNECT, (event, token: unknown) => {
    const sender = event.sender
    const window = windowFromWebContents(sender)
    if (!window || window.webContents !== sender || event.senderFrame !== sender.mainFrame
      || !trusted(window, event.senderFrame.url)) throw new Error('Untrusted Agent Tabs document')
    if (typeof token !== 'string' || !token || token.length > 128) throw new Error('Invalid Agent Tabs subscription')
    clients.get(sender.id)?.dispose()
    const initial = agentTabsProjection(window)
    const off = observeAgentTabsProjection(() => {
      if (!sender.isDestroyed() && !window.isDestroyed()) {
        sender.send(AGENT_TABS_PROJECTION, { token, snapshot: agentTabsProjection(window) })
      }
    })
    const dispose = () => {
      off()
      sender.removeListener('destroyed', dispose)
      sender.removeListener('render-process-gone', dispose)
      sender.removeListener('did-start-navigation', navigation)
      if (clients.get(sender.id)?.token === token) clients.delete(sender.id)
    }
    const navigation = (_event: unknown, _url: string, inPlace: boolean, main: boolean) => {
      if (main && !inPlace) dispose()
    }
    clients.set(sender.id, { token, dispose })
    sender.once('destroyed', dispose)
    sender.once('render-process-gone', dispose)
    sender.on('did-start-navigation', navigation)
    return initial
  })
  ipcMain.handle(AGENT_TABS_DISCONNECT, (event, token: unknown) => {
    const client = clients.get(event.sender.id)
    if (client && client.token === token) client.dispose()
  })
}
