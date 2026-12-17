import { dialog, clipboard, nativeTheme, type BrowserWindow } from 'electron'
import type {
  BrowserShellWorktreeFailureDialogRequest,
  BrowserShellWorktreeFailureDialogAction,
} from '@shared/worktrees/contracts'
import { getNativeWorktreeDeleteDialogBridge } from './native-worktree-delete-dialog-bridge'

const pendingWindows = new Set<number>()

const defaultDeps = { clipboard, dialog, getNativeWorktreeDeleteDialogBridge, nativeTheme }
/** What the dialogs call outside this file. The app uses the defaults; a test passes its own. */
export type WorktreeFailureDialogDeps = typeof defaultDeps

function nativeFailurePresentation(error: string, nativeTheme: WorktreeFailureDialogDeps['nativeTheme']) {
  return {
    technicalDetails: error,
    technicalDetailsInitiallyExpanded: true,
    technicalDetailsCopyLabel: 'Copy error',
    dialogStyle: 'settings-modal' as const,
    presentationScope: 'window' as const,
    acceptsReturnKey: true,
    trapsFocus: true,
    dismissesOnOutsideClick: false,
    appearance: nativeTheme.shouldUseDarkColors ? 'dark' as const : 'light' as const,
  }
}

// No optimistic group exists yet. Match the post-creation error presentation,
// but acknowledge the error without exposing actions on a nonexistent group.
export async function showWorktreePreparationFailureDialog(
  parent: BrowserWindow | undefined,
  rawError: string,
  deps: WorktreeFailureDialogDeps = defaultDeps,
): Promise<void> {
  const { clipboard, dialog, getNativeWorktreeDeleteDialogBridge, nativeTheme } = deps
  if (parent?.isDestroyed()) return
  const error = rawError.trim() || 'Radius could not create this worktree.'
  const title = 'Couldn’t create worktree'
  const detail = 'Worktree creation failed before a new tab group was opened.'
  const bridge = getNativeWorktreeDeleteDialogBridge()
  if (parent && bridge.isAvailable()) {
    const decision = await bridge.showWorktreeDeleteDialogWithShowFailure(
      `worktree-preparation-failure-${parent.id}-${crypto.randomUUID()}`,
      parent.getNativeWindowHandle(),
      { ...nativeFailurePresentation(error, nativeTheme), title, detail, primaryLabel: 'OK' },
    ).catch((error: unknown) => {
      console.warn('[worktrees] native preparation failure dialog could not be shown:', error)
      return 'show-failed' as const
    })
    if (decision !== 'show-failed') return
  }
  while (!parent?.isDestroyed()) {
    const options = {
      type: 'error' as const, message: title, detail: `${detail}\n\n${error}`,
      buttons: ['OK', 'Copy error'], defaultId: 0, cancelId: 0, noLink: true,
    }
    const { response } = await (parent
      ? dialog.showMessageBox(parent, options)
      : dialog.showMessageBox(options))
    if (response !== 1) return
    clipboard.writeText(error)
  }
}

export async function showWorktreeFailureDialog(
  parent: BrowserWindow,
  request: BrowserShellWorktreeFailureDialogRequest,
  deps: WorktreeFailureDialogDeps = defaultDeps,
): Promise<BrowserShellWorktreeFailureDialogAction> {
  const { clipboard, dialog, getNativeWorktreeDeleteDialogBridge, nativeTheme } = deps
  // A second page must never consume another page's dialog result.
  if (parent.isDestroyed() || pendingWindows.has(parent.id)) return 'dismiss'
  pendingWindows.add(parent.id)
  const label = request.label.trim().slice(0, 240) || 'Worktree'
  const error = request.error.trim() || 'Worktree creation failed without additional details.'
  const detail = `“${label}” isn’t ready for chat. Close this tab group, or try again in this tab. Retrying preserves your draft and leaves any partial checkout on disk.`
  try {
    const bridge = getNativeWorktreeDeleteDialogBridge()
    if (bridge.isAvailable()) {
      const decision = await bridge.showWorktreeDeleteDialogWithShowFailure(
        `worktree-failure-${parent.id}-${crypto.randomUUID()}`,
        parent.getNativeWindowHandle(),
        {
          ...nativeFailurePresentation(error, nativeTheme),
          title: 'Couldn’t create worktree', detail,
          primaryLabel: 'Close tab group', secondaryLabel: 'Try again',
        },
      ).catch((error: unknown) => {
        console.warn('[worktrees] native failure dialog could not be shown:', error)
        return 'show-failed' as const
      })
      if (decision !== 'show-failed') {
        return decision === 'accept' ? 'close-group' : decision === 'secondary' ? 'retry' : 'dismiss'
      }
    }
    // Keep the fallback native as well; never resurrect the DOM modal.
    while (!parent.isDestroyed()) {
      const { response } = await dialog.showMessageBox(parent, {
        type: 'error', message: 'Couldn’t create worktree', detail: `${detail}\n\n${error}`,
        // The OS fallback has no inline copy control or implicit dismiss action;
        // keep an explicit cancel target so Escape never closes the group.
        buttons: ['Close tab group', 'Try again', 'Copy error', 'Dismiss'],
        defaultId: 0, cancelId: 3, noLink: true,
      })
      if (response === 2) { clipboard.writeText(error); continue }
      return response === 0 ? 'close-group' : response === 1 ? 'retry' : 'dismiss'
    }
    return 'dismiss'
  } finally {
    pendingWindows.delete(parent.id)
  }
}
