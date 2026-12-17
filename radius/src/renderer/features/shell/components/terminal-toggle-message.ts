import type { WebContentsHandle } from '@renderer/features/tabs/runtime/tab-manager'

type InternalPageMessageWebContents = WebContentsHandle & {
  internalPages?: {
    postMessage?: (channel: string, payload?: unknown) => void
    send?: (channel: string, payload?: unknown) => void
  }
  sendToInternalPage?: (channel: string, payload?: unknown) => void
}

export interface TerminalToggleOptions {
  focusIfOpen?: boolean
}

function buildTerminalTogglePayload(options: TerminalToggleOptions = {}): Record<string, never> | TerminalToggleOptions {
  return options.focusIfOpen === true ? { focusIfOpen: true } : {}
}

export function postTerminalToggleToWebContents(
  webContents: WebContentsHandle | null | undefined,
  options: TerminalToggleOptions = {},
): boolean {
  const wc = webContents as InternalPageMessageWebContents | null | undefined
  const payload = buildTerminalTogglePayload(options)
  if (typeof wc?.sendToInternalPage === 'function') {
    wc.sendToInternalPage('newtab:toggle-terminal', payload)
    return true
  }
  if (typeof wc?.internalPages?.postMessage === 'function') {
    wc.internalPages.postMessage('newtab:toggle-terminal', payload)
    return true
  }
  if (typeof wc?.internalPages?.send === 'function') {
    wc.internalPages.send('newtab:toggle-terminal', payload)
    return true
  }
  return false
}
