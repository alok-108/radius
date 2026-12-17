import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import path from 'node:path'

import { utilityProcess } from 'electron'

import type {
  ProjectGitBranchDiffCancelResponse,
  ProjectGitBranchDiffEnumerateRequest,
  ProjectGitBranchDiffEnumerateResponse,
  ProjectGitBranchDiffPathSummaryRequest,
  ProjectGitBranchDiffPathSummaryResponse,
  ProjectGitDiffMode,
  ProjectGitErrorType,
} from '@shared/project-git/contracts'
import { DEFAULT_BRANCH_DIFF_MAX_FILES } from './branch-diff.ts'
import {
  getProjectGitChangeVersion,
  hasActiveProjectGitChangeWatch,
  onProjectGitChangeVersion,
} from './project-git-change-service.ts'

const PROJECT_GIT_WORKER_TIMEOUT_MS = 20_000
const PROJECT_GIT_BACKGROUND_SLOW_LOG_MS = 1_000

export type ProjectGitWorkerKind = 'enumerate' | 'path-summary'

export type ProjectGitWorkerRequest =
  | {
      id: string
      kind: 'enumerate'
      request: NormalizedEnumerateRequest
    }
  | {
      id: string
      kind: 'path-summary'
      request: NormalizedPathSummaryRequest
    }

export type ProjectGitWorkerMessage =
  | {
      id: string
      kind: 'enumerate'
      ok: true
      result: ProjectGitBranchDiffEnumerateResponse
    }
  | {
      id: string
      kind: 'path-summary'
      ok: true
      result: ProjectGitBranchDiffPathSummaryResponse
    }
  | {
      id: string
      kind: ProjectGitWorkerKind
      ok: false
      error: string
      errorType?: ProjectGitErrorType
    }

export type NormalizedEnumerateRequest = Required<Pick<
  ProjectGitBranchDiffEnumerateRequest,
  'projectPath' | 'mode' | 'requestId' | 'maxFiles' | 'includeHunkStats'
>> & {
  baseBranch: string | null
}

export type NormalizedPathSummaryRequest = Required<Pick<ProjectGitBranchDiffPathSummaryRequest, 'projectPath' | 'mode' | 'paths'>> & {
  baseBranch: string | null
}

type BackgroundResponse =
  | ProjectGitBranchDiffEnumerateResponse
  | ProjectGitBranchDiffPathSummaryResponse

interface InFlightEntry<T extends BackgroundResponse> {
  key: string
  kind: ProjectGitWorkerKind
  projectPath: string
  startedAt: number
  requestIds: Set<string>
  worker: ReturnType<typeof utilityProcess.fork>
  timer: ReturnType<typeof setTimeout>
  promise: Promise<T>
  settle: (response: T, details?: Record<string, unknown>) => void
}

const inFlightByKey = new Map<string, InFlightEntry<BackgroundResponse>>()
const inFlightByRequestId = new Map<string, InFlightEntry<BackgroundResponse>>()
const enumerateCache = new Map<string, ProjectGitBranchDiffEnumerateResponse>()
let nextGeneratedRequestId = 1

onProjectGitChangeVersion(({ projectPath }) => {
  for (const [key, response] of enumerateCache) {
    if (response.projectPath === projectPath) enumerateCache.delete(key)
  }
})

const defaultDeps = { utilityProcess, bundleDirectory: () => __dirname }
/** What the background runner calls outside this file. The app uses the defaults; a test passes its own. */
export type ProjectGitBackgroundDeps = typeof defaultDeps

export function enumerateBranchDiffInBackground(
  request: ProjectGitBranchDiffEnumerateRequest,
  deps: ProjectGitBackgroundDeps = defaultDeps,
): Promise<ProjectGitBranchDiffEnumerateResponse> {
  const normalized = normalizeEnumerateRequest(request)
  const changeVersion = getProjectGitChangeVersion(normalized.projectPath)
  const cacheKey = makeEnumerateCacheKey(normalized, changeVersion)
  if (hasActiveProjectGitChangeWatch(normalized.projectPath)) {
    const cached = enumerateCache.get(cacheKey)
    if (cached) return Promise.resolve(cloneEnumerateResponse(cached))
  }

  return runProjectGitWorker<ProjectGitBranchDiffEnumerateResponse>({
    deps,
    payload: {
      id: normalized.requestId,
      kind: 'enumerate',
      request: normalized,
    },
    key: makeWorkerKey('enumerate', normalized),
    requestId: normalized.requestId,
    projectPath: normalized.projectPath,
    unavailableResponse: (error) => enumerateFailure(normalized, error, 'diff-worker-unavailable'),
    timeoutResponse: () => enumerateFailure(
      normalized,
      `Project git diff enumeration timed out after ${Math.round(PROJECT_GIT_WORKER_TIMEOUT_MS / 1000)}s.`,
      'diff-timeout',
    ),
  }).then((response) => {
    if (response.success && hasActiveProjectGitChangeWatch(normalized.projectPath)) {
      enumerateCache.set(cacheKey, cloneEnumerateResponse(response))
      trimEnumerateCache()
    }
    return response
  })
}

