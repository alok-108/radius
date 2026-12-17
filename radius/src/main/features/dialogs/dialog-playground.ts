import { randomUUID } from 'node:crypto'
import { BrowserWindow, ipcMain, nativeTheme, type IpcMainInvokeEvent } from 'electron'
import { showAuthDialog } from '@main/features/auth/auth-dialogs'
import { extensionInstallPayload } from '@main/features/browser-extensions/install-dialog'
import { presentDownloadWarning } from '@main/features/downloads/downloads'
import { showExternalProtocolDialog } from '@main/features/navigation/external-protocol-dialog'
import { showProtocolHandlerPickerDialog } from '@main/features/navigation/protocol-handler-picker-dialog'
import { showRepostFormDialog } from '@main/features/navigation/repost-form-dialog'
import { getNativePasswordSavePromptBridge } from '@main/features/passwords/native-password-save-prompt-bridge'
import { showChooserFallbackDialog } from '@main/features/permissions/choosers'
import { showFileDialog } from '@main/features/permissions/file-dialogs'
import { getNativeChooserDialogBridge } from '@main/features/permissions/native-chooser-dialog-bridge'
import { getNativePermissionPopoverBridge } from '@main/features/permissions/native-permission-popover-bridge'
import { confirmInstallPwa, confirmOpenPwaAppWindow } from '@main/features/pwa/pwa-dialogs'
import { showSecurityInterstitialDialog } from '@main/features/security/security-interstitials'
import { getNativeWorktreeDeleteDialogBridge, type WorktreeDeleteDialogPayload } from '@main/features/worktrees/native-worktree-delete-dialog-bridge'
import type { BrowserShellChooserKind, BrowserShellChooserDialogRequest } from '@shared/choosers/contracts'
import {
  DIALOG_PLAYGROUND_SHOW_CHANNEL,
  DIALOG_PLAYGROUND_CANCEL_CHANNEL,
  parseDialogPlaygroundRequest,
  sanitizeDialogPlaygroundResult,
  type DialogPlaygroundHostRequest,
  type DialogPlaygroundRequest,
  type DialogPlaygroundResult,
} from '@shared/dialogs/playground'
import type { DownloadsWarningKind } from '@shared/downloads/contracts'
import type { PermissionPopoverKind } from '@shared/permissions/contracts'
import { parseRadiusCoreSurfaceUrl } from '@shared/radius-core-surfaces/urls'
import type { BrowserShellSecurityInterstitialKind } from '@shared/security/contracts'
import { withPreviewCancellation } from './playground-lifecycle'

const ORIGIN = 'https://dialog-playground.example.invalid'
const activePreviews = new Map<number, { ownerId: number; controller: AbortController }>()

const defaultDeps = {
  BrowserWindow,
  confirmInstallPwa,
  confirmOpenPwaAppWindow,
  getNativeChooserDialogBridge,
  getNativePasswordSavePromptBridge,
  getNativePermissionPopoverBridge,
  getNativeWorktreeDeleteDialogBridge,
  presentDownloadWarning,
  showAuthDialog,
  showChooserFallbackDialog,
  showExternalProtocolDialog,
  showFileDialog,
  showProtocolHandlerPickerDialog,
  showRepostFormDialog,
  showSecurityInterstitialDialog,
}

/** What the handlers call outside this file. The app uses the defaults; a test passes its own. */
export type DialogPlaygroundDeps = typeof defaultDeps

function previewOwner({ BrowserWindow }: DialogPlaygroundDeps, event: IpcMainInvokeEvent, ownerId: unknown) {
  const parent = BrowserWindow.fromWebContents(event.sender)
  // Only the main shell frame may forward a host-authorized playground request.
  if (!parent || parent.isDestroyed() || parent.webContents !== event.sender || event.senderFrame !== event.sender.mainFrame) {
    throw new Error('Dialog previews require the browser host')
  }
  if (typeof ownerId !== 'number' || !Number.isSafeInteger(ownerId) || ownerId <= 0) throw new Error('Missing preview owner')
  // Renderer handle ids are NOT main-process WebContents ids. Resolve through
  // the native tab registry, which also checks that this window owns the tab.
  const tab = parent.getBrowserTab?.(ownerId)
  const owner = tab?.webContents
  // The fork's remote WebContents wrapper may not have hydrated getURL() yet.
  // The native tab snapshot owns both membership and the current page URL.
  if (!tab || tab.id !== ownerId || !owner || owner.isDestroyed() ||
      parseRadiusCoreSurfaceUrl(tab.url)?.surfaceName !== 'dialog-playground') {
    throw new Error(`Dialog preview owner is not this window’s playground tab (window ${parent.id}, native tab ${ownerId})`)
  }
  return { parent, owner }
}

