import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import type { AgentEventItem, CanonicalRadiusAgentEvent } from '@inspector/chat-core'
import { collectChatFileChanges } from '../../packages/chat-ui/src/shells/ChatScrollableTranscript.jsx'
import { openChatTurnJournal } from '../src/main/lib/chat/chat-turn-journal.ts'
import { openAgentChatDatabase } from '../src/main/lib/chat/chat-sqlite.ts'
import {
  captureTurnWorktreeSnapshot,
  diffTurnWorktreeSnapshots,
  disposeTurnWorktreeSnapshot,
} from '../src/main/lib/chat/turn-worktree-snapshot.ts'
import {
  enumerateTurnDiff,
  readTurnDiffFiles,
  type TurnDiffDataSource,
} from '../src/main/lib/project-git/turn-diff.ts'

type AccuracyStatus = 'added' | 'modified' | 'deleted'

interface AccuracyFile {
  path: string
  kind: 'add' | 'modify' | 'delete'
  linesAdded: number
  linesRemoved: number
  patch?: string | null
  afterFullFileContent?: string
  beforeFullFileContent?: string
  newFile?: boolean
  isBinary?: boolean
}

interface AccuracySnapshot {
  scope: 'item' | 'turn'
  files: AccuracyFile[]
  complete?: boolean
  source?: 'canonical' | 'tool-completed'
}

interface ExpectedAccuracyFile {
  path: string
  status: AccuracyStatus
  additions: number
  deletions: number
}

interface AccuracyCase {
  name: string
  projectPath: string
  snapshots: AccuracySnapshot[]
  expected: ExpectedAccuracyFile[]
}

const CONVERSATION_ID = 'conversation-last-turn-accuracy'
const TURN_ID = 'turn-last-turn-accuracy'

function patchForFile(file: AccuracyFile): string | undefined {
  if (file.patch === null) return undefined
  if (typeof file.patch === 'string') return file.patch
  const path = file.path.replace(/^\/+/, '')
  const removed = Array.from({ length: file.linesRemoved }, (_, index) => `-old ${index + 1}`)
  const added = Array.from({ length: file.linesAdded }, (_, index) => `+new ${index + 1}`)
  const oldPath = file.kind === 'add' ? '/dev/null' : `a/${path}`
  const newPath = file.kind === 'delete' ? '/dev/null' : `b/${path}`
  return [
    `diff --git a/${path} b/${path}`,
    ...(file.kind === 'add' ? ['new file mode 100644'] : []),
    ...(file.kind === 'delete' ? ['deleted file mode 100644'] : []),
    `--- ${oldPath}`,
    `+++ ${newPath}`,
    `@@ -1,${file.linesRemoved} +1,${file.linesAdded} @@`,
    ...removed,
    ...added,
  ].join('\n')
}

function payloadFile(file: AccuracyFile): Record<string, unknown> {
  const patch = patchForFile(file)
  return {
    path: file.path,
    kind: file.kind,
    linesAdded: file.linesAdded,
    linesRemoved: file.linesRemoved,
    ...(patch ? { patch } : {}),
    ...(file.afterFullFileContent !== undefined ? { afterFullFileContent: file.afterFullFileContent } : {}),
    ...(file.beforeFullFileContent !== undefined ? { beforeFullFileContent: file.beforeFullFileContent } : {}),
    ...(file.newFile !== undefined ? { newFile: file.newFile } : {}),
    ...(file.isBinary !== undefined ? { isBinary: file.isBinary } : {}),
  }
}

function canonicalEvent(
  seq: number,
  kind: CanonicalRadiusAgentEvent['kind'],
  payload: Record<string, unknown>,
): CanonicalRadiusAgentEvent {
  return {
    protocol: 'radius.agent.event',
    version: 1,
    eventId: `${TURN_ID}:${seq}`,
    conversationId: CONVERSATION_ID,
    turnId: TURN_ID,
    seq,
    createdAt: seq,
    kind,
    source: 'codex',
    runId: 'run-last-turn-accuracy',
    payload,
  }
}

