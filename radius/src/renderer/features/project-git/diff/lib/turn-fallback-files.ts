// Turn diffs built from the files an agent's turn summary listed, for turns the
// journal cannot enumerate. Kept free of React and window so it can be tested.
import type {
  ProjectGitBranchDiffEnumerateFile,
  ProjectGitBranchDiffEnumerateResponse,
  ProjectGitBranchDiffFileResponse,
  ProjectGitDiffMode,
} from '@shared/project-git/contracts'
import type { DiffTarget, ProjectGitDiffTurnFile } from './project-git-diff-panel-types'
import { getUtf8ByteLength } from './project-git-diff-data-state'

export type NormalizedTurnFallbackFile = ProjectGitDiffTurnFile & {
  path: string
  status: ProjectGitBranchDiffEnumerateFile['status']
  patch: string | null
  revision: string
}

export function normalizeTurnFilePath(
  value: string | null | undefined,
  targetProjectPath: string,
): string | null {
  const normalizedProjectPath = targetProjectPath.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  const normalizedPath = value?.trim().replace(/\\/g, '/') ?? ''
  const projectRelativePath = normalizedProjectPath && normalizedPath.startsWith(`${normalizedProjectPath}/`)
    ? normalizedPath.slice(normalizedProjectPath.length + 1)
    : normalizedPath.replace(/^\/+/, '')
  if (
    !projectRelativePath ||
    projectRelativePath === '.' ||
    projectRelativePath === '..' ||
    projectRelativePath.startsWith('../')
  ) return null
  return projectRelativePath
}

function hashString(value: string): string {
  let hash = 0
  for (let index = 0; index < value.length; index += 1) {
    hash = ((hash << 5) - hash + value.charCodeAt(index)) | 0
  }
  return Math.abs(hash).toString(16)
}

function patchPathLabel(path: string, prefix: 'a' | 'b'): string {
  return `${prefix}/${path.replace(/\t/g, ' ')}`
}

function normalizePatchLines(content: string): string[] {
  const trimmedFinalNewline = content.endsWith('\n') ? content.slice(0, -1) : content
  return trimmedFinalNewline.split('\n')
}

function lineNumberedDisplayDiffBody(content: string): { lines: string[]; firstChangedLine?: number } | null {
  const lines: string[] = []
  let firstChangedLine: number | undefined
  for (const line of normalizePatchLines(content)) {
    const match = /^([+-])\s*(\d+)(?:\s(.*))?$/.exec(line)
    if (!match) continue
    const lineNumber = Number.parseInt(match[2] ?? '', 10)
    if (!Number.isFinite(lineNumber)) continue
    firstChangedLine ??= lineNumber
    lines.push(`${match[1]}${match[3] ?? ''}`)
  }
  return lines.length > 0 ? { lines, firstChangedLine } : null
}

function createFallbackPatch(file: ProjectGitDiffTurnFile & { path: string }): string | null {
  const diffContent = typeof file.diffContent === 'string' ? file.diffContent.trimEnd() : ''
  if (!diffContent) return null
  if (/^diff --git /m.test(diffContent)) return `${diffContent}\n`

  const status = fallbackStatusForFile(file)
  const oldPath = status === 'added' ? '/dev/null' : patchPathLabel(file.path, 'a')
  const newPath = status === 'deleted' ? '/dev/null' : patchPathLabel(file.path, 'b')
  const lineNumberedBody = lineNumberedDisplayDiffBody(diffContent)
  const lines = lineNumberedBody?.lines ?? normalizePatchLines(diffContent)
  const hasFileHeaders = lines.some((line) => line.startsWith('--- ')) && lines.some((line) => line.startsWith('+++ '))
  const hasHunkHeader = lines.some((line) => line.startsWith('@@'))
  const bodyLines = hasHunkHeader ? lines : [
    fallbackHunkHeader(file, lines, lineNumberedBody?.firstChangedLine),
    ...lines,
  ]
  const header = [
    `diff --git ${patchPathLabel(file.path, 'a')} ${patchPathLabel(file.path, 'b')}`,
    ...(status === 'added' ? ['new file mode 100644'] : []),
    ...(status === 'deleted' ? ['deleted file mode 100644'] : []),
    ...(hasFileHeaders ? [] : [`--- ${oldPath}`, `+++ ${newPath}`]),
  ]
  return [...header, ...bodyLines, ''].join('\n')
}