function longCopy(text: string, stress: boolean): string {
  return stress ? `${text} — ${'Long wrapping text and a verylongunbrokenvalue.example.invalid/path/for/layout-testing. '.repeat(8)}` : text
}

// These fixtures enter presentation functions only. Never dispatch the production
// IPC actions: those can install apps, save credentials, grant permissions or
// mutate download/worktree state after the dialog returns.
async function presentPreview(
  deps: DialogPlaygroundDeps,
  parent: BrowserWindow,
  request: DialogPlaygroundRequest,
  signal: AbortSignal,
): Promise<unknown> {
  const {
    confirmInstallPwa,
    confirmOpenPwaAppWindow,
    getNativeChooserDialogBridge,
    getNativePasswordSavePromptBridge,
    getNativePermissionPopoverBridge,
    getNativeWorktreeDeleteDialogBridge,
    presentDownloadWarning,
    showAuthDialog,
    showChooserFallbackDialog,
    showExternalProtocolDialog,
    showFileDialog,
    showProtocolHandlerPickerDialog,
    showRepostFormDialog,
    showSecurityInterstitialDialog,
  } = deps
  const { scenarioId: id, variant } = request
  const stress = variant === 'stress'
  const empty = variant === 'empty'
  const promptId = `dialog-playground:${randomUUID()}`
  const appearance = nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
  const handle = parent.getNativeWindowHandle()
  const native = getNativeWorktreeDeleteDialogBridge()
  const copy = (text: string) => longCopy(text, stress)

  if (id.startsWith('worktree-') || id.startsWith('bookmark-') || id === 'extension-install') {
    if (!native.isAvailable()) throw new Error('Native dialog addon unavailable; rebuild and relaunch Radius')
    const base: WorktreeDeleteDialogPayload = {
      title: 'Create worktree', detail: copy('Dialog playground preview. No project files will be changed.'),
      primaryLabel: 'Create', primaryKind: 'primary', cancelLabel: 'Cancel', appearance,
    }
    if (id === 'extension-install') {
      if (!native.isExtensionInstallAvailable()) throw new Error('Native extension dialog unavailable')
      return withPreviewCancellation(signal, () => native.hideExtensionInstallDialog(promptId), () => native.showExtensionInstallDialog(promptId, handle, {
        ...extensionInstallPayload({
          extensionId: 'playground-fixture', name: copy('Playground extension'),
          warnings: empty ? [] : Array.from({ length: stress ? 24 : 3 }, (_, index) => `${index + 1}. Read and change data on example.invalid (preview permission).`),
        }, 'Radius'),
        appearance,
      }))
    }
    if (id === 'worktree-create' || id.startsWith('bookmark-')) {
      const bookmark = id.startsWith('bookmark-')
      const address = id === 'bookmark-address'
      return withPreviewCancellation(signal, () => native.hideWorktreeCreateDialog(promptId), () => native.showWorktreeCreateDialogWithShowFailure(promptId, handle, {
        ...base,
        ...(bookmark ? { title: address ? 'Edit Bookmark Address' : 'New Folder', detail: '', dialogStyle: 'bookmark-address', primaryLabel: 'Okay' } : {}),
        defaultValue: address ? `${ORIGIN}/${stress ? 'long-path/'.repeat(24) : ''}` : (id === 'worktree-create' || stress ? copy('playground-name') : ''),
        validationMessage: address ? 'Address is required.' : 'Name is required.',
        placeholder: address ? 'Enter a URL...' : 'Enter a name...',
      }))
    }
    const payloads: Record<string, WorktreeDeleteDialogPayload> = {
      'worktree-delete': { ...base, title: 'Delete playground worktree?', primaryLabel: 'Delete', primaryKind: 'danger' },
      'worktree-error': { ...base, title: 'Couldn’t create worktree', primaryLabel: 'OK', cancelLabel: undefined, technicalDetails: copy('Preview error: simulated remote fetch failed. No command was run.') },
      'worktree-recovery': { ...base, title: 'Couldn’t reach the remote', primaryLabel: 'Try Again', secondaryLabel: 'Use Local State', secondaryHelp: 'Continue without refreshing the remote.', technicalDetails: copy('Simulated network failure for the playground.') },
    }
    return withPreviewCancellation(signal, () => native.hideWorktreeDeleteDialog(promptId), () => native.showWorktreeDeleteDialogWithShowFailure(promptId, handle, payloads[id]))
  }

  if (id.startsWith('auth-')) return showAuthDialog(parent, {
    kind: id === 'auth-proxy' ? 'proxy' : 'http', origin: ORIGIN, url: `${ORIGIN}/sign-in`,
    scheme: 'basic', realm: copy('Playground — enter dummy credentials only'),
    host: 'dialog-playground.example.invalid', port: 443, isProxy: id === 'auth-proxy', firstAttempt: id !== 'auth-retry',
  }, signal)
  if (id === 'external-protocol') return showExternalProtocolDialog(parent, {
    origin: ORIGIN, initiatingOrigin: ORIGIN, scheme: 'playground', url: `playground://preview/${stress ? 'long-path/'.repeat(30) : ''}`,
  }, signal)
  if (id === 'protocol-picker') return showProtocolHandlerPickerDialog(parent, {
    origin: ORIGIN, url: 'web+playground:preview',
    handlers: Array.from({ length: empty ? 0 : stress ? 15 : 3 }, (_, index) => ({ protocol: 'web+playground', url: `${ORIGIN}/handler-${index}?url=%s`, isDefault: index === 0 })),
  }, signal)
  if (id === 'form-repost') return showRepostFormDialog(parent, { origin: ORIGIN, url: `${ORIGIN}/${stress ? 'long-path/'.repeat(30) : 'submit'}`, method: 'POST' }, signal)
  if (id.startsWith('security-')) return showSecurityInterstitialDialog(parent, {
    kind: id === 'security-ssl-strict' ? 'ssl-error' : id.slice('security-'.length) as BrowserShellSecurityInterstitialKind,
    origin: ORIGIN, url: stress ? `https://${'long-subdomain.'.repeat(10)}example.invalid` : ORIGIN, isMainFrameRequest: true, strictEnforcement: id === 'security-ssl-strict',
    certError: copy('net::ERR_CERT_AUTHORITY_INVALID (preview)'),
    loginUrl: `${ORIGIN}/network-login/${stress ? 'long-path/'.repeat(24) : ''}`,
    fallbackUrl: `http://dialog-playground.example.invalid/${stress ? 'long-path/'.repeat(24) : ''}`,
    upgradedUrl: `${ORIGIN}/${stress ? 'long-path/'.repeat(24) : ''}`,
    mode: 'https-only', netErrorCode: -102, sourceOrigin: ORIGIN,
    formAction: `http://dialog-playground.example.invalid/submit/${stress ? 'long-path/'.repeat(24) : ''}`,
    threat: copy('Synthetic phishing warning'), suggestedUrl: 'https://intended.example.invalid', lookalikeTarget: copy('intended.example.invalid'),
  }, signal)

  if (id.startsWith('permission-')) {
    const bridge = getNativePermissionPopoverBridge()
    if (!bridge.isAvailable()) throw new Error('Native permission popover unavailable')
    const [width] = parent.getContentSize()
    return withPreviewCancellation(signal, () => bridge.hidePermissionPopover(promptId), () => bridge.showPermissionPopover(promptId, handle, {
      host: stress ? 'a-very-long-hostname-for-permission-layout.dialog-playground.example.invalid' : 'dialog-playground.example.invalid',
      kind: id.slice('permission-'.length) as PermissionPopoverKind,
      anchorRect: { x: Math.max(8, Math.min(width - 40, 380)), y: 48, width: 24, height: 24 },
    }))
  }
  if (id.startsWith('chooser-')) {
    const bridge = getNativeChooserDialogBridge()
    const kind = id.slice('chooser-'.length) as BrowserShellChooserKind
    const count = empty ? 0 : stress ? 24 : 3
    const chooser: BrowserShellChooserDialogRequest = {
      promptId, kind, origin: ORIGIN, host: 'dialog-playground.example.invalid', port: 443,
      certificates: Array.from({ length: count }, (_, index) => ({ certIndex: index, subject: copy(`Preview certificate ${index + 1}`), issuer: 'Playground (not a real CA)', validNotBefore: '2026-01-01', validNotAfter: '2027-01-01', serialNumber: `fake-${index}`, fingerprintSha256: 'preview-only' })),
    }
    if (bridge.isAvailable()) {
      const result = await withPreviewCancellation(signal, () => bridge.hideChooserDialog(promptId), () => Promise.resolve(bridge.showChooserDialog(promptId, handle, chooser)))
      if (result !== 'show-failed') return result
    }
    if (signal.aborted) return { action: 'cancel' }
    return showChooserFallbackDialog(parent, chooser, signal)
  }
  if (id.startsWith('file-')) return showFileDialog(parent, {
    kind: id === 'file-write' ? 'fsa-write-permission' : id === 'file-save' ? 'save' : id === 'file-directory' ? 'directory' : 'open',
    origin: ORIGIN, title: 'Dialog playground — selection only; no files will be read or written',
    multiple: id === 'file-multiple', suggestedName: 'playground-preview.txt', accept: ['.txt', '.md'],
    ...(id === 'file-write' ? { handlePath: copy('preview-only.txt') } : {}),
  }, signal)
  if (id.startsWith('download-')) return presentDownloadWarning(parent, {
    kind: id.slice('download-'.length) as DownloadsWarningKind, origin: ORIGIN, url: `${ORIGIN}/preview.zip`,
    savePath: 'playground-preview.zip', suggestedFilename: copy('playground-preview.zip'), dangerType: 'DANGEROUS_FILE', status: 'warn',
  }, signal)
  if (id === 'pwa-install') return confirmInstallPwa(parent, { url: ORIGIN, name: copy('Playground app'), serviceWorker: { registered: true, fetchHandler: true, status: 'fetch-handler' } }, signal)
  if (id === 'pwa-open') return confirmOpenPwaAppWindow(parent, { appId: 'playground-preview', url: ORIGIN, name: copy('Playground app') }, signal)
  if (id.startsWith('password-')) {
    const bridge = getNativePasswordSavePromptBridge()
    if (!bridge.isAvailable()) throw new Error('Native password prompt unavailable')
    const [width, height] = parent.getContentSize()
    return withPreviewCancellation(signal, () => bridge.hidePasswordSavePrompt(promptId), () => bridge.showPasswordSavePrompt(promptId, handle, {
      promptId, origin: ORIGIN, host: 'dialog-playground.example.invalid', username: copy('tester@example.invalid'),
      isUpdate: id === 'password-update', overlayRect: { x: 0, y: 0, width, height }, appearance,
    }))
  }
  throw new Error('No presenter for this preview')
}

