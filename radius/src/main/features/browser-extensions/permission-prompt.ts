import type { BrowserWindow, MessageBoxOptions } from 'electron'

export type ExtensionPermissionPromptRequest = {
  extensionName?: string
  permissions?: unknown
  origins?: unknown
  warnings?: unknown
}

/** What the prompt needs from the app. `index.ts` passes the real ones; a test passes its own. */
export type ExtensionPermissionPromptDeps = {
  isPackaged: boolean
  env: NodeJS.ProcessEnv
  appName: string
  /** The window that presents a Space; a Space can own a tab while another window shows it. */
  presentingWindow: (window: BrowserWindow) => BrowserWindow
  showMessageBox: (parent: BrowserWindow | undefined, options: MessageBoxOptions) => Promise<{ response: number }>
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.map((entry) => String(entry || '').trim()).filter(Boolean)
    : []
}

/** Asks the user whether an extension may have the optional access it requested. */
export async function confirmExtensionPermissionRequest(
  sourceWindow: BrowserWindow | null,
  request: ExtensionPermissionPromptRequest,
  deps: ExtensionPermissionPromptDeps,
): Promise<boolean> {
  if (!deps.isPackaged) {
    const autoConfirm = deps.env.BROWSER_SHELL_AUTO_CONFIRM_EXTENSION_PERMISSION?.trim()
    if (autoConfirm === '1') return true
    if (autoConfirm === '0') return false
  }

  const extensionName = String(request.extensionName || '').trim() || 'This extension'
  const requestedItems = [
    ...stringList(request.warnings),
    ...stringList(request.permissions).map((permission) => `Use ${permission}`),
    ...stringList(request.origins).map((origin) => `Read and change site data for ${origin}`),
  ].filter(Boolean)
  const detail = requestedItems.length > 0
    ? `${extensionName} wants to:\n${requestedItems.map((item) => `- ${item}`).join('\n')}`
    : `${extensionName} is requesting additional access.`

  const result = await deps.showMessageBox(sourceWindow ? deps.presentingWindow(sourceWindow) : undefined, {
    type: 'question',
    message: `Allow "${extensionName}" in ${deps.appName}?`,
    detail,
    buttons: ['Allow', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  })
  return result.response === 0
}
