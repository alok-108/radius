import type { BrowserWindow, WebContents } from 'electron'

import type {
  ExternalProtocolDialogRequest,
  ExternalProtocolDialogResponse,
} from '@shared/navigation/contracts'

export type ContextMenuLinkRoute =
  | { action: 'open-in-tab'; url: string; scheme: 'http' | 'https' }
  | { action: 'external-protocol'; url: string; scheme: string }
  | { action: 'reject'; reason: 'empty' | 'invalid-url' | 'blocked-scheme'; scheme?: string }

export interface TextContextMenuHandlers {
  openUrlInNewTab?: (
    url: string,
    context: { webContents: WebContents; ownerWindow: BrowserWindow | null },
  ) => Promise<void> | void
  confirmExternalProtocol?: (
    parent: BrowserWindow,
    request: ExternalProtocolDialogRequest,
  ) => Promise<ExternalProtocolDialogResponse>
  openExternal?: (url: string) => Promise<void>
  getOwnerWindow?: (wc: WebContents) => BrowserWindow | null
}

const BLOCKED_LINK_SCHEMES = new Set([
  'file',
  'javascript',
  'data',
  'vbscript',
  'blob',
  'about',
  'chrome',
  'devtools',
  'view-source',
])

/**
 * Classify a context-menu link URL into managed tab navigation (`http:` /
 * `https:`), external-protocol confirmation, or rejection for unsafe schemes.
 */
export function classifyContextMenuLinkUrl(rawUrl: string): ContextMenuLinkRoute {
  const trimmed = rawUrl.trim()
  if (trimmed.length === 0) {
    return { action: 'reject', reason: 'empty' }
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { action: 'reject', reason: 'invalid-url' }
  }

  const scheme = parsed.protocol.replace(/:$/u, '').toLowerCase()
  if (!scheme) {
    return { action: 'reject', reason: 'invalid-url' }
  }

  if (scheme === 'http' || scheme === 'https') {
    return { action: 'open-in-tab', url: parsed.toString(), scheme }
  }

  if (BLOCKED_LINK_SCHEMES.has(scheme)) {
    return { action: 'reject', reason: 'blocked-scheme', scheme }
  }

  return { action: 'external-protocol', url: parsed.toString(), scheme }
}

function resolvePageOrigin(wc: WebContents): string {
  try {
    const pageUrl = typeof wc.getURL === 'function' ? wc.getURL() : ''
    if (!pageUrl) return ''
    const parsed = new URL(pageUrl)
    return parsed.origin === 'null' ? '' : parsed.origin
  } catch {
    return ''
  }
}

/**
 * Route a context-menu "Open Link in New Tab" activation through managed tab
 * navigation for HTTP(S) URLs, `showExternalProtocolDialog` for allowed
 * external schemes, and rejection for unsafe schemes (`file:`, `javascript:`,
 * `data:`, etc.).
 */
export async function routeContextMenuLink(
  rawUrl: string,
  wc: WebContents,
  handlers: TextContextMenuHandlers = {},
): Promise<ContextMenuLinkRoute> {
  const route = classifyContextMenuLinkUrl(rawUrl)
  if (route.action === 'reject') return route

  const ownerWindow = handlers.getOwnerWindow?.(wc) ?? null

  if (route.action === 'open-in-tab') {
    await handlers.openUrlInNewTab?.(route.url, { webContents: wc, ownerWindow })
    return route
  }

  if (!ownerWindow || ownerWindow.isDestroyed() || !handlers.confirmExternalProtocol || !handlers.openExternal) {
    return route
  }

  const origin = resolvePageOrigin(wc)
  const response = await handlers.confirmExternalProtocol(ownerWindow, {
    origin,
    url: route.url,
    scheme: route.scheme,
    initiatingOrigin: origin,
  })

  if (response.action === 'open') {
    await handlers.openExternal(route.url)
  }

  return route
}