function fallbackHunkHeader(file: ProjectGitDiffTurnFile, lines: string[], firstLineHint?: number): string {
  const contextLines = lines.filter((line) => line && !line.startsWith('+') && !line.startsWith('-')).length
  const removedBodyLines = lines.filter((line) => line.startsWith('-')).length
  const addedBodyLines = lines.filter((line) => line.startsWith('+')).length
  const oldCount = Math.max(0, (removedBodyLines || file.deletions) + contextLines)
  const newCount = Math.max(0, (addedBodyLines || file.additions) + contextLines)
  const firstChangedLine = typeof firstLineHint === 'number' && Number.isFinite(firstLineHint)
    ? Math.max(1, Math.floor(firstLineHint))
    : typeof file.firstChangedLine === 'number' && Number.isFinite(file.firstChangedLine)
      ? Math.max(1, Math.floor(file.firstChangedLine))
      : 1
  if (file.additions > 0 && file.deletions === 0) {
    const oldStart = firstChangedLine === 1 ? 0 : firstChangedLine - 1
    return `@@ -${oldStart},0 +${firstChangedLine},${Math.max(1, newCount)} @@`
  }
  if (file.deletions > 0 && file.additions === 0) {
    return `@@ -${firstChangedLine},${Math.max(1, oldCount)} +${firstChangedLine},0 @@`
  }
  return `@@ -${firstChangedLine},${Math.max(1, oldCount)} +${firstChangedLine},${Math.max(1, newCount)} @@`
}

function fallbackStatusForFile(file: Pick<ProjectGitDiffTurnFile, 'additions' | 'deletions'>): ProjectGitBranchDiffEnumerateFile['status'] {
  if (file.additions > 0 && file.deletions === 0) return 'added'
  if (file.deletions > 0 && file.additions === 0) return 'deleted'
  return 'modified'
}

export function normalizeTurnFallbackFiles(
  files: ProjectGitDiffTurnFile[] | null | undefined,
  targetProjectPath: string,
): NormalizedTurnFallbackFile[] {
  if (!Array.isArray(files)) return []
  return files.flatMap((file) => {
    const fileProjectPath = file.projectPath?.trim() || null
    if (fileProjectPath && fileProjectPath !== targetProjectPath) return []
    const path = normalizeTurnFilePath(file.path, targetProjectPath)
    if (!path) return []
    const normalized = {
      path,
      additions: Number.isFinite(file.additions) ? file.additions : 0,
      deletions: Number.isFinite(file.deletions) ? file.deletions : 0,
      ...(typeof file.diffContent === 'string' ? { diffContent: file.diffContent } : {}),
      ...(typeof file.displayDiffContent === 'string' ? { displayDiffContent: file.displayDiffContent } : {}),
      ...(typeof file.firstChangedLine === 'number' && Number.isFinite(file.firstChangedLine)
        ? { firstChangedLine: file.firstChangedLine }
        : {}),
    }
    const patch = createFallbackPatch(normalized)
    return [{
      ...normalized,
      status: fallbackStatusForFile(normalized),
      patch,
      revision: `turn-summary:${path}:${normalized.additions}:${normalized.deletions}:${hashString(patch ?? normalized.diffContent ?? '')}`,
    }]
  })
}

export function turnFallbackSignature(files: NormalizedTurnFallbackFile[]): string {
  return files.map((file) => `${file.path}:${file.revision}`).join('|')
}

function fallbackEnumerateFile(file: NormalizedTurnFallbackFile): ProjectGitBranchDiffEnumerateFile {
  return {
    path: file.path,
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    hasLineStats: true,
    baseBlobOid: null,
    currentBlobOid: null,
    isBinary: false,
    revision: file.revision,
    changedBytes: file.patch ? getUtf8ByteLength(file.patch) : null,
    maxChangedLineBytes: null,
    patchHunkStats: null,
    firstChangedLine: file.firstChangedLine ?? null,
  }
}

/**
 * A turn whose changes have no saved journal identity is shown from the files
 * its summary listed. Only a `turn-not-found` failure falls back; every other
 * response passes through.
 */
export function mergeTurnEnumerateWithFallback(
  target: DiffTarget,
  response: ProjectGitBranchDiffEnumerateResponse,
  fallbackFiles: NormalizedTurnFallbackFile[],
  onFallback?: (fileCount: number) => void,
): ProjectGitBranchDiffEnumerateResponse {
  if (target.kind !== 'turn' || fallbackFiles.length === 0) return response
  const fallbackSummaries = fallbackFiles.map(fallbackEnumerateFile)
  if (response.success || response.errorType !== 'turn-not-found') return response
  onFallback?.(fallbackSummaries.length)
  return {
    success: true,
    projectPath: target.projectPath,
    isGitRepository: true,
    mode: target.mode,
    currentBranch: null,
    baseBranch: null,
    baseCommitOid: null,
    files: fallbackSummaries,
  }
}

export function fallbackFileResponse(
  projectPath: string,
  file: NormalizedTurnFallbackFile,
  mode: ProjectGitDiffMode,
): ProjectGitBranchDiffFileResponse | null {
  if (!file.patch) return null
  return {
    success: true,
    projectPath,
    path: file.path,
    mode,
    baseBlobOid: null,
    patch: file.patch,
    baseContent: null,
    currentContent: null,
    isBinary: false,
    displayDiff: file.displayDiffContent ?? null,
    firstChangedLine: file.firstChangedLine ?? null,
  }
}
