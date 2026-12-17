import { ipcMain } from 'electron'
import { BROWSER_HARNESS_PREVIEW_RESUME_CHANNEL, type BrowserHarnessPreviewResumeRequest } from '@shared/browser-harness/preview-contracts'
import { getBrowserHarnessTurnByTurnId } from '../rpc/browser-harness-turn-registry'
import { getNativeBrowserShellCursorPresentation, getNativeBrowserShellPreviewResumeSnapshot, subscribeNativeBrowserShellPresentation } from '@main/features/native-shell/native-browser-shell'
import { waitForPreviewResume } from './preview-resume-waiter'
import { ownsAgentBrowserPreviewTargets } from './agent-browser-preview'

const defaultDeps = {
  getBrowserHarnessTurnByTurnId,
  getNativeBrowserShellCursorPresentation,
  getNativeBrowserShellPreviewResumeSnapshot,
  ownsAgentBrowserPreviewTargets,
  subscribeNativeBrowserShellPresentation,
  waitForPreviewResume,
}

/** What the handler calls outside this file. The app uses the defaults; a test passes its own. */
export type PreviewResumeIpcDeps = typeof defaultDeps

export function registerPreviewResumeHandler(deps: PreviewResumeIpcDeps = defaultDeps): void {
  const {
    getBrowserHarnessTurnByTurnId,
    getNativeBrowserShellCursorPresentation,
    getNativeBrowserShellPreviewResumeSnapshot,
    ownsAgentBrowserPreviewTargets,
    subscribeNativeBrowserShellPresentation,
    waitForPreviewResume,
  } = deps

  ipcMain.handle(BROWSER_HARNESS_PREVIEW_RESUME_CHANNEL, (event, request: BrowserHarnessPreviewResumeRequest & { chatWebContentsId: number }) => {
    if (!request || !Number.isSafeInteger(request.epoch) || request.epoch < 0
      || !Number.isSafeInteger(request.chatWebContentsId) || request.chatWebContentsId <= 0
      || !Array.isArray(request.targets) || request.targets.length > 6 || request.targets.length === 0
      || request.targets.some(id => !Number.isSafeInteger(id) || id <= 0)) return null
    const authorized = () => {
      const turn = getBrowserHarnessTurnByTurnId(request.turnId)
      return turn?.requestId === request.requestId && turn.webContents === event.sender
        && ownsAgentBrowserPreviewTargets(request)
    }
    if (!authorized()) return null
    return waitForPreviewResume(
      () => authorized() ? getNativeBrowserShellPreviewResumeSnapshot(event.sender, request.chatWebContentsId, request.targets) : null,
      changed => {
        const senders = new Set([event.sender, ...request.targets.map(id => getNativeBrowserShellCursorPresentation(id)?.sender).filter(sender => sender != null)])
        const releases = [...senders].map(sender => subscribeNativeBrowserShellPresentation(sender, changed))
        return () => releases.forEach(release => release())
      }, request.epoch, request.targets,
    )
  })
}
