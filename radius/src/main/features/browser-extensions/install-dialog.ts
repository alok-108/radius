import { existsSync } from 'node:fs'
import { join } from 'node:path'

import {
  app,
  dialog,
  nativeImage,
  nativeTheme,
  type BrowserWindow,
  type MessageBoxOptions,
} from 'electron'

import type {
  BrowserShellExtensionInstallConfirmRequest,
  BrowserShellExtensionInstallConfirmResponse,
} from '@shared/browser-extensions/install-contracts'
import {
  getNativeWorktreeDeleteDialogBridge,
  type ExtensionInstallDialogPayload,
} from '@main/features/worktrees/native-worktree-delete-dialog-bridge'

const FALLBACK_EXTENSION_NAME = 'this extension'
const MAX_ICON_BYTES = 512 * 1024

const defaultDeps = {
  getNativeWorktreeDeleteDialogBridge,
  showMessageBox: (parent: BrowserWindow | undefined, options: MessageBoxOptions) => parent
    ? dialog.showMessageBox(parent, options)
    : dialog.showMessageBox(options),
}

/** What the install dialog calls outside this file. The app uses the defaults; a test passes its own. */
export type ExtensionInstallDialogDeps = typeof defaultDeps

// Reuse the AppKit sibling overlay that powers worktree create/delete dialogs;
// renderer or transparent-window prompts can lose to active <contentview> tabs.

function normalizeText(value: unknown): string {
  return String(value || '').trim().replace(/\s+/g, ' ')
}

function normalizeExtensionName(
  request: BrowserShellExtensionInstallConfirmRequest,
): string {
  return normalizeText(request?.name) || FALLBACK_EXTENSION_NAME
}

function normalizeWarnings(
  request: BrowserShellExtensionInstallConfirmRequest,
): string[] {
  if (!Array.isArray(request?.warnings)) return []
  return request.warnings
    .map((warning) => normalizeText(warning))
    .filter(Boolean)
}

function extensionInstallDetail(warnings: readonly string[]): string {
  if (warnings.length === 0) {
    return 'This extension did not request special permissions.'
  }

  return [
    'It can:',
    ...warnings.map((warning) => `- ${warning}`),
  ].join('\n')
}

function safeIconUrl(value: string | undefined): string | null {
  const trimmed = String(value || '').trim()
  if (!trimmed) return null
  if (/^(chrome-extension|data:image|https?):/i.test(trimmed)) return trimmed
  return null
}

function isDataImageUrl(value: string): boolean {
  return value.toLowerCase().startsWith('data:image/')
}

function normalizeDataImageUrl(value: string): string {
  const commaIndex = value.indexOf(',')
  if (commaIndex < 0) return value

  return `data:${value.slice(5, commaIndex).toLowerCase()}${value.slice(commaIndex)}`
}

function dataImagePayloadByteLength(dataUrl: string): number | undefined {
  const commaIndex = dataUrl.indexOf(',')
  if (commaIndex < 0) return undefined

  const metadata = dataUrl.slice(0, commaIndex).toLowerCase()
  const payload = dataUrl.slice(commaIndex + 1)
  if (!metadata.startsWith('data:image/')) return undefined
  if (metadata.includes(';base64')) {
    const base64 = payload.replace(/\s/g, '')
    const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
    return Math.max(0, Math.floor((base64.length * 3) / 4) - padding)
  }
  return Buffer.byteLength(payload)
}

function isDataImageWithinLimit(dataUrl: string): boolean {
  const byteLength = dataImagePayloadByteLength(dataUrl)
  return Boolean(byteLength && byteLength <= MAX_ICON_BYTES)
}

function radiusIconDataUri(): string {
  const resourcesPath = typeof process.resourcesPath === 'string' ? process.resourcesPath : ''
  const appPath = app.getAppPath()
  const candidates = [
    join(resourcesPath, 'icons/radius-prod.png'),
    join(resourcesPath, 'radius-prod.png'),
    join(appPath, 'resources/build/icons/radius-prod.png'),
    join(appPath, 'src/renderer/assets/brand/app-icon.png'),
    join(appPath, '../packages/brand/src/assets/icons/app-icon.png'),
  ]

  for (const candidate of candidates) {
    if (!candidate || !existsSync(candidate)) continue
    const image = nativeImage.createFromPath(candidate)
    if (!image.isEmpty()) {
      return image.resize({ width: 128, height: 128, quality: 'best' }).toDataURL()
    }
  }

  return ''
}