export function summarizeBranchDiffPathsInBackground(
  request: ProjectGitBranchDiffPathSummaryRequest,
  deps: ProjectGitBackgroundDeps = defaultDeps,
): Promise<ProjectGitBranchDiffPathSummaryResponse> {
  const normalized = normalizePathSummaryRequest(request)
  const cached = findCachedEnumerateForSummary(normalized)
  if (cached) return Promise.resolve(summarizeCachedResponse(cached, normalized.paths))

  return runProjectGitWorker<ProjectGitBranchDiffPathSummaryResponse>({
    deps,
    payload: {
      id: `project-git-path-summary-${nextGeneratedRequestId++}`,
      kind: 'path-summary',
      request: normalized,
    },
    key: makeWorkerKey('path-summary', normalized),
    requestId: null,
    projectPath: normalized.projectPath,
    unavailableResponse: (error) => pathSummaryFailure(normalized, error, 'diff-worker-unavailable'),
    timeoutResponse: () => pathSummaryFailure(
      normalized,
      `Project git path summary timed out after ${Math.round(PROJECT_GIT_WORKER_TIMEOUT_MS / 1000)}s.`,
      'diff-timeout',
    ),
  })
}

export function cancelBranchDiffInBackground(rawRequestId: string): ProjectGitBranchDiffCancelResponse {
  const requestId = rawRequestId.trim()
  if (!requestId) {
    return {
      success: false,
      requestId,
      cancelled: false,
      error: 'Missing project git diff request id.',
    }
  }

  const entry = inFlightByRequestId.get(requestId)
  if (!entry) {
    return {
      success: true,
      requestId,
      cancelled: false,
    }
  }

  inFlightByRequestId.delete(requestId)
  entry.requestIds.delete(requestId)
  if (entry.requestIds.size === 0) {
    entry.worker.kill()
    entry.settle(makeCancelledResponse(entry) as BackgroundResponse, { reason: 'cancelled' })
  }

  return {
    success: true,
    requestId,
    cancelled: true,
  }
}

function runProjectGitWorker<T extends BackgroundResponse>({
  deps,
  payload,
  key,
  requestId,
  projectPath,
  unavailableResponse,
  timeoutResponse,
}: {
  deps: ProjectGitBackgroundDeps
  payload: ProjectGitWorkerRequest
  key: string
  requestId: string | null
  projectPath: string
  unavailableResponse: (error: string) => T
  timeoutResponse: () => T
}): Promise<T> {
  const { utilityProcess, bundleDirectory } = deps
  const existing = inFlightByKey.get(key) as InFlightEntry<T> | undefined
  if (existing) {
    if (requestId) {
      existing.requestIds.add(requestId)
      inFlightByRequestId.set(requestId, existing as InFlightEntry<BackgroundResponse>)
    }
    return existing.promise
  }

  let worker: ReturnType<typeof utilityProcess.fork>
  try {
    worker = utilityProcess.fork(projectGitWorkerEntryPath(bundleDirectory()), [encodeWorkerPayload(payload)], {
      serviceName: 'project-git-diff',
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logBackgroundResult({
      kind: payload.kind,
      projectPath,
      startedAt: performance.now(),
      response: unavailableResponse(message),
      details: { reason: 'spawn-failed' },
      force: true,
    })
    return Promise.resolve(unavailableResponse(message))
  }

  let resolvePromise: (response: T) => void = () => {}
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve
  })

  const startedAt = performance.now()
  const entry: InFlightEntry<T> = {
    key,
    kind: payload.kind,
    projectPath,
    startedAt,
    requestIds: requestId ? new Set([requestId]) : new Set(),
    worker,
    timer: setTimeout(() => {
      worker.kill()
      settle(timeoutResponse(), { reason: 'timeout' })
    }, PROJECT_GIT_WORKER_TIMEOUT_MS),
    promise,
    settle: (response, details) => settle(response as T, details),
  }

  function settle(response: T, details: Record<string, unknown> = {}): void {
    if (!inFlightByKey.has(key)) return
    clearTimeout(entry.timer)
    inFlightByKey.delete(key)
    for (const id of entry.requestIds) {
      inFlightByRequestId.delete(id)
    }
    logBackgroundResult({
      kind: payload.kind,
      projectPath,
      startedAt,
      response,
      details,
    })
    resolvePromise(response)
    worker.kill()
  }

  worker.once('message', (message: ProjectGitWorkerMessage) => {
    if (message.id !== payload.id || message.kind !== payload.kind) return
    if (message.ok) {
      settle(message.result as T)
      return
    }
    const failure = payload.kind === 'enumerate'
      ? enumerateFailure(payload.request as NormalizedEnumerateRequest, message.error, message.errorType ?? 'git-command-failed')
      : pathSummaryFailure(payload.request as NormalizedPathSummaryRequest, message.error, message.errorType ?? 'git-command-failed')
    settle(failure as T, { reason: 'worker-error' })
  })
  worker.once('exit', (code) => {
    setImmediate(() => {
      if (!inFlightByKey.has(key)) return
      settle(unavailableResponse(`Project git worker exited with code ${code} before returning a result.`), {
        reason: 'worker-exit',
        code,
      })
    })
  })

  inFlightByKey.set(key, entry as InFlightEntry<BackgroundResponse>)
  if (requestId) inFlightByRequestId.set(requestId, entry as InFlightEntry<BackgroundResponse>)
  return promise
}