function eventsForCase(accuracyCase: AccuracyCase): CanonicalRadiusAgentEvent[] {
  const events: CanonicalRadiusAgentEvent[] = []
  let seq = 0
  accuracyCase.snapshots.forEach((snapshot, snapshotIndex) => {
    const toolId = `accuracy-tool-${snapshotIndex}`
    if (snapshot.source === 'tool-completed') {
      events.push(canonicalEvent(++seq, 'tool.completed', {
        projectPath: accuracyCase.projectPath,
        toolId,
        toolName: 'CodexApplyPatch',
        args: {},
        result: { success: { files: snapshot.files.map(payloadFile) } },
        tool: { kind: 'edit', protocol: 'native', isExploreLike: false },
      }))
      return
    }

    const snapshotPaths = snapshot.files.map((file) => file.path)
    if (snapshot.files.length === 0) {
      events.push(canonicalEvent(++seq, 'file.patch.updated', {
        projectPath: accuracyCase.projectPath,
        toolId,
        snapshotScope: snapshot.scope,
        snapshotPaths,
        snapshotComplete: snapshot.complete === true,
        snapshotCleared: true,
      }))
      return
    }

    for (const file of snapshot.files) {
      events.push(canonicalEvent(++seq, 'file.patch.updated', {
        projectPath: accuracyCase.projectPath,
        toolId,
        snapshotScope: snapshot.scope,
        snapshotPaths,
        snapshotComplete: snapshot.complete === true,
        file: payloadFile(file),
      }))
    }
  })
  return events
}

function cardItemsForCase(accuracyCase: AccuracyCase): AgentEventItem[] {
  return accuracyCase.snapshots.map((snapshot, index) => ({
    kind: 'tool',
    key: `accuracy-tool-${index}`,
    runId: 'run-last-turn-accuracy',
    callId: `accuracy-tool-${index}`,
    label: 'Edited files',
    status: 'completed',
    toolName: snapshot.scope === 'turn' ? 'TurnWorktreeDiff' : 'CodexApplyPatch',
    tool: { kind: 'edit', protocol: 'native', isExploreLike: false },
    payload: {
      projectPath: accuracyCase.projectPath,
      args: {},
      result: {
        success: {
          snapshotScope: snapshot.scope,
          snapshotComplete: snapshot.complete === true,
          files: snapshot.files.map(payloadFile),
        },
      },
    },
  })) as AgentEventItem[]
}

function sortedFiles<T extends { path: string }>(files: T[]): T[] {
  return files.slice().sort((left, right) => left.path.localeCompare(right.path))
}

function totals(files: Array<{ additions: number; deletions: number }>): { additions: number; deletions: number } {
  return files.reduce((result, file) => ({
    additions: result.additions + file.additions,
    deletions: result.deletions + file.deletions,
  }), { additions: 0, deletions: 0 })
}

