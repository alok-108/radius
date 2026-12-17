import type {
  BrowserShellTerminalActionResponse,
  BrowserShellTerminalListRequest,
  BrowserShellTerminalSnapshot,
  BrowserShellTerminalStartRequest,
  BrowserShellTerminalStartResponse,
  BrowserShellTerminalStopSessionRequest,
  BrowserShellTerminalWriteRequest,
  BrowserShellTerminalResizeRequest,
  BrowserShellTerminalOutputPausedRequest,
  BrowserShellTerminalRunProjectScriptRequest,
} from '@shared/terminal/contracts'
import { getProjectSettingsSnapshot } from '@main/features/project-settings/project-settings-service'
import { resolveSourceProjectPathForWorkspace } from '@main/features/worktrees/worktree-service'
import {
  assertWorkspaceActivityAllowed,
  isPathWithinWorkspace,
} from '@main/features/worktrees/workspace-activity-guard'
import {
  buildTerminalSessionKey,
  resolveTerminalCwd,
} from './terminal-paths.ts'
import {
  BrowserShellTerminalSession,
  DEFAULT_TERMINAL_INSTANCE_ID,
} from './terminal-session.ts'
import { TerminalViewOwners } from './terminal-view-owners.ts'

const defaultDeps = {
  createSession: (request: BrowserShellTerminalStartRequest, projectPath: string) => new BrowserShellTerminalSession(request, projectPath),
}
export type BrowserShellTerminalServiceDeps = typeof defaultDeps

export class BrowserShellTerminalService {
  private readonly sessionsById = new Map<string, BrowserShellTerminalSession>()
  private readonly sessionIdByKey = new Map<string, string>()
  private readonly viewOwners = new TerminalViewOwners()
  private readonly pausedViews = new Map<string, Set<string>>()

  constructor(private readonly deps: BrowserShellTerminalServiceDeps = defaultDeps) {}