function projectGitWorkerEntryPath(bundleDirectory: string): string {
  const candidates = [
    path.join(bundleDirectory, 'project-git-worker.js'),
    path.join(bundleDirectory, '..', 'project-git-worker.js'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return candidates[0]
}

function encodeWorkerPayload(payload: ProjectGitWorkerRequest): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')
}

function normalizeEnumerateRequest(request: ProjectGitBranchDiffEnumerateRequest): NormalizedEnumerateRequest {
  return {
    projectPath: (request?.projectPath ?? '').trim(),
    baseBranch: request?.baseBranch?.trim() || null,
    mode: normalizeDiffMode(request?.mode),
    requestId: request?.requestId?.trim() || `project-git-enumerate-${nextGeneratedRequestId++}`,
    maxFiles: normalizeMaxFiles(request?.maxFiles),
    includeHunkStats: request?.includeHunkStats === true,
  }
}

function normalizePathSummaryRequest(request: ProjectGitBranchDiffPathSummaryRequest): NormalizedPathSummaryRequest {
  return {
    projectPath: (request?.projectPath ?? '').trim(),
    baseBranch: request?.baseBranch?.trim() || null,
    mode: normalizeDiffMode(request?.mode),
    paths: Array.isArray(request?.paths) ? request.paths : [],
  }
}

function normalizeDiffMode(mode: ProjectGitDiffMode | null | undefined): ProjectGitDiffMode {
  return mode === 'staged' || mode === 'unstaged' ? mode : 'branch'
}

function normalizeMaxFiles(maxFiles: number | null | undefined): number {
  return typeof maxFiles === 'number' && Number.isFinite(maxFiles) && maxFiles > 0
    ? Math.floor(maxFiles)
    : DEFAULT_BRANCH_DIFF_MAX_FILES
}

function makeWorkerKey(kind: ProjectGitWorkerKind, request: NormalizedEnumerateRequest | NormalizedPathSummaryRequest): string {
  if (kind === 'enumerate' && 'requestId' in request) {
    return JSON.stringify({
      kind,
      projectPath: request.projectPath,
      baseBranch: request.baseBranch,
      mode: request.mode,
      maxFiles: request.maxFiles,
      includeHunkStats: request.includeHunkStats,
    })
  }
  return JSON.stringify({
    kind,
    ...request,
    paths: 'paths' in request ? [...request.paths].sort() : undefined,
  })
}

function makeEnumerateCacheKey(request: NormalizedEnumerateRequest, changeVersion: number): string {
  return JSON.stringify({
    projectPath: request.projectPath,
    baseBranch: request.baseBranch,
    mode: request.mode,
    maxFiles: request.maxFiles,
    includeHunkStats: request.includeHunkStats,
    changeVersion,
  })
}

function findCachedEnumerateForSummary(
  request: NormalizedPathSummaryRequest,
): ProjectGitBranchDiffEnumerateResponse | null {
  if (!hasActiveProjectGitChangeWatch(request.projectPath)) return null
  const changeVersion = getProjectGitChangeVersion(request.projectPath)
  for (const includeHunkStats of [false, true]) {
    const key = makeEnumerateCacheKey({
      projectPath: request.projectPath,
      baseBranch: request.baseBranch,
      mode: request.mode,
      requestId: '',
      maxFiles: DEFAULT_BRANCH_DIFF_MAX_FILES,
      includeHunkStats,
    }, changeVersion)
    const cached = enumerateCache.get(key)
    if (cached?.success) return cloneEnumerateResponse(cached)
  }
  return null
}

function summarizeCachedResponse(
  response: ProjectGitBranchDiffEnumerateResponse,
  rawPaths: string[],
): ProjectGitBranchDiffPathSummaryResponse {
  if (!response.success) {
    return {
      ...response,
      files: [],
      removedPaths: [],
    }
  }

  const requestedPaths = Array.from(new Set(rawPaths.map(normalizeProjectRelativePath).filter((path): path is string => path !== null)))
  const files = response.files.filter((file) =>
    requestedPaths.some((requestedPath) => projectPathMatchesRequestedPath(file.path, requestedPath))
  )
  const removedPaths = requestedPaths.filter((requestedPath) =>
    !files.some((file) => projectPathMatchesRequestedPath(file.path, requestedPath))
  )
  return {
    ...response,
    files,
    removedPaths,
  }
}

function normalizeProjectRelativePath(rawPath: string): string | null {
  const withoutLeadingSlash = rawPath.trim().replace(/\\/g, '/').replace(/^\/+/, '')
  if (!withoutLeadingSlash) return null
  const segments = withoutLeadingSlash.split('/').filter((segment) => segment && segment !== '.')
  if (segments.includes('..')) return null
  return segments.join('/')
}

function projectPathMatchesRequestedPath(filePath: string, requestedPath: string): boolean {
  const normalizedFilePath = normalizeProjectRelativePath(filePath)
  if (normalizedFilePath === null) return false
  return normalizedFilePath === requestedPath || normalizedFilePath.startsWith(`${requestedPath}/`)
}

function enumerateFailure(
  request: NormalizedEnumerateRequest,
  error: string,
  errorType: ProjectGitErrorType,
): ProjectGitBranchDiffEnumerateResponse {
  return {
    success: false,
    projectPath: request.projectPath,
    isGitRepository: Boolean(request.projectPath),
    mode: request.mode,
    currentBranch: null,
    baseBranch: request.baseBranch,
    baseCommitOid: null,
    changeVersion: getProjectGitChangeVersion(request.projectPath),
    files: [],
    error,
    errorType,
  }
}

function pathSummaryFailure(
  request: NormalizedPathSummaryRequest,
  error: string,
  errorType: ProjectGitErrorType,
): ProjectGitBranchDiffPathSummaryResponse {
  return {
    success: false,
    projectPath: request.projectPath,
    isGitRepository: Boolean(request.projectPath),
    mode: request.mode,
    currentBranch: null,
    baseBranch: request.baseBranch,
    baseCommitOid: null,
    changeVersion: getProjectGitChangeVersion(request.projectPath),
    files: [],
    removedPaths: [],
    error,
    errorType,
  }
}

function makeCancelledResponse(entry: InFlightEntry<BackgroundResponse>): BackgroundResponse {
  if (entry.kind === 'path-summary') {
    return pathSummaryFailure({
      projectPath: entry.projectPath,
      baseBranch: null,
      mode: 'branch',
      paths: [],
    }, 'Project git diff request was cancelled.', 'diff-cancelled')
  }
  return enumerateFailure({
    projectPath: entry.projectPath,
    baseBranch: null,
    mode: 'branch',
    requestId: '',
    maxFiles: DEFAULT_BRANCH_DIFF_MAX_FILES,
    includeHunkStats: false,
  }, 'Project git diff request was cancelled.', 'diff-cancelled')
}

function trimEnumerateCache(): void {
  while (enumerateCache.size > 64) {
    const oldestKey = enumerateCache.keys().next().value
    if (!oldestKey) break
    enumerateCache.delete(oldestKey)
  }
}

function cloneEnumerateResponse(
  response: ProjectGitBranchDiffEnumerateResponse,
): ProjectGitBranchDiffEnumerateResponse {
  if (!response.success) return { ...response, files: [] }
  return {
    ...response,
    files: response.files.map((file) => ({
      ...file,
      patchHunkStats: file.patchHunkStats ? { ...file.patchHunkStats } : file.patchHunkStats,
    })),
  }
}

function logBackgroundResult({
  kind,
  projectPath,
  startedAt,
  response,
  details = {},
  force = false,
}: {
  kind: ProjectGitWorkerKind
  projectPath: string
  startedAt: number
  response: BackgroundResponse
  details?: Record<string, unknown>
  force?: boolean
}): void {
  const elapsedMs = Math.round(performance.now() - startedAt)
  const fileCount = response.success ? response.files.length : 0
  const errorType = response.success ? null : response.errorType
  const shouldLog = force
    || elapsedMs >= PROJECT_GIT_BACKGROUND_SLOW_LOG_MS
    || errorType === 'diff-too-large'
    || errorType === 'diff-timeout'
    || errorType === 'diff-cancelled'
    || errorType === 'diff-worker-unavailable'
  if (!shouldLog) return
  console.info('[project-git:background]', {
    kind,
    projectHash: hashProjectPath(projectPath),
    elapsedMs,
    success: response.success,
    fileCount,
    errorType,
    ...details,
  })
}

function hashProjectPath(projectPath: string): string {
  return createHash('sha256').update(projectPath).digest('hex').slice(0, 12)
}