async function assertLastTurnAccuracy(accuracyCase: AccuracyCase): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'radius-last-turn-accuracy-'))
  try {
    const db = openAgentChatDatabase({ dbPath: join(dir, 'agent-chat.sqlite') })
    const journal = openChatTurnJournal({ db, blobDir: join(dir, 'chat-blobs') })
    journal.createTurn({
      id: TURN_ID,
      conversationId: CONVERSATION_ID,
      requestId: 'request-last-turn-accuracy',
      status: 'running',
      model: 'openai-codex/gpt-5.5',
      activeTurnIndex: 0,
      createdAt: 1,
    })
    journal.appendEvents(eventsForCase(accuracyCase))
    journal.completeTurn(TURN_ID, 'completed')

    // Reopen through the same SQLite database so this assertion covers the
    // persisted/backfilled representation used after app or chat reload.
    const reloaded = openChatTurnJournal({ db, blobDir: join(dir, 'chat-blobs') })
    const source: TurnDiffDataSource = {
      getConversationIdForTurn: (turnId) => reloaded.getTurnConversationId(turnId),
      getFileChangesForTurn: (turnId, projectPath) => reloaded.getFileChangesForTurn(turnId, projectPath),
    }

    const expected = sortedFiles(accuracyCase.expected)
    const persisted = sortedFiles(reloaded.getFileChangesForTurn(TURN_ID, accuracyCase.projectPath).map((file) => ({
      path: file.path,
      status: file.status,
      additions: file.additions,
      deletions: file.deletions,
    })))
    assert.deepEqual(persisted, expected, `${accuracyCase.name}: SQLite projection`)

    const panel = await enumerateTurnDiff(accuracyCase.projectPath, CONVERSATION_ID, TURN_ID, source)
    assert.equal(panel.success, true, `${accuracyCase.name}: Last-turn enumeration`)
    if (!panel.success) return

    // The file list from patch-free summaries must match the content path
    // exactly (revisions and byte counts included), with or without the
    // stored hashes an older build would not have written.
    const summarySource: TurnDiffDataSource = {
      getConversationIdForTurn: source.getConversationIdForTurn,
      getFileChangesForTurn: () => assert.fail(`${accuracyCase.name}: summaries must not read patch text`),
      getFileChangeSummariesForTurn: (turnId, projectPath) => reloaded.getFileChangeSummariesForTurn(turnId, projectPath),
    }
    if (!(reloaded.getFileChangeSummariesForTurn(TURN_ID, accuracyCase.projectPath).some((file) => file.hasDisplayDiff
      && file.patchBytes === null))) {
      assert.deepEqual(
        await enumerateTurnDiff(accuracyCase.projectPath, CONVERSATION_ID, TURN_ID, summarySource),
        panel,
        `${accuracyCase.name}: summary enumeration`,
      )
    }
    db.prepare('UPDATE turn_file_changes SET content_hash = NULL WHERE turn_id = ?').run(TURN_ID)
    assert.deepEqual(
      await enumerateTurnDiff(accuracyCase.projectPath, CONVERSATION_ID, TURN_ID, {
        ...summarySource,
        getFileChangesForTurn: source.getFileChangesForTurn,
      }),
      panel,
      `${accuracyCase.name}: summary enumeration without stored hashes`,
    )
    const panelFiles = sortedFiles(panel.files.map((file) => ({
      path: file.path,
      status: file.status,
      additions: file.additions,
      deletions: file.deletions,
    })))
    assert.deepEqual(panelFiles, expected, `${accuracyCase.name}: Last-turn panel`)

    const cardFiles = sortedFiles(collectChatFileChanges(cardItemsForCase(accuracyCase)).map((file) => ({
      path: file.path,
      additions: file.additions,
      deletions: file.deletions,
    })))
    const expectedCardFiles = expected.map(({ path, additions, deletions }) => ({ path, additions, deletions }))
    assert.deepEqual(cardFiles, expectedCardFiles, `${accuracyCase.name}: chat card`)
    assert.deepEqual(totals(panelFiles), totals(expected), `${accuracyCase.name}: panel totals`)
    assert.deepEqual(totals(cardFiles), totals(expected), `${accuracyCase.name}: card totals`)

    const bodies = await readTurnDiffFiles(
      accuracyCase.projectPath,
      CONVERSATION_ID,
      TURN_ID,
      panel.files.map((file) => ({
        path: file.path,
        mode: 'branch' as const,
        baseBlobOid: null,
        currentBlobOid: null,
      })),
      source,
    )
    assert.equal(bodies.success, true, `${accuracyCase.name}: Last-turn bodies`)
    for (const file of bodies.files) {
      assert.equal(file.success, true, `${accuracyCase.name}: body for ${file.path}`)
      if (file.success) assert.ok(file.patch || file.isBinary, `${accuracyCase.name}: patch for ${file.path}`)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const ACCURACY_CASES: AccuracyCase[] = [
  {
    name: 'later cumulative snapshots replace prior paths and totals',
    projectPath: '/tmp/work',
    snapshots: [
      {
        scope: 'turn',
        files: [
          { path: 'src/app.ts', kind: 'modify', linesAdded: 1, linesRemoved: 1 },
          { path: 'src/reverted.ts', kind: 'modify', linesAdded: 4, linesRemoved: 0 },
        ],
      },
      {
        scope: 'turn',
        complete: true,
        files: [
          { path: 'src/app.ts', kind: 'modify', linesAdded: 2, linesRemoved: 1 },
          { path: 'src/final.ts', kind: 'add', linesAdded: 3, linesRemoved: 0 },
        ],
      },
    ],
    expected: [
      { path: 'src/app.ts', status: 'modified', additions: 2, deletions: 1 },
      { path: 'src/final.ts', status: 'added', additions: 3, deletions: 0 },
    ],
  },
  {
    name: 'an empty complete snapshot clears transient edits',
    projectPath: '/tmp/work',
    snapshots: [
      {
        scope: 'item',
        files: [{ path: 'src/transient.ts', kind: 'modify', linesAdded: 8, linesRemoved: 2 }],
      },
      { scope: 'turn', complete: true, files: [] },
    ],
    expected: [],
  },
  {
    name: 'the final authoritative snapshot replaces item-level evidence',
    projectPath: '/tmp/work',
    snapshots: [
      {
        scope: 'item',
        files: [{ path: 'src/stale.ts', kind: 'modify', linesAdded: 20, linesRemoved: 10 }],
      },
      {
        scope: 'turn',
        complete: true,
        files: [{ path: 'src/final.ts', kind: 'modify', linesAdded: 2, linesRemoved: 3 }],
      },
    ],
    expected: [{ path: 'src/final.ts', status: 'modified', additions: 2, deletions: 3 }],
  },
  {
    name: 'absolute paths outside the project never enter Last turn',
    projectPath: '/tmp/work',
    snapshots: [{
      scope: 'turn',
      complete: true,
      files: [
        { path: '/tmp/work/src/inside.ts', kind: 'modify', linesAdded: 2, linesRemoved: 1 },
        { path: '/Users/test/.agents/skills/ATTEMPTS.md', kind: 'modify', linesAdded: 32, linesRemoved: 0 },
        { path: 'src/relative.ts', kind: 'add', linesAdded: 1, linesRemoved: 0 },
      ],
    }],
    expected: [
      { path: 'src/inside.ts', status: 'modified', additions: 2, deletions: 1 },
      { path: 'src/relative.ts', status: 'added', additions: 1, deletions: 0 },
    ],
  },
  {
    name: 'multi-file completed tools enforce project containment',
    projectPath: '/tmp/work',
    snapshots: [{
      scope: 'item',
      source: 'tool-completed',
      files: [
        { path: '/tmp/work/src/inside.ts', kind: 'modify', linesAdded: 1, linesRemoved: 1 },
        { path: '/tmp/disposable/outside.ts', kind: 'add', linesAdded: 50, linesRemoved: 0 },
      ],
    }],
    expected: [{ path: 'src/inside.ts', status: 'modified', additions: 1, deletions: 1 }],
  },
  {
    name: 'newFile overrides a legacy generic modify classification',
    projectPath: '/tmp/work',
    snapshots: [{
      scope: 'item',
      files: [{
        path: '/tmp/work/new.md',
        kind: 'modify',
        newFile: true,
        afterFullFileContent: '# New\n\nCreated.\n',
        patch: null,
        linesAdded: 3,
        linesRemoved: 0,
      }],
    }],
    expected: [{ path: 'new.md', status: 'added', additions: 3, deletions: 0 }],
  },
]

for (const accuracyCase of ACCURACY_CASES) {
  test(`Last-turn accuracy: ${accuracyCase.name}`, async () => {
    await assertLastTurnAccuracy(accuracyCase)
  })
}

test('Last-turn accuracy: persisted earlier turns remain pinned after a newer turn completes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'radius-last-turn-pinning-'))
  try {
    const projectPath = '/tmp/work'
    const db = openAgentChatDatabase({ dbPath: join(dir, 'agent-chat.sqlite') })
    const journal = openChatTurnJournal({ db, blobDir: join(dir, 'chat-blobs') })
    const turns = [
      {
        id: 'turn-pinned-1',
        index: 0,
        file: { path: 'src/first.ts', kind: 'modify' as const, linesAdded: 2, linesRemoved: 1 },
      },
      {
        id: 'turn-pinned-2',
        index: 1,
        file: { path: 'src/second.ts', kind: 'add' as const, linesAdded: 4, linesRemoved: 0 },
      },
    ]

    for (const turn of turns) {
      journal.createTurn({
        id: turn.id,
        conversationId: CONVERSATION_ID,
        requestId: `request-${turn.index}`,
        status: 'running',
        model: 'openai-codex/gpt-5.5',
        activeTurnIndex: turn.index,
        createdAt: turn.index + 1,
      })
      journal.appendEvents([{
        ...canonicalEvent(1, 'file.patch.updated', {
          projectPath,
          toolId: `turn-worktree:${turn.id}`,
          snapshotScope: 'turn',
          snapshotPaths: [turn.file.path],
          snapshotComplete: true,
          file: payloadFile(turn.file),
        }),
        eventId: `${turn.id}:1`,
        turnId: turn.id,
      }])
      journal.completeTurn(turn.id, 'completed')
    }

    const reloaded = openChatTurnJournal({ db, blobDir: join(dir, 'chat-blobs') })
    const source: TurnDiffDataSource = {
      getConversationIdForTurn: (turnId) => reloaded.getTurnConversationId(turnId),
      getFileChangesForTurn: (turnId, requestedProjectPath) =>
        reloaded.getFileChangesForTurn(turnId, requestedProjectPath),
    }
    const first = await enumerateTurnDiff(projectPath, CONVERSATION_ID, turns[0].id, source)
    const second = await enumerateTurnDiff(projectPath, CONVERSATION_ID, turns[1].id, source)
    assert.equal(first.success, true)
    assert.equal(second.success, true)
    if (!first.success || !second.success) return
    assert.deepEqual(first.files.map(({ path, additions, deletions }) => ({ path, additions, deletions })), [
      { path: 'src/first.ts', additions: 2, deletions: 1 },
    ])
    assert.deepEqual(second.files.map(({ path, additions, deletions }) => ({ path, additions, deletions })), [
      { path: 'src/second.ts', additions: 4, deletions: 0 },
    ])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

function git(dir: string, args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim()
}

test('Last-turn accuracy: committed changes flow from native Git snapshots through card, SQLite, and panel', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'radius-last-turn-committed-'))
  let before: Awaited<ReturnType<typeof captureTurnWorktreeSnapshot>> = null
  let after: Awaited<ReturnType<typeof captureTurnWorktreeSnapshot>> = null
  try {
    git(repo, ['init', '-q'])
    git(repo, ['config', 'user.email', 'test@example.com'])
    git(repo, ['config', 'user.name', 'Test'])
    await writeFile(join(repo, 'tracked.txt'), 'old\n')
    git(repo, ['add', 'tracked.txt'])
    git(repo, ['commit', '-qm', 'initial'])

    before = await captureTurnWorktreeSnapshot(repo)
    assert.ok(before)
    await writeFile(join(repo, 'tracked.txt'), 'new\nextra\n')
    await writeFile(join(repo, 'added.txt'), 'added\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-qm', 'turn commit'])
    after = await captureTurnWorktreeSnapshot(repo)
    assert.ok(after)

    const snapshot = await diffTurnWorktreeSnapshots(before, after)
    assert.equal(snapshot.complete, true)
    await assertLastTurnAccuracy({
      name: 'committed native Git snapshot',
      projectPath: repo,
      snapshots: [{
        scope: 'turn',
        complete: true,
        files: snapshot.changes.map((change) => ({
          path: change.path,
          kind: change.kind,
          linesAdded: change.linesAdded,
          linesRemoved: change.linesRemoved,
          patch: change.patch,
          isBinary: change.isBinary,
        })),
      }],
      expected: [
        { path: 'added.txt', status: 'added', additions: 1, deletions: 0 },
        { path: 'tracked.txt', status: 'modified', additions: 2, deletions: 1 },
      ],
    })
  } finally {
    await Promise.all([
      before ? disposeTurnWorktreeSnapshot(before) : Promise.resolve(),
      after ? disposeTurnWorktreeSnapshot(after) : Promise.resolve(),
    ])
    await rm(repo, { recursive: true, force: true })
  }
})