  start(request: BrowserShellTerminalStartRequest): BrowserShellTerminalStartResponse {
    try {
      const projectPath = resolveTerminalCwd(request.projectPath)
      assertWorkspaceActivityAllowed(projectPath)
      const terminalInstanceId = request.terminalInstanceId?.trim() || DEFAULT_TERMINAL_INSTANCE_ID
      const key = buildTerminalSessionKey({
        conversationId: request.conversationId,
        scopeId: request.scopeId,
        projectPath,
        terminalInstanceId,
      })
      const existingId = this.sessionIdByKey.get(key)
      const existing = existingId ? this.sessionsById.get(existingId) : null
      if (existing) {
        const snapshot = existing.getSnapshot()
        if (snapshot.state === 'running' || snapshot.state === 'starting') {
          this.viewOwners.attach(snapshot.id, request.ownerId)
          const replayData = existing.getReplayData()
          return {
            success: true,
            snapshot,
            replayData,
            replayCursor: existing.getReplayCursor(),
          }
        }
        this.pausedViews.delete(snapshot.id)
        this.viewOwners.clear(snapshot.id)
      }

      const session = this.deps.createSession({ ...request, terminalInstanceId }, projectPath)
      const snapshot = session.start()
      this.sessionsById.set(snapshot.id, session)
      this.viewOwners.attach(snapshot.id, request.ownerId)
      this.sessionIdByKey.set(key, snapshot.id)
      const replayData = session.getReplayData()
      return {
        success: true,
        snapshot,
        replayData,
        replayCursor: session.getReplayCursor(),
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  write(request: BrowserShellTerminalWriteRequest): BrowserShellTerminalActionResponse {
    try {
      const session = this.requireSession(request.terminalId)
      if (request.ownerId && !this.viewOwners.has(request.terminalId, request.ownerId)) {
        throw new Error('An active terminal view lease is required.')
      }
      if (request.response && !this.viewOwners.canRespond(request.terminalId, request.ownerId)) {
        return { success: true, snapshot: session.getSnapshot() }
      }
      assertWorkspaceActivityAllowed(session.getSnapshot().projectPath)
      return { success: true, snapshot: session.write(request) }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  resize(request: BrowserShellTerminalResizeRequest): BrowserShellTerminalActionResponse {
    try {
      const session = this.requireSession(request.terminalId)
      if (request.ownerId) {
        if (!this.viewOwners.has(request.terminalId, request.ownerId)) throw new Error('An active terminal view lease is required.')
        const snapshot = session.getSnapshot()
        // Passive panes still report their fitted size. Keep that intent for
        // control handoff without letting them resize the shared PTY now.
        this.viewOwners.rememberSize(request.terminalId, request.ownerId, {
          cols: request.cols ?? snapshot.cols,
          rows: request.rows ?? snapshot.rows,
        })
        if (request.claimControl) this.viewOwners.control(request.terminalId, request.ownerId)
        if (!this.viewOwners.canRespond(request.terminalId, request.ownerId)) {
          return { success: true, snapshot: session.getSnapshot() }
        }
      }
      // Coalescing is an asynchronous boundary: a closing/replaced controller
      // must not resize a PTY kept alive by a different view's lease.
      const isCurrentOwner = request.ownerId
        ? () => this.viewOwners.canRespond(request.terminalId, request.ownerId)
        : undefined
      return { success: true, snapshot: session.resize(request, isCurrentOwner) }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  setOutputPaused(request: BrowserShellTerminalOutputPausedRequest): BrowserShellTerminalActionResponse {
    try {
    if (typeof request.paused !== 'boolean' || !this.viewOwners.has(request.terminalId,request.ownerId)) {
      return {success:false,error:'An active terminal view lease is required for output flow control.'}
    }
    const owners = this.pausedViews.get(request.terminalId) ?? new Set<string>()
    if (request.paused) owners.add(request.ownerId)
    else owners.delete(request.ownerId)
    if (owners.size) this.pausedViews.set(request.terminalId,owners)
    else this.pausedViews.delete(request.terminalId)
    this.requireSession(request.terminalId).setOutputPaused(owners.size > 0)
    return {success:true}
    } catch (error) {
      return {success:false,error:error instanceof Error ? error.message : String(error)}
    }
  }

  runProjectScript(request: BrowserShellTerminalRunProjectScriptRequest): BrowserShellTerminalActionResponse {
    try {
      const session = this.requireSession(request.terminalId)
      const snapshot = session.getSnapshot()
      assertWorkspaceActivityAllowed(snapshot.projectPath)
      const sourceProjectPath = resolveSourceProjectPathForWorkspace(snapshot.projectPath)
      const scripts = getProjectSettingsSnapshot(sourceProjectPath).effective.scripts
      const configured = scripts.runScripts.find((script) => script.id === request.scriptId)
      if (!configured) throw new Error('The requested project run script was not found.')
      return {
        success: true,
        snapshot: session.runProjectScript(request, {
          command: configured.command,
          label: configured.name,
        }),
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  stop(terminalId: string, ownerId?: string): BrowserShellTerminalActionResponse {
    try {
      const session = this.requireSession(terminalId)
      if (ownerId) {
        const paused = this.pausedViews.get(terminalId)
        paused?.delete(ownerId)
        if (!paused?.size) {this.pausedViews.delete(terminalId);session.setOutputPaused(false)}
      } else this.pausedViews.delete(terminalId)
      const wasController = this.viewOwners.canRespond(terminalId, ownerId)
      if (ownerId && !this.viewOwners.release(terminalId, ownerId)) {
        const next = wasController ? this.viewOwners.controllingSize(terminalId) : undefined
        if (next) return this.resize({ terminalId, ...next })
        return { success: true, snapshot: session.getSnapshot() }
      }
      this.viewOwners.clear(terminalId)
      return { success: true, snapshot: session.stop() }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  stopSession(request: BrowserShellTerminalStopSessionRequest): BrowserShellTerminalActionResponse {
    try {
      const projectPath = resolveTerminalCwd(request.projectPath)
      const terminalInstanceId = request.terminalInstanceId?.trim() || DEFAULT_TERMINAL_INSTANCE_ID
      const key = buildTerminalSessionKey({
        conversationId: request.conversationId,
        scopeId: request.scopeId,
        projectPath,
        terminalInstanceId,
      })
      const terminalId = this.sessionIdByKey.get(key)
      if (!terminalId) return { success: true }
      return this.stop(terminalId, request.ownerId)
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  list(request: BrowserShellTerminalListRequest | null = {}): BrowserShellTerminalSnapshot[] {
    const filters = request ?? {}
    return Array.from(this.sessionsById.values())
      .map((session) => session.getSnapshot())
      .filter((snapshot) => {
        if (filters.conversationId && snapshot.conversationId !== filters.conversationId) return false
        if (filters.scopeId && snapshot.scopeId !== filters.scopeId) return false
        if (filters.projectPath && snapshot.projectPath !== filters.projectPath) return false
        if (filters.terminalInstanceId && snapshot.terminalInstanceId !== filters.terminalInstanceId) return false
        return true
      })
      .sort((a, b) => b.createdAt - a.createdAt)
  }

  getSnapshot(terminalId: string): BrowserShellTerminalSnapshot | null {
    return this.sessionsById.get(terminalId)?.getSnapshot() ?? null
  }

  getReplayDataSince(terminalId: string, cursor: number): string {
    return this.sessionsById.get(terminalId)?.getReplayDataSince(cursor) ?? ''
  }

  stopAll(): void {
    this.pausedViews.clear()
    for (const session of this.sessionsById.values()) {
      this.viewOwners.clear(session.getSnapshot().id)
      session.stop()
    }
  }

  hasActiveProject(projectPath: string): boolean {
    const normalizedProjectPath = resolveTerminalCwd(projectPath)
    return Array.from(this.sessionsById.values()).some((session) => {
      const snapshot = session.getSnapshot()
      return isPathWithinWorkspace(snapshot.projectPath, normalizedProjectPath) &&
        (snapshot.state === 'starting' || snapshot.state === 'running' || snapshot.state === 'stopping')
    })
  }

  async stopProject(projectPath: string): Promise<{ stoppedCount: number; remainingCount: number }> {
    const normalizedProjectPath = resolveTerminalCwd(projectPath)
    const matchingSessions = Array.from(this.sessionsById.values()).filter(
      (session) => isPathWithinWorkspace(session.getSnapshot().projectPath, normalizedProjectPath),
    )
    for (const session of matchingSessions) this.stop(session.getSnapshot().id)
    const deadline = Date.now() + 1_500
    while (
      Date.now() < deadline &&
      matchingSessions.some((session) => {
        const state = session.getSnapshot().state
        return state === 'starting' || state === 'running' || state === 'stopping'
      })
    ) {
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    for (const session of matchingSessions) {
      const state = session.getSnapshot().state
      if (state === 'starting' || state === 'running' || state === 'stopping') session.stop()
    }
    const remainingCount = matchingSessions.filter((session) => {
      const state = session.getSnapshot().state
      return state === 'starting' || state === 'running' || state === 'stopping'
    }).length
    return { stoppedCount: matchingSessions.length - remainingCount, remainingCount }
  }

  private requireSession(terminalId: string): BrowserShellTerminalSession {
    const session = this.sessionsById.get(terminalId)
    if (!session) throw new Error(`Unknown terminal: ${terminalId}`)
    return session
  }
}

export const browserShellTerminalService = new BrowserShellTerminalService()
