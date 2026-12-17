import { getMainWindowClient } from './window-session'
import { workspaceContextIdentity } from '@shared/tabs/workspace-context'

const defaultDeps = { getMainWindowClient }

/** What detachment calls outside this file. The app uses the defaults; a test passes its own. */
export type WorkspaceDetachmentDeps = typeof defaultDeps

export async function detachMainWindowWorkspace(
  input: { tabId: number; conversationId?: string; profileId?: string },
  deps: WorkspaceDetachmentDeps = defaultDeps,
) {
  const client = deps.getMainWindowClient()
  const tab = client.getSnapshot().model.states.find(tab => tab.id === input.tabId)
  if (!tab) throw Error('The workspace tab is no longer owned')
  const result = await client.execute({ type: 'capability', capability: 'workspace-detachment', command: 'detach',
    argument: { ...input, expectedContext: workspaceContextIdentity(tab.metadata) },
  }) as { tabId?: unknown; accepted?: unknown; acceptedRevision?: unknown; acceptedLayoutRevision?: unknown;
    persistenceRootPath?: unknown; conversationId?: unknown; clearedEditingGroupId?: unknown } | null
  if (!result || result.tabId !== input.tabId || result.accepted !== true
    || !Number.isSafeInteger(result.acceptedRevision) || Number(result.acceptedRevision) < 0
    || !Number.isSafeInteger(result.acceptedLayoutRevision) || Number(result.acceptedLayoutRevision) < 0
    || result.persistenceRootPath !== null && typeof result.persistenceRootPath !== 'string'
    || result.conversationId !== null && typeof result.conversationId !== 'string'
    || input.conversationId !== undefined && result.conversationId !== input.conversationId
    || result.clearedEditingGroupId !== null && typeof result.clearedEditingGroupId !== 'string') {
    throw Error('Invalid main workspace detachment receipt')
  }
  return { persistenceRootPath: result.persistenceRootPath as string | null,
    clearedEditingGroupId: result.clearedEditingGroupId as string | null }
}
