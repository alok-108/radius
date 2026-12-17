/**
 * Pre-warms the project diff as soon as a project is attached to a tab,
 * before the diff dock is ever opened: starts a project-git change watch
 * (which enables the main-process enumerate cache) and enumerates the
 * default diff target, re-enumerating when the project changes. Prewarm keeps
 * this work deliberately cheap: it warms the changed-file list without
 * enumerate-time patch hunk stats, leaving exact body shape to lazy file loads.
 *
 * Cost controls: re-enumerates are debounced well past the watcher's own
 * coalescing window, and deferred entirely while the window is hidden (one
 * flush on the next visibility). Prewarms are reference-counted per project
 * so several tabs attached to the same project share one watch and one
 * enumerate stream.
 */
import * as React from 'react'

import type { ProjectGitChangedEvent } from '@shared/project-git/contracts'
import { acquireProjectGitChangeWatch } from '../../state/project-git-watch-registry'

/** Coalesce bursts of change events into one background re-enumerate. */
const PREWARM_REENUMERATE_DEBOUNCE_MS = 1_000

/** The diff panel's initial target; keep in sync with useProjectGitDiffData. */
const PREWARM_DIFF_MODE = 'branch'

export interface ProjectGitPrewarmApi {
  watchChanges: (request: { projectPath: string }) => Promise<{ success: boolean; watchId?: string | null }>
  unwatchChanges: (request: { watchId: string }) => void
  onChanged: (callback: (event: ProjectGitChangedEvent) => void) => () => void
  enumerate: (projectPath: string, requestId?: string) => void
  cancel?: (requestId: string) => void
  /** When provided, re-enumerates are deferred while hidden. */
  isHidden?: () => boolean
  /** Subscribe to become-visible moments; returns an unsubscribe. */
  onVisible?: (callback: () => void) => () => void
  /** Test override for the re-enumerate debounce. */
  reenumerateDebounceMs?: number
}

type PrewarmEntry = {
  refCount: number
  dispose: () => void
}

const activePrewarmsByProject = new Map<string, PrewarmEntry>()

/** Visible for tests. */
export function getActivePrewarmProjectPaths(): string[] {
  return Array.from(activePrewarmsByProject.keys())
}

/**
 * Starts (or joins) the prewarm for a project. Returns a release function;
 * the underlying watch and subscriptions stop when the last holder releases.
 */
export function acquireProjectGitDiffPrewarm(
  projectPath: string,
  api: ProjectGitPrewarmApi,
): () => void {
  const existing = activePrewarmsByProject.get(projectPath)
  if (existing) {
    existing.refCount += 1
  } else {
    activePrewarmsByProject.set(projectPath, {
      refCount: 1,
      dispose: startPrewarm(projectPath, api),
    })
  }

  let released = false
  return () => {
    if (released) return
    released = true
    const entry = activePrewarmsByProject.get(projectPath)
    if (!entry) return
    entry.refCount -= 1
    if (entry.refCount <= 0) {
      activePrewarmsByProject.delete(projectPath)
      entry.dispose()
    }
  }
}

function startPrewarm(projectPath: string, api: ProjectGitPrewarmApi): () => void {
  const debounceMs = api.reenumerateDebounceMs ?? PREWARM_REENUMERATE_DEBOUNCE_MS
  let disposed = false
  let reenumerateTimer: ReturnType<typeof setTimeout> | null = null
  let pendingWhileHidden = false
  let activeRequestId: string | null = null

  const cancelActiveRequest = () => {
    if (!activeRequestId) return
    api.cancel?.(activeRequestId)
    activeRequestId = null
  }

  const enumerateNowOrWhenVisible = () => {
    if (disposed) return
    if (api.isHidden?.()) {
      pendingWhileHidden = true
      return
    }
    pendingWhileHidden = false
    cancelActiveRequest()
    activeRequestId = `project-git-prewarm-${Date.now()}-${Math.random().toString(36).slice(2)}`
    api.enumerate(projectPath, activeRequestId)
  }

  const stopVisibilityListener = api.onVisible?.(() => {
    if (disposed || !pendingWhileHidden) return
    enumerateNowOrWhenVisible()
  }) ?? null

  const releaseWatch = acquireProjectGitChangeWatch(projectPath, api, {
    onReady: () => {
      // Enumerate only after the watch is registered: the main process only
      // caches enumerate responses for actively watched projects.
      enumerateNowOrWhenVisible()
    },
    onChanged: () => {
      if (disposed) return
      if (reenumerateTimer) clearTimeout(reenumerateTimer)
      reenumerateTimer = setTimeout(() => {
        reenumerateTimer = null
        enumerateNowOrWhenVisible()
      }, debounceMs)
    },
  })

  return () => {
    disposed = true
    if (reenumerateTimer) {
      clearTimeout(reenumerateTimer)
      reenumerateTimer = null
    }
    stopVisibilityListener?.()
    cancelActiveRequest()
    releaseWatch()
  }
}

export function makeBrowserShellPrewarmApi(): ProjectGitPrewarmApi | null {
  const projectGit = window.browserShell?.projectGit
  if (!projectGit) return null
  return {
    watchChanges: (request) => projectGit.watchChanges(request),
    unwatchChanges: (request) => {
      void projectGit.unwatchChanges(request)
    },
    onChanged: (callback) => projectGit.onChanged(callback),
    enumerate: (targetProjectPath, requestId) => {
      void projectGit
        .branchDiffEnumerate({
          projectPath: targetProjectPath,
          mode: PREWARM_DIFF_MODE,
          requestId,
          includeHunkStats: false,
        })
        .catch(() => {})
    },
    cancel: (requestId) => {
      void projectGit.branchDiffCancel({ requestId }).catch(() => {})
    },
    isHidden: () => document.visibilityState === 'hidden',
    onVisible: (callback) => {
      const handleVisibilityChange = () => {
        if (document.visibilityState === 'visible') callback()
      }
      document.addEventListener('visibilitychange', handleVisibilityChange)
      return () => document.removeEventListener('visibilitychange', handleVisibilityChange)
    },
  }
}

/** Prewarm the diff for the attached project while this component is mounted. */
export function useProjectGitDiffPrewarm(projectPath: string | null): void {
  React.useEffect(() => {
    if (!projectPath) return undefined
    const api = makeBrowserShellPrewarmApi()
    if (!api) return undefined
    return acquireProjectGitDiffPrewarm(projectPath, api)
  }, [projectPath])
}
