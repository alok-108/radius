import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import git from 'isomorphic-git'

import { invoke } from '../helpers/electron.ts'
import {
  PROJECT_GIT_BRANCH_DIFF_CANCEL_CHANNEL,
  PROJECT_GIT_BRANCH_DIFF_FILE_CHANNEL,
  PROJECT_GIT_BRANCH_DIFF_FILES_CHANNEL,
  type ProjectGitBranchDiffFileResponse,
  type ProjectGitBranchDiffFilesResponse,
} from '../../src/shared/project-git/contracts.ts'

const { enumerateBranchDiff } = await import('../../src/main/lib/project-git/branch-diff.ts')
const { registerProjectGitHandlers } = await import('../../src/main/lib/project-git/project-git-ipc.ts')

registerProjectGitHandlers()

const AUTHOR = { name: 'Radius Test', email: 'radius-test@example.com' } as const

test('the batched file-body channel returns the same bodies as the single-file channel, in request order', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'radius-project-git-ipc-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  await git.init({ fs, dir, defaultBranch: 'main' })
  for (const name of ['a.ts', 'b.ts']) {
    writeFileSync(join(dir, name), `export const ${name[0]} = 1\n`)
    await git.add({ fs, dir, filepath: name })
  }
  await git.commit({ fs, dir, message: 'init', author: AUTHOR })
  writeFileSync(join(dir, 'a.ts'), 'export const a = 2\n')
  writeFileSync(join(dir, 'b.ts'), 'export const b = 2\n')

  const enumerated = await enumerateBranchDiff(dir)
  assert.equal(enumerated.success, true)
  const files = enumerated.files.map(file => ({
    path: file.path, mode: enumerated.mode, baseBlobOid: file.baseBlobOid, currentBlobOid: file.currentBlobOid,
  }))
  assert.deepEqual(files.map(file => file.path), ['a.ts', 'b.ts'])

  const batch = await invoke(PROJECT_GIT_BRANCH_DIFF_FILES_CHANNEL, { projectPath: dir, files }) as ProjectGitBranchDiffFilesResponse
  const singles: ProjectGitBranchDiffFileResponse[] = []
  for (const file of files) {
    singles.push(await invoke(PROJECT_GIT_BRANCH_DIFF_FILE_CHANNEL, { projectPath: dir, ...file }) as ProjectGitBranchDiffFileResponse)
  }

  assert.equal(batch.success, true)
  assert.deepEqual(batch.files, singles)
  assert.equal(singles[0].success && singles[0].currentContent, 'export const a = 2\n')

  const empty = await invoke(PROJECT_GIT_BRANCH_DIFF_FILES_CHANNEL, { projectPath: dir, files: 'a.ts' }) as ProjectGitBranchDiffFilesResponse
  assert.deepEqual(empty.files, [], 'a malformed file list reads nothing')
})

test('the cancel channel answers for a request that is not running and rejects a missing id', async () => {
  assert.deepEqual(await invoke(PROJECT_GIT_BRANCH_DIFF_CANCEL_CHANNEL, { requestId: 'finished-long-ago' }), {
    success: true, requestId: 'finished-long-ago', cancelled: false,
  })
  assert.deepEqual(await invoke(PROJECT_GIT_BRANCH_DIFF_CANCEL_CHANNEL, undefined), {
    success: false, requestId: '', cancelled: false, error: 'Missing project git diff request id.',
  })
})
