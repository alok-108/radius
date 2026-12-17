import assert from 'node:assert/strict'
import test from 'node:test'

import { resolveChatReviewDiffTarget } from '../../src/shared/chat/review-diff-target.ts'
import {
  MAX_SPLIT_URL_LENGTH,
  buildRadiusCoreProjectGitDiffPageUrl,
  parseProjectGitDiffPageUrl,
} from '../../src/shared/internal-pages/urls.ts'

test('review diff navigation fits the split URL limit after URL encoding', () => {
  const review = {
    projectPath: '/repo/app',
    initialFilePath: 'src/index.ts',
    conversationId: 'conversation-1',
    turnId: 'turn-1',
    turnIndex: 4,
    turnFiles: [{
      path: 'src/index.ts',
      additions: 1,
      deletions: 0,
      diffContent: `@@ -0,0 +1 @@\n+${'λ'.repeat(4_000)}\n`,
    }],
  }

  const url = buildRadiusCoreProjectGitDiffPageUrl(review)
  assert.ok(url.length <= MAX_SPLIT_URL_LENGTH, `Review URL is ${url.length} characters`)
  const payload = parseProjectGitDiffPageUrl(url)
  assert.equal(payload?.projectPath, review.projectPath)
  assert.equal(payload?.initialFilePath, review.initialFilePath)
  assert.equal(payload?.conversationId, review.conversationId)
  assert.equal(payload?.turnId, review.turnId)
  assert.equal(payload?.turnIndex, review.turnIndex)
  assert.equal(payload?.turnFiles, undefined)
})

test('review diff target falls back to an attached diffs tab URL', () => {
  assert.deepEqual(
    resolveChatReviewDiffTarget({
      identity: {
        projectPath: null,
        projectLabel: null,
        cwdPath: null,
      },
      currentBrowserTabUrl: 'radius://diffs/?projectPath=%2FUsers%2Fexample%2Fdemo&projectLabel=Demo',
    }),
    {
      projectPath: '/Users/example/demo',
      projectLabel: 'Demo',
      source: 'diff-url',
    },
  )
})

test('review diff target prefers explicit project identity and can fall back to workspace paths', () => {
  assert.deepEqual(
    resolveChatReviewDiffTarget({
      identity: {
        projectPath: '/Users/example/project',
        projectLabel: 'Project',
        cwdPath: '/Users/example/cwd',
        persistenceRootPath: 'browser-shell:scratch:profile:tab-1:conversation',
      },
      currentBrowserTabUrl: 'radius://diffs/?projectPath=%2FUsers%2Fexample%2Fdiff',
    }),
    {
      projectPath: '/Users/example/project',
      projectLabel: 'Project',
      source: 'projectPath',
    },
  )

  assert.deepEqual(
    resolveChatReviewDiffTarget({
      identity: {
        projectPath: null,
        projectLabel: 'Workspace',
        cwdPath: '/Users/example/cwd',
        persistenceRootPath: 'browser-shell:scratch:profile:tab-1:conversation',
      },
      currentBrowserTabUrl: 'https://example.com/',
    }),
    {
      projectPath: '/Users/example/cwd',
      projectLabel: 'Workspace',
      source: 'cwdPath',
    },
  )

  assert.deepEqual(
    resolveChatReviewDiffTarget({
      identity: {
        projectPath: null,
        projectLabel: null,
        cwdPath: null,
        workspaceRootPath: null,
        sourceProjectPath: null,
        persistenceRootPath: 'browser-shell:scratch:profile:tab-1:conversation',
      },
      currentBrowserTabUrl: 'https://example.com/',
    }),
    {
      projectPath: 'browser-shell:scratch:profile:tab-1:conversation',
      projectLabel: null,
      source: 'persistenceRootPath',
    },
  )
})