function normalizeImageDataUrl(dataUrl: string): string | undefined {
  const image = nativeImage.createFromDataURL(dataUrl)
  return image.isEmpty() ? undefined : image.toDataURL()
}

async function resolveFetchedIconDataUrl(
  parent: BrowserWindow,
  url: string,
): Promise<string | undefined> {
  try {
    const response = await parent.webContents.session.fetch(url)
    if (!response.ok) return undefined
    const bytes = Buffer.from(await response.arrayBuffer())
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_ICON_BYTES) {
      return undefined
    }

    const image = nativeImage.createFromBuffer(bytes)
    if (!image.isEmpty()) return image.toDataURL()

    const mimeType = response.headers.get('content-type')?.split(';')[0]?.trim()
    if (!mimeType?.startsWith('image/')) return undefined
    return `data:${mimeType};base64,${bytes.toString('base64')}`
  } catch {
    return undefined
  }
}

async function resolveExtensionIconDataUrl(
  parent: BrowserWindow,
  request: BrowserShellExtensionInstallConfirmRequest,
): Promise<string | undefined> {
  const iconUrl = safeIconUrl(request.iconUrl)
  if (!iconUrl) return undefined
  if (isDataImageUrl(iconUrl)) {
    const dataUrl = normalizeDataImageUrl(iconUrl)
    if (!isDataImageWithinLimit(dataUrl)) return undefined
    return normalizeImageDataUrl(dataUrl) ?? dataUrl
  }
  return resolveFetchedIconDataUrl(parent, iconUrl)
}

export function extensionInstallPayload(
  request: BrowserShellExtensionInstallConfirmRequest,
  appName: string,
  iconDataUrl?: string,
): ExtensionInstallDialogPayload {
  const extensionName = normalizeExtensionName(request)
  const warnings = normalizeWarnings(request)
  const appIconDataUrl = radiusIconDataUri()
  return {
    ...(appIconDataUrl ? { appIconDataUrl } : {}),
    title: `Add "${extensionName}" to ${appName}?`,
    detail: extensionInstallDetail(warnings),
    ...(iconDataUrl ? { extensionIconDataUrl: iconDataUrl } : {}),
    permissions: warnings,
    primaryLabel: `Add to ${appName}`,
    primaryKind: 'primary',
    cancelLabel: 'Cancel',
    appearance: nativeTheme.shouldUseDarkColors ? 'dark' : 'light',
  }
}

async function showElectronFallbackDialog(
  parent: BrowserWindow | undefined,
  request: BrowserShellExtensionInstallConfirmRequest,
  appName: string,
  deps: ExtensionInstallDialogDeps,
): Promise<BrowserShellExtensionInstallConfirmResponse> {
  const payload = extensionInstallPayload(request, appName)
  const options: MessageBoxOptions = {
    type: 'question',
    title: 'Add extension',
    message: payload.title,
    detail: payload.detail,
    buttons: ['Cancel', payload.primaryLabel],
    defaultId: 1,
    cancelId: 0,
    noLink: true,
  }
  const result = await deps.showMessageBox(parent, options)

  return { install: result.response === 1 }
}

export async function showExtensionInstallDialog(
  sourceWindow: BrowserWindow | null,
  request: BrowserShellExtensionInstallConfirmRequest,
  appName: string,
  deps: ExtensionInstallDialogDeps = defaultDeps,
): Promise<BrowserShellExtensionInstallConfirmResponse> {
  const parent = sourceWindow && !sourceWindow.isDestroyed()
    ? sourceWindow
    : undefined
  const bridge = deps.getNativeWorktreeDeleteDialogBridge()

  if (
    !parent ||
    parent.isDestroyed() ||
    !bridge.isExtensionInstallAvailable()
  ) {
    return showElectronFallbackDialog(parent, request, appName, deps)
  }

  const decision = await bridge.showExtensionInstallDialog(
    `extension-install-dialog-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    parent.getNativeWindowHandle(),
    extensionInstallPayload(
      request,
      appName,
      await resolveExtensionIconDataUrl(parent, request),
    ),
  )

  if (decision === 'show-failed') {
    return showElectronFallbackDialog(parent, request, appName, deps)
  }

  return { install: decision === 'accept' }
}