export function registerDialogPlaygroundHandlers(deps: DialogPlaygroundDeps = defaultDeps): void {
  ipcMain.handle(DIALOG_PLAYGROUND_SHOW_CHANNEL, async (event, input: DialogPlaygroundHostRequest): Promise<DialogPlaygroundResult> => {
    const request = parseDialogPlaygroundRequest(input)
    const { parent, owner } = previewOwner(deps, event, input.ownerBrowserTabId)
    const windowId = parent.id
    const host = parent.webContents
    if (activePreviews.has(windowId)) throw new Error('Dismiss the current playground preview in this window first')
    const controller = new AbortController()
    const preview = { ownerId: owner.id, controller }
    activePreviews.set(windowId, preview)
    const cancel = () => controller.abort()
    const onNavigation = (_event: unknown, _url: string, isInPlace: boolean, isMainFrame: boolean) => {
      if (isMainFrame && !isInPlace) cancel()
    }
    const onTabsChanged = () => {
      // A live WebContents can move to another window without being destroyed.
      // Do not leave its test overlay attached to the previous window.
      if (parent.isDestroyed()) return
      const tab = parent.getBrowserTab?.(input.ownerBrowserTabId)
      if (!tab || tab.webContents !== owner ||
          parseRadiusCoreSurfaceUrl(tab.url)?.surfaceName !== 'dialog-playground') cancel()
    }
    owner.once('destroyed', cancel)
    owner.once('render-process-gone', cancel)
    owner.on('did-start-navigation', onNavigation)
    parent.once('closed', cancel)
    parent.on('browser-tabs-changed', onTabsChanged)
    host.once('render-process-gone', cancel)
    host.once('destroyed', cancel)
    host.on('did-start-navigation', onNavigation)
    try {
      const result = await presentPreview(deps, parent, request, controller.signal)
      return controller.signal.aborted ? { action: 'cancel' } : sanitizeDialogPlaygroundResult(result)
    } finally {
      owner.removeListener('destroyed', cancel)
      owner.removeListener('render-process-gone', cancel)
      owner.removeListener('did-start-navigation', onNavigation)
      parent.removeListener('closed', cancel)
      parent.removeListener('browser-tabs-changed', onTabsChanged)
      host.removeListener('render-process-gone', cancel)
      host.removeListener('destroyed', cancel)
      host.removeListener('did-start-navigation', onNavigation)
      if (activePreviews.get(windowId) === preview) activePreviews.delete(windowId)
    }
  })
  ipcMain.handle(DIALOG_PLAYGROUND_CANCEL_CHANNEL, (event, input: { ownerBrowserTabId: number }): boolean => {
    const { parent, owner } = previewOwner(deps, event, input?.ownerBrowserTabId)
    const preview = activePreviews.get(parent.id)
    if (!preview || preview.ownerId !== owner.id) return false
    preview.controller.abort()
    return true
  })
}
