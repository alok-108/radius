import { dialog } from 'electron'
import type { BrowserImportRunInput } from '@shared/profiles/contracts'
import { duringNativeModal } from '@main/lib/observability/native-modal-interval'
import { findMatchingBrowserImport } from './browser-import-orchestrator'

const defaultDeps = { dialog, findMatchingBrowserImport }

/** What the choice reads and shows outside this file. The app uses the defaults; a test passes its own. */
export type BrowserImportRecoveryDeps = typeof defaultDeps

/** Reusing an operation is an explicit user choice, not an automatic merge. */
export async function chooseBrowserImportRecovery(
  input: BrowserImportRunInput,
  deps: BrowserImportRecoveryDeps = defaultDeps,
): Promise<{ operationId?: string } | null> {
  const { dialog, findMatchingBrowserImport } = deps
  const previous = findMatchingBrowserImport(input)
  if (!previous) return {}
  if (!previous.matchesPlan) {
    const changed = await duringNativeModal(() => dialog.showMessageBox({
      type: 'warning',
      message: 'Some of these source accounts were imported before',
      detail: 'The source identity, selected data, tab snapshot, or importer contract has changed. Radius cannot safely resume or merge this selection. Creating separate copies may produce duplicates; existing destinations will not be replaced or removed.',
      buttons: ['Create separate copies', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true,
    }))
    return changed.response === 0 ? {} : null
  }
  const completed = previous.state === 'complete'
  const result = await duringNativeModal(() => dialog.showMessageBox({
    type: previous.recoveryRequired ? 'warning' : 'question',
    message: completed ? 'This browser selection was already imported' : 'A previous import matches this selection',
    detail: [completed
      ? 'Use the existing destinations without copying data again. Your changes to those destinations will be kept.'
      : 'Continue accounts that have not started, and reuse verified destinations without copying their data again.',
    ...(previous.recoveryRequired ? ['Accounts with potentially unfinished writes will be skipped and reported for recovery. They will not be overwritten or automatically retried.'] : []),
    'Creating separate copies is additive and may produce duplicates. It does not replace or remove existing data.',
    `Import reference: ${previous.operationId}`,
    ].join('\n\n'),
    buttons: [completed ? 'Use existing import' : 'Continue safe accounts', 'Create separate copies', 'Cancel'],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  }))
  if (result.response === 0) return { operationId: previous.operationId }
  if (result.response === 1) return {}
  return null
}
