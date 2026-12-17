import assert from 'node:assert/strict'
import test from 'node:test'
import type { ProjectGitBranchDiffEnumerateResponse } from '../../src/shared/project-git/contracts.ts'
import type { DiffTarget } from '../../src/renderer/features/project-git/diff/lib/project-git-diff-panel-types.ts'
import {
  fallbackFileResponse,
  mergeTurnEnumerateWithFallback,
  normalizeTurnFallbackFiles,
} from '../../src/renderer/features/project-git/diff/lib/turn-fallback-files.ts'

// "Last turn" for a turn the journal cannot enumerate shows the files the
// turn's summary listed, and only those inside the project being reviewed.

const project = '/work/app'
const turn: DiffTarget = { kind: 'turn', projectPath: project, conversationId: 'c1', mode: 'unstaged', baseBranch: null, turnId: 't1' }

const summaryFiles = [
  { path: `${project}/src/a.ts`, additions: 2, deletions: 0, diffContent: '+one\n+two' },
  { path: 'src/b.ts', projectPath: project, additions: 1, deletions: 1, diffContent: '-old\n+new' },
  { path: 'src/d.ts', projectPath: '/work/other', additions: 1, deletions: 0 },
  { path: `${project}/../escape.ts`, additions: 1, deletions: 0 },
]

const failure = (errorType: 'turn-not-found' | 'unavailable'): ProjectGitBranchDiffEnumerateResponse => ({
  success: false, projectPath: project, isGitRepository: true, mode: 'unstaged',
  currentBranch: null, baseBranch: null, baseCommitOid: null, files: [], error: 'no journal', errorType,
} as ProjectGitBranchDiffEnumerateResponse)

test('summary files from other projects, or outside this one, are left out', () => {
  const files = normalizeTurnFallbackFiles(summaryFiles, project)
  assert.deepEqual(files.map(file => file.path), ['src/a.ts', 'src/b.ts'])
  assert.deepEqual(files.map(file => file.status), ['added', 'modified'])
})

test('a turn the journal does not know is shown from its summary files', () => {
  const fallback = normalizeTurnFallbackFiles(summaryFiles, project)
  const counted: number[] = []
  const response = mergeTurnEnumerateWithFallback(turn, failure('turn-not-found'), fallback, count => counted.push(count))
  assert.equal(response.success, true)
  assert.deepEqual(response.files.map(file => [file.path, file.additions, file.deletions]), [['src/a.ts', 2, 0], ['src/b.ts', 1, 1]])
  assert.deepEqual(counted, [2])

  const body = fallbackFileResponse(project, fallback[0], 'unstaged')
  assert.equal(body?.success, true)
  assert.match(body?.patch ?? '', /^diff --git a\/src\/a\.ts b\/src\/a\.ts\nnew file mode 100644\n--- \/dev\/null\n\+\+\+ b\/src\/a\.ts\n@@ -0,0 \+1,2 @@\n\+one\n\+two\n$/)
})

test('other failures, successes and project diffs pass through unchanged', () => {
  const fallback = normalizeTurnFallbackFiles(summaryFiles, project)
  const unavailable = failure('unavailable')
  assert.equal(mergeTurnEnumerateWithFallback(turn, unavailable, fallback), unavailable)
  const found = { ...failure('turn-not-found'), success: true, files: [] } as unknown as ProjectGitBranchDiffEnumerateResponse
  assert.equal(mergeTurnEnumerateWithFallback(turn, found, fallback), found)
  const notFound = failure('turn-not-found')
  assert.equal(mergeTurnEnumerateWithFallback({ ...turn, kind: 'project' }, notFound, fallback), notFound)
  assert.equal(mergeTurnEnumerateWithFallback(turn, notFound, []), notFound)
})
