import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import type { ProjectGitBranchDiffEnumerateFile } from '../../src/shared/project-git/contracts.ts'
import {
  clearTransientBodySnapshots,
  createFileEntries,
  createSummaryBlockedLoadState,
  makeFileKey,
} from '../../src/renderer/features/project-git/diff/lib/project-git-diff-data-state.ts'
import type { DiffPanelState } from '../../src/renderer/features/project-git/diff/lib/project-git-diff-panel-types.ts'
import {
  acquireProjectGitDiffPrewarm,
  makeBrowserShellPrewarmApi,
} from '../../src/renderer/features/project-git/diff/hooks/use-project-git-diff-prewarm.ts'

const changedFile: ProjectGitBranchDiffEnumerateFile = {
  path: 'src/a.ts',
  status: 'modified',
  additions: 1,
  deletions: 1,
  hasLineStats: true,
  baseBlobOid: 'base',
  currentBlobOid: 'one',
  isBinary: false,
  changedBytes: 12,
  maxChangedLineBytes: 8,
}

test('file rows stay uniquely keyed when the summary carries no revision', () => {
  assert.equal(makeFileKey(changedFile, 'branch'), makeFileKey({ ...changedFile }, 'branch'))
  assert.notEqual(makeFileKey(changedFile, 'branch'), makeFileKey({ ...changedFile, currentBlobOid: 'two' }, 'branch'))
  assert.notEqual(makeFileKey(changedFile, 'branch'), makeFileKey({ ...changedFile, path: 'src/b.ts' }, 'branch'))
  assert.notEqual(makeFileKey(changedFile, 'branch'), makeFileKey(changedFile, 'staged'))
  assert.equal(makeFileKey({ ...changedFile, revision: 'rev-1' }, 'branch'), 'branch|rev-1')

  const entries = createFileEntries([changedFile, { ...changedFile, path: 'src/b.ts' }], 'branch', 'target', {}, {})
  assert.equal(new Set(entries.map(entry => entry.key)).size, 2)
})

test('a changed folder is listed but never offered as one loadable diff', () => {
  const folder = { ...changedFile, path: 'vendor/', status: 'added' as const, additions: 0, deletions: 0, changedBytes: null }
  for (const file of [folder, { ...changedFile, renderBlockReason: 'directory' as const }]) {
    assert.deepEqual(createSummaryBlockedLoadState(file), {
      kind: 'too-large',
      reason: 'directory',
      canLoad: false,
      title: 'Folder not shown',
      message: 'Folders are listed as changed paths, but are not rendered as one diff.',
    })
  }

  const oversized = createSummaryBlockedLoadState({ ...changedFile, renderBlockReason: 'hard-file-limit', changedBytes: 4 * 1024 * 1024 })
  assert.equal(oversized.kind, 'too-large')
  assert.equal(oversized.kind === 'too-large' && oversized.reason, 'hard-file-limit')
  assert.equal(oversized.kind === 'too-large' && oversized.canLoad, false)
})

test('bodies that were still loading are dropped from the cache and loaded ones are kept', () => {
  const ready = { load: { kind: 'ready' } }
  const bodies = {
    target: { loading: { load: { kind: 'loading' } }, ready },
    other: { ready },
  } as unknown as DiffPanelState['bodiesByTargetKey']

  const cleared = clearTransientBodySnapshots(bodies)
  assert.deepEqual(cleared, { target: { ready }, other: { ready } })
  assert.equal(clearTransientBodySnapshots(cleared), cleared, 'nothing to drop keeps the same object')
})

test('the diff prewarm enumerates without hunk stats and cancels its own request when released', async (t) => {
  const calls: Array<[string, unknown]> = []
  const projectGit = {
    watchChanges: async () => ({ success: true, watchId: 'watch-1' }),
    unwatchChanges: async (request: unknown) => { calls.push(['unwatch', request]) },
    onChanged: () => () => {},
    branchDiffEnumerate: async (request: unknown) => { calls.push(['enumerate', request]) },
    branchDiffCancel: async (request: unknown) => { calls.push(['cancel', request]) },
  }
  const previous = {
    window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
  }
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { browserShell: { projectGit } } })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {
    visibilityState: 'visible', addEventListener() {}, removeEventListener() {},
  } })
  t.after(() => {
    for (const [key, descriptor] of Object.entries(previous)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  })

  const api = makeBrowserShellPrewarmApi()
  assert.ok(api)
  const release = acquireProjectGitDiffPrewarm('/project/prewarm-contract', api)
  await new Promise(resolve => setTimeout(resolve, 0))

  assert.equal(calls.length, 1)
  const [kind, request] = calls[0] as [string, { requestId: string }]
  assert.equal(kind, 'enumerate')
  assert.match(request.requestId, /^project-git-prewarm-/)
  assert.deepEqual(request, {
    projectPath: '/project/prewarm-contract', mode: 'branch', requestId: request.requestId, includeHunkStats: false,
  })

  release()
  assert.deepEqual(calls.slice(1), [
    ['cancel', { requestId: request.requestId }],
    ['unwatch', { watchId: 'watch-1' }],
  ])
})

test('default IDE settings menu has packaged editor icons', () => {
  const iconsDir = join(process.cwd(), 'assets/settings/editor-icons')
  for (const iconName of [
    'cursor.svg',
    'vscode.svg',
    'vscode-insiders.svg',
    'zed.png',
    'windsurf.svg',
    'sublime.svg',
    'xcode.svg',
    'intellij.svg',
    'webstorm.svg',
    'pycharm.svg',
    'terminal.png',
    'finder.png',
  ]) {
    assert.equal(existsSync(join(iconsDir, iconName)), true, `${iconName} should exist`)
  }
})
