import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { CodexSubagentStore } from '../src/main/lib/codex/subagent-store.ts'

import type { CanonicalRadiusAgentEvent, RadiusAgentEventKind } from '@inspector/chat-core'
import {
  openChatTurnJournal,
  type ChatTurnJournal,
} from '../src/main/lib/chat/chat-turn-journal.ts'
import {
  openAgentChatDatabase,
  type AgentChatDatabase,
} from '../src/main/lib/chat/chat-sqlite.ts'
import {
  CHAT_TURN_VIEWPORT_PROJECTION_SCHEMA_VERSION,
  parseChatTurnViewportProjection,
  projectChatTurnForViewport,
} from '../src/main/lib/chat/chat-turn-viewport-projection.ts'

function event(seq: number, kind: RadiusAgentEventKind, payload: Record<string, unknown> = {}): CanonicalRadiusAgentEvent {
  return {
    protocol: 'radius.agent.event' as const,
    version: 1 as const,
    eventId: `turn-1:${seq}`,
    conversationId: 'conversation-1',
    turnId: 'turn-1',
    seq,
    createdAt: seq,
    kind,
    source: 'pi' as const,
    runId: 'run-1',
    payload,
  }
}

async function withJournal(
  run: (journal: ChatTurnJournal, db: AgentChatDatabase, dir: string) => void | Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'radius-chat-journal-'))
  try {
    const db = openAgentChatDatabase({ dbPath: join(dir, 'agent-chat.sqlite') })
    await run(openChatTurnJournal({ db, blobDir: join(dir, 'chat-blobs') }), db, dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('replacing a parent turn removes its captured subagent history', async () => {
  await withJournal((journal, _db, dir) => {
    const store = new CodexSubagentStore(join(dir, 'codex-subagents'))
    journal.createTurn({ id: 'parent-turn', conversationId: 'chat', requestId: 'parent-request',
      status: 'completed', model: 'codex-bridge/gpt-6-astra', activeTurnIndex: 0, createdAt: 1 })
    store.write('chat', 'parent-request', { threadId: 'child', name: 'Child', agentPath: '/root/child',
      status: 'completed', updatedAt: 1, runs: [] })
    journal.createTurn({ id: 'replacement', conversationId: 'chat', requestId: 'replacement-request',
      status: 'running', model: 'codex-bridge/gpt-6-astra', activeTurnIndex: 0, replaceFromTurnIndex: 0, createdAt: 2 })
    assert.deepEqual(store.read('chat').agents, [])
    assert.equal(store.read('chat', 'child').detail, undefined)
    store.write('chat', 'parent-request', { threadId: 'late-child', name: 'Late child', agentPath: '/root/late',
      status: 'completed', updatedAt: 3, runs: [] })
    assert.deepEqual(store.read('chat').agents, [], 'a worker finishing after journal pruning cannot recreate the capture')
  })
})

test('replacement uses journal receipts to block uncaptured removed children without blocking earlier history', async () => {
  await withJournal(async (journal, _db, dir) => {
    const store = new CodexSubagentStore(join(dir, 'codex-subagents'))
    journal.createTurn({ id: 'earlier', conversationId: 'chat', requestId: 'earlier-request',
      status: 'completed', model: 'codex-bridge/gpt-6-astra', activeTurnIndex: 0, createdAt: 1 })
    journal.createTurn({ id: 'later', conversationId: 'chat', requestId: 'later-request',
      status: 'completed', model: 'codex-bridge/gpt-6-astra', activeTurnIndex: 1, createdAt: 2 })
    journal.appendEvents([{ ...event(1, 'tool.completed', { toolName: 'CodexSubagentActivity', args: { agentThreadId: 'removed-child' } }),
      conversationId: 'chat', turnId: 'later', runId: 'later-request', source: 'codex-bridge' }])
    journal.createTurn({ id: 'replacement', conversationId: 'chat', requestId: 'replacement-request',
      status: 'running', model: 'codex-bridge/gpt-6-astra', activeTurnIndex: 1, replaceFromTurnIndex: 1, createdAt: 3 })
    const removed = await store.readWithFallback('chat', 'removed-child', async () => { assert.fail('Pruned native child must not be read') })
    assert.equal(removed.detail, undefined)
    const earlier = await store.readWithFallback('chat', 'earlier-child', async () => ({
      threadId: 'earlier-child', name: 'Earlier child', agentPath: '/root/earlier', status: 'completed', updatedAt: 1, runs: [],
    }))
    assert.equal(earlier.detail?.name, 'Earlier child')
  })
})

test('reload rejects projections written by the string-corrupting version 2 cap', async () => {
  await withJournal((journal) => {
    journal.createTurn({
      id: 'turn-1', conversationId: 'conversation-1', requestId: 'request-1',
      status: 'running', model: 'openai-codex/gpt-5.5', activeTurnIndex: 0, createdAt: 1,
    })
    const events = [event(1, 'turn.started'), event(2, 'turn.completed')]
    journal.appendEvents(events)
    journal.completeTurn('turn-1', 'completed')
    journal.storeViewportProjection('turn-1', 2, JSON.stringify({
      agentRuns: [{ runId: 'run-1', items: [{ kind: '', key: '' }] }],
      planProgress: [], renderManifest: { version: 2 }, retainedBytesEstimate: 100,
    }))

    assert.equal(journal.getStoredViewportProjection(
      'conversation-1', 0, CHAT_TURN_VIEWPORT_PROJECTION_SCHEMA_VERSION,
    ), null)
    assert.deepEqual(journal.getEventsAfter('turn-1', 0), events, 'the original journal can rebuild the projection')

    const rebuilt = projectChatTurnForViewport(0, journal.getEventsAfter('turn-1', 0))
    journal.storeViewportProjection('turn-1', CHAT_TURN_VIEWPORT_PROJECTION_SCHEMA_VERSION, JSON.stringify(rebuilt))
    const stored = journal.getStoredViewportProjection('conversation-1', 0, CHAT_TURN_VIEWPORT_PROJECTION_SCHEMA_VERSION)
    assert.ok(stored)
    assert.deepEqual(parseChatTurnViewportProjection(stored.projectionJson), JSON.parse(JSON.stringify(rebuilt)))
  })
})

test('chat turn journal appends, dedupes, and replays after seq', async () => {
  await withJournal((journal) => {
    journal.createTurn({
      id: 'turn-1',
      conversationId: 'conversation-1',
      requestId: 'request-1',
      status: 'running',
      model: 'openai-codex/gpt-5.5',
      activeTurnIndex: 0,
      createdAt: 1,
    })

    const first = event(1, 'turn.started')
    const second = event(2, 'message.delta', { text: 'hi' })

    journal.appendEvents([first, second, second])
    assert.deepEqual(journal.getEventsAfter('turn-1', 0).map((event) => event.seq), [1, 2])
    assert.deepEqual(journal.getEventsAfter('turn-1', 1).map((event) => event.seq), [2])
  })
})

test('a post-turn question resolution invalidates its cached projection and survives replay', async () => {
  await withJournal((journal) => {
    journal.createTurn({
      id: 'turn-1', conversationId: 'conversation-1', requestId: 'request-1',
      status: 'running', model: 'codex-bridge/gpt-6-astra', activeTurnIndex: 0, createdAt: 1,
    })
    journal.appendEvents([
      event(1, 'turn.started'),
      event(2, 'message.completed', {
        itemId: 'question-1', text: 'Which format?',
        asyncQuestions: [{ question: 'Which format?', header: 'Format', answerKey: '0', options: [{ label: 'Markdown' }] }],
      }),
      event(3, 'turn.completed'),
    ])
    journal.completeTurn('turn-1', 'completed')
    const initial = projectChatTurnForViewport(0, journal.getEventsAfter('turn-1', 0))
    journal.storeViewportProjection('turn-1', CHAT_TURN_VIEWPORT_PROJECTION_SCHEMA_VERSION, JSON.stringify(initial))
    assert.ok(journal.getStoredViewportProjection('conversation-1', 0, CHAT_TURN_VIEWPORT_PROJECTION_SCHEMA_VERSION))

    journal.appendEvents([event(4, 'question.resolved', { itemId: 'question-1', resolution: 'dismissed' })])
    journal.flushTurn('turn-1')
    assert.equal(journal.getStoredViewportProjection('conversation-1', 0, CHAT_TURN_VIEWPORT_PROJECTION_SCHEMA_VERSION), null)
    const restored = projectChatTurnForViewport(0, journal.getEventsAfter('turn-1', 0))
    const question = restored.agentRuns.flatMap((run) => run.items).find((item) => item.kind === 'assistant')
    assert.ok(question?.kind === 'assistant')
    assert.equal(question.asyncQuestions?.[0].question, 'Which format?')
    assert.equal(question.questionResolution, 'dismissed')
    journal.appendEvents([event(5, 'question.resolved', { itemId: 'question-1', resolution: 'answered' })])
    journal.flushTurn('turn-1')
    const answered = projectChatTurnForViewport(0, journal.getEventsAfter('turn-1', 0))
      .agentRuns.flatMap((run) => run.items).find((item) => item.kind === 'assistant')
    assert.equal(answered?.questionResolution, 'answered', 'an answer from the transcript replaces the earlier dismissal')
  })
})

test('chat turn journal exposes terminal end payloads', async () => {
  await withJournal((journal) => {
    journal.createTurn({
      id: 'turn-1',
      conversationId: 'conversation-1',
      requestId: 'request-1',
      status: 'running',
      model: 'openai-codex/gpt-5.5',
      activeTurnIndex: 0,
      createdAt: 1,
    })

    assert.equal(journal.getEndPayload('turn-1'), undefined)
    journal.completeTurn('turn-1', 'failed', 'boom')
    assert.deepEqual(journal.getEndPayload('turn-1'), {
      ok: false,
      reason: 'error',
      message: 'boom',
    })
  })
})

test('chat turn journal includes cancelled turn duration in terminal end payloads', async () => {
  await withJournal((journal) => {
    journal.createTurn({
      id: 'turn-1',
      conversationId: 'conversation-1',
      requestId: 'request-1',
      status: 'running',
      model: 'openai-codex/gpt-5.5',
      activeTurnIndex: 0,
      createdAt: 1_000,
    })

    journal.completeTurn('turn-1', 'cancelled', undefined, 273_000)

    assert.deepEqual(journal.getEndPayload('turn-1'), {
      ok: false,
      reason: 'aborted',
      message: undefined,
      durationMs: 272_000,
    })
  })
})

test('chat turn journal stores versioned viewport projections as disposable derived data', async () => {
  await withJournal((journal, db) => {
    journal.createTurn({
      id: 'turn-1',
      conversationId: 'conversation-1',
      requestId: 'request-1',
      status: 'running',
      model: 'openai-codex/gpt-5.5',
      activeTurnIndex: 0,
      createdAt: 1,
    })
    journal.appendEvents([event(1, 'turn.started')])
    journal.completeTurn('turn-1', 'completed', undefined, 2)

    const projectionJson = JSON.stringify({ schema: 'projection-v2' })
    journal.storeViewportProjection('turn-1', 2, projectionJson)

    assert.equal(
      journal.getStoredViewportProjection('conversation-1', 0, 1),
      null,
    )
    assert.deepEqual(
      journal.getStoredViewportProjection('conversation-1', 0, 2),
      {
        turn: {
          id: 'turn-1',
          conversationId: 'conversation-1',
          requestId: 'request-1',
          status: 'completed',
          model: 'openai-codex/gpt-5.5',
          activeTurnIndex: 0,
          createdAt: 1,
          completedAt: 2,
          error: undefined,
          end: { ok: true, reason: 'completed', message: undefined },
        },
        schemaVersion: 2,
        projectionJson,
      },
    )

    const eventCount = db.prepare('SELECT COUNT(*) AS count FROM events WHERE turn_id = ?')
      .get('turn-1') as { count: number }
    assert.equal(eventCount.count, 1)

    journal.appendEvents([event(2, 'message.completed', { itemId: 'late', text: 'late event' })])
    journal.flushAll()
    assert.equal(
      journal.getStoredViewportProjection('conversation-1', 0, 2),
      null,
      'a projection is invalidated when its canonical event tail changes',
    )
  })
})

test('chat turn journal hydrates conversation turns with canonical events', async () => {
  await withJournal((journal) => {
    journal.createTurn({
      id: 'turn-1',
      conversationId: 'conversation-1',
      requestId: 'request-1',
      status: 'running',
      model: 'openai-codex/gpt-5.5',
      activeTurnIndex: 0,
      createdAt: 1,
    })
    journal.createTurn({
      id: 'turn-2',
      conversationId: 'conversation-1',
      requestId: 'request-2',
      status: 'running',
      model: 'openai-codex/gpt-5.5',
      activeTurnIndex: 1,
      createdAt: 2,
    })

    journal.appendEvents([
      event(1, 'turn.started'),
      {
        ...event(1, 'turn.started'),
        eventId: 'turn-2:1',
        turnId: 'turn-2',
        runId: 'run-2',
        createdAt: 2,
      },
    ])
    journal.completeTurn('turn-2', 'completed')

    const turns = journal.getConversationTurns('conversation-1')
    assert.deepEqual(turns.map((turn) => turn.id), ['turn-1', 'turn-2'])
    assert.deepEqual(turns.map((turn) => turn.events.map((turnEvent) => turnEvent.turnId)), [
      ['turn-1'],
      ['turn-2'],
    ])
    assert.deepEqual(turns[1].end, {
      ok: true,
      reason: 'completed',
      message: undefined,
    })
  })
})

test('chat turn journal persists bounded events without raw Pi payload duplication', async () => {
  await withJournal((journal) => {
    journal.createTurn({
      id: 'turn-1',
      conversationId: 'conversation-1',
      requestId: 'request-1',
      status: 'running',
      model: 'openai-codex/gpt-5.5',
      activeTurnIndex: 0,
      createdAt: 1,
    })

    const fullContent = 'x'.repeat(240_000)
    const diff = [
      'diff --git a/Presentation.tsx b/Presentation.tsx',
      '--- a/Presentation.tsx',
      '+++ b/Presentation.tsx',
      '@@ -1,1 +1,1 @@',
      '-old',
      '+new',
    ].join('\n')
    const toolEvent: CanonicalRadiusAgentEvent = {
      ...event(1, 'tool.completed', {
        toolName: 'edit',
        result: {
          success: {
            path: 'Presentation.tsx',
            linesAdded: 1,
            linesRemoved: 1,
            details: {
              diff,
              beforeFullFileContent: fullContent,
              afterFullFileContent: fullContent,
            },
          },
        },
      }),
      parentId: 'tool-1',
      raw: {
        type: 'tool_execution_end',
        result: {
          success: {
            details: {
              diff,
              beforeFullFileContent: fullContent,
              afterFullFileContent: fullContent,
            },
          },
        },
      },
    }

    journal.appendEvents([toolEvent])
    journal.flushAll()

    const [persisted] = journal.getEventsAfter('turn-1', 0)
    assert.equal('raw' in persisted, false)
    const result = persisted.payload.result as { success: { details: Record<string, unknown> } }
    assert.equal(result.success.details.diff, diff)
    assert.deepEqual(result.success.details.beforeFullFileContent, {
      omitted: true,
      reason: 'full file content omitted from chat journal because a diff is available',
      originalLength: fullContent.length,
    })
    assert.deepEqual(result.success.details.afterFullFileContent, {
      omitted: true,
      reason: 'full file content omitted from chat journal because a diff is available',
      originalLength: fullContent.length,
    })
  })
})

test('chat turn journal indexes turn file changes from canonical patch events', async () => {
  await withJournal((journal) => {
    journal.createTurn({
      id: 'turn-1',
      conversationId: 'conversation-1',
      requestId: 'request-1',
      status: 'running',
      model: 'openai-codex/gpt-5.5',
      activeTurnIndex: 0,
      createdAt: 1,
    })

    const patch = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1 +1 @@',
      '-old',
      '+new',
    ].join('\n')

    journal.appendEvents([
      event(1, 'file.patch.updated', {
        projectPath: '/tmp/work',
        toolId: 'tool-1',
        file: {
          path: 'src/app.ts',
          kind: 'modified',
          additions: 1,
          deletions: 1,
          patch,
          displayDiff: '-1 old\n+1 new',
          firstChangedLine: 1,
        },
      }),
    ])

    assert.deepEqual(journal.getFileChangesForTurn('turn-1', '/tmp/other'), [])
    assert.deepEqual(journal.getFileChangesForTurn('turn-1', '/tmp/work'), [
      {
        turnId: 'turn-1',
        seq: 1,
        eventId: 'turn-1:1',
        runId: 'run-1',
        projectPath: '/tmp/work',
        toolId: 'tool-1',
        path: 'src/app.ts',
        status: 'modified',
        additions: 1,
        deletions: 1,
        patch,
        displayDiff: '-1 old\n+1 new',
        firstChangedLine: 1,
        snapshotScope: 'item',
        isBinary: false,
        createdAt: 1,
      },
    ])
  })
})

test('chat turn journal replaces cumulative turn snapshots and preserves the latest snapshot after reload', async () => {
  await withJournal((journal, db) => {
    journal.createTurn({
      id: 'turn-1',
      conversationId: 'conversation-1',
      requestId: 'request-1',
      status: 'running',
      model: 'openai-codex/gpt-5.5',
      activeTurnIndex: 0,
      createdAt: 1,
    })

    const firstPatch = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1 +1,2 @@',
      ' old',
      '+first',
    ].join('\n')
    const finalPatch = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1 +1,3 @@',
      ' old',
      '+first',
      '+second',
    ].join('\n')

    journal.appendEvents([
      event(1, 'file.patch.updated', {
        projectPath: '/tmp/work',
        toolId: 'exec-1',
        snapshotScope: 'turn',
        snapshotPaths: ['src/app.ts'],
        file: {
          path: 'src/app.ts',
          kind: 'modify',
          linesAdded: 1,
          linesRemoved: 0,
          patch: firstPatch,
        },
      }),
      event(2, 'file.patch.updated', {
        projectPath: '/tmp/work',
        toolId: 'exec-2',
        snapshotScope: 'turn',
        snapshotPaths: ['src/app.ts'],
        file: {
          path: 'src/app.ts',
          kind: 'modify',
          linesAdded: 2,
          linesRemoved: 0,
          patch: finalPatch,
        },
      }),
    ])
    journal.completeTurn('turn-1', 'completed')

    const reloaded = openChatTurnJournal({ db })
    assert.deepEqual(reloaded.getFileChangesForTurn('turn-1', '/tmp/work').map((change) => ({
      seq: change.seq,
      toolId: change.toolId,
      path: change.path,
      additions: change.additions,
      deletions: change.deletions,
      patch: change.patch,
      snapshotScope: change.snapshotScope,
    })), [{
      seq: 2,
      toolId: 'exec-2',
      path: 'src/app.ts',
      additions: 2,
      deletions: 0,
      patch: finalPatch,
      snapshotScope: 'turn',
    }])
  })
})

test('chat turn journal removes paths omitted from a newer cumulative turn snapshot', async () => {
  await withJournal((journal) => {
    journal.createTurn({
      id: 'turn-1',
      conversationId: 'conversation-1',
      requestId: 'request-1',
      status: 'running',
      model: 'openai-codex/gpt-5.5',
      activeTurnIndex: 0,
      createdAt: 1,
    })

    const snapshotPaths = ['src/app.ts', 'src/reverted.ts']
    journal.appendEvents([
      event(1, 'file.patch.updated', {
        projectPath: '/tmp/work',
        toolId: 'exec-1',
        snapshotScope: 'turn',
        snapshotPaths,
        file: { path: 'src/app.ts', kind: 'modify', linesAdded: 1, linesRemoved: 0, patch: 'patch-a-1' },
      }),
      event(2, 'file.patch.updated', {
        projectPath: '/tmp/work',
        toolId: 'exec-1',
        snapshotScope: 'turn',
        snapshotPaths,
        file: { path: 'src/reverted.ts', kind: 'modify', linesAdded: 1, linesRemoved: 0, patch: 'patch-b-1' },
      }),
      event(3, 'file.patch.updated', {
        projectPath: '/tmp/work',
        toolId: 'exec-2',
        snapshotScope: 'turn',
        snapshotPaths: ['src/app.ts'],
        file: { path: 'src/app.ts', kind: 'modify', linesAdded: 2, linesRemoved: 0, patch: 'patch-a-2' },
      }),
    ])

    assert.deepEqual(journal.getFileChangesForTurn('turn-1', '/tmp/work').map((change) => ({
      path: change.path,
      additions: change.additions,
      snapshotScope: change.snapshotScope,
    })), [{ path: 'src/app.ts', additions: 2, snapshotScope: 'turn' }])

    journal.appendEvents([
      event(4, 'file.patch.updated', {
        projectPath: '/tmp/work',
        toolId: 'exec-3',
        snapshotScope: 'turn',
        snapshotPaths: [],
        snapshotComplete: true,
        snapshotCleared: true,
      }),
    ])
    assert.deepEqual(journal.getFileChangesForTurn('turn-1', '/tmp/work'), [])
  })
})

test('chat turn journal complete final snapshot replaces item records and can represent a reverted turn', async () => {
  await withJournal((journal) => {
    journal.createTurn({
      id: 'turn-1',
      conversationId: 'conversation-1',
      requestId: 'request-1',
      status: 'running',
      model: 'openai/gpt-5.6-sol',
      activeTurnIndex: 0,
      createdAt: 1,
    })

    journal.appendEvents([
      event(1, 'file.patch.updated', {
        projectPath: '/tmp/work',
        toolId: 'write-1',
        snapshotScope: 'item',
        snapshotPaths: ['src/transient.ts'],
        file: {
          path: 'src/transient.ts',
          kind: 'modify',
          linesAdded: 1,
          linesRemoved: 0,
          patch: 'transient-patch',
        },
      }),
      event(2, 'file.patch.updated', {
        projectPath: '/tmp/work',
        toolId: 'turn-worktree:turn-1',
        snapshotScope: 'turn',
        snapshotPaths: ['src/final.ts'],
        snapshotComplete: true,
        file: {
          path: 'src/final.ts',
          kind: 'modify',
          linesAdded: 2,
          linesRemoved: 1,
          patch: 'final-patch',
        },
      }),
    ])

    assert.deepEqual(journal.getFileChangesForTurn('turn-1', '/tmp/work').map((change) => ({
      path: change.path,
      snapshotScope: change.snapshotScope,
    })), [{ path: 'src/final.ts', snapshotScope: 'turn' }])

    journal.appendEvents([
      event(3, 'file.patch.updated', {
        projectPath: '/tmp/work',
        toolId: 'turn-worktree:turn-1',
        snapshotScope: 'turn',
        snapshotPaths: [],
        snapshotComplete: true,
        snapshotCleared: true,
      }),
    ])
    assert.deepEqual(journal.getFileChangesForTurn('turn-1', '/tmp/work'), [])
  })
})

test('chat turn journal normalizes absolute canonical paths and patch headers to the project', async () => {
  await withJournal((journal) => {
    journal.createTurn({
      id: 'turn-1',
      conversationId: 'conversation-1',
      requestId: 'request-1',
      status: 'running',
      model: 'openai-codex/gpt-5.5',
      activeTurnIndex: 0,
      createdAt: 1,
    })

    journal.appendEvents([
      event(1, 'file.patch.updated', {
        projectPath: '/tmp/work',
        toolId: 'tool-1',
        file: {
          path: '/tmp/work/test.md',
          kind: 'delete',
          linesAdded: 0,
          linesRemoved: 1,
          patch: [
            'diff --git a/tmp/work/test.md b/tmp/work/test.md',
            'deleted file mode 100644',
            '--- a/tmp/work/test.md',
            '+++ /dev/null',
            '@@ -1 +0,0 @@',
            '-# Test',
          ].join('\n'),
        },
      }),
    ])

    const [change] = journal.getFileChangesForTurn('turn-1', '/tmp/work')
    assert.ok(change)
    assert.equal(change.path, 'test.md')
    assert.equal(change.status, 'deleted')
    assert.match(String(change.patch), /^diff --git a\/test\.md b\/test\.md/m)
    assert.match(String(change.patch), /^--- a\/test\.md$/m)
    assert.doesNotMatch(String(change.patch), /tmp\/work\/test\.md/)
  })
})

test('chat turn journal rejects absolute canonical paths outside the declared project', async () => {
  await withJournal((journal) => {
    journal.createTurn({
      id: 'turn-1',
      conversationId: 'conversation-1',
      requestId: 'request-1',
      status: 'running',
      model: 'openai-codex/gpt-5.5',
      activeTurnIndex: 0,
      createdAt: 1,
    })

    journal.appendEvents([
      event(1, 'file.patch.updated', {
        projectPath: '/tmp/work',
        toolId: 'tool-1',
        file: {
          path: '/Users/test/.agents/skills/ATTEMPTS.md',
          kind: 'modify',
          linesAdded: 3,
          linesRemoved: 1,
          patch: '@@ -1 +1,3 @@',
        },
      }),
      event(2, 'file.patch.updated', {
        projectPath: '/tmp/work',
        toolId: 'tool-1',
        file: {
          path: '/tmp/work/src/inside.ts',
          kind: 'modify',
          linesAdded: 2,
          linesRemoved: 0,
          patch: '@@ -0,0 +1,2 @@',
        },
      }),
    ])

    assert.deepEqual(journal.getFileChangesForTurn('turn-1', '/tmp/work').map((change) => change.path), [
      'src/inside.ts',
    ])
  })
})

test('chat turn journal rejects completed-tool file patches outside the declared project', async () => {
  await withJournal((journal) => {
    journal.createTurn({
      id: 'turn-1',
      conversationId: 'conversation-1',
      requestId: 'request-1',
      status: 'running',
      model: 'openai-codex/gpt-5.5',
      activeTurnIndex: 0,
      createdAt: 1,
    })

    journal.appendEvents([
      event(1, 'tool.completed', {
        projectPath: '/tmp/work',
        toolId: 'tool-1',
        toolName: 'CodexApplyPatch',
        label: 'Applying patch',
        args: {},
        result: {
          success: {
            path: '2 files',
            files: [
              {
                path: '/Users/test/.agents/skills/ATTEMPTS.md',
                kind: 'modify',
                patch: '@@ -1 +1,3 @@\n-old\n+new\n+lines',
                linesAdded: 2,
                linesRemoved: 1,
              },
              {
                path: '/tmp/work/src/inside.ts',
                kind: 'modify',
                patch: '@@ -1 +1 @@\n-old\n+new',
                linesAdded: 1,
                linesRemoved: 1,
              },
            ],
          },
        },
        tool: { kind: 'edit', protocol: 'native', isExploreLike: false },
      }),
    ])

    assert.deepEqual(journal.getFileChangesForTurn('turn-1', '/tmp/work').map((change) => ({
      path: change.path,
      additions: change.additions,
      deletions: change.deletions,
    })), [{ path: 'src/inside.ts', additions: 1, deletions: 1 }])
  })
})

test('chat turn journal backfills full-content new-file events without a patch', async () => {
  await withJournal((journal, db) => {
    journal.createTurn({
      id: 'turn-1',
      conversationId: 'conversation-1',
      requestId: 'request-1',
      status: 'running',
      model: 'openai-codex/gpt-5.5',
      activeTurnIndex: 0,
      createdAt: 1,
    })

    journal.appendEvents([
      event(1, 'tool.completed', {
        toolId: 'tool-1',
        toolName: 'CodexApplyPatch',
        label: 'Applying patch',
        args: { path: '/tmp/work/test.md' },
        result: {
          success: {
            path: '/tmp/work/test.md',
            kind: 'modify',
            afterFullFileContent: '# Test Markdown File\n\nCreated by Codex.\n',
            linesAdded: 3,
            linesRemoved: 0,
            newFile: true,
          },
        },
        tool: { kind: 'edit', protocol: 'native', isExploreLike: false },
      }),
      event(2, 'file.patch.updated', {
        projectPath: '/tmp/work',
        toolId: 'tool-1',
        file: {
          path: '/tmp/work/test.md',
          kind: 'modify',
          afterFullFileContent: '# Test Markdown File\n\nCreated by Codex.\n',
          linesAdded: 3,
          linesRemoved: 0,
          newFile: true,
        },
      }),
    ])

    db.prepare(`
      INSERT INTO turn_file_changes (
        turn_id, seq, event_id, run_id, project_path, tool_id, path, status,
        additions, deletions, patch, display_diff, first_changed_line, is_binary, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'turn-1',
      2,
      'turn-1:2',
      'run-1',
      '/tmp/work',
      'tool-1',
      'tmp/work/test.md',
      'modified',
      3,
      0,
      null,
      null,
      null,
      0,
      2,
    )

    const changes = journal.getFileChangesForTurn('turn-1', '/tmp/work')
    assert.equal(changes.length, 1)
    const [change] = changes
    assert.ok(change)
    assert.equal(change.path, 'test.md')
    assert.equal(change.status, 'added')
    assert.equal(change.additions, 3)
    assert.equal(change.deletions, 0)
    assert.match(String(change.patch), /new file mode 100644/)
    assert.match(String(change.patch), /diff --git a\/test\.md b\/test\.md/)
    assert.match(String(change.patch), /\+# Test Markdown File/)
  })
})

test('chat turn journal indexes completed write tool patches for Last-turn diffs', async () => {
  await withJournal((journal) => {
    journal.createTurn({
      id: 'turn-1',
      conversationId: 'conversation-1',
      requestId: 'request-1',
      status: 'running',
      model: 'openai-codex/gpt-5.5',
      activeTurnIndex: 0,
      createdAt: 1,
    })

    const patch = [
      'diff --git a/src/write.ts b/src/write.ts',
      '--- a/src/write.ts',
      '+++ b/src/write.ts',
      '@@ -1,1 +1,1 @@',
      '-old',
      '+new',
    ].join('\n')

    journal.appendEvents([
      event(1, 'tool.completed', {
        projectPath: '/tmp/work',
        toolId: 'write-1',
        toolName: 'write',
        label: 'write',
        args: { path: 'src/write.ts' },
        result: {
          success: {
            path: 'src/write.ts',
            content: [{ type: 'text', text: 'Successfully wrote 4 bytes to src/write.ts' }],
            details: {
              path: 'src/write.ts',
              kind: 'modify',
              patch,
              diff: patch,
              linesAdded: 1,
              linesRemoved: 1,
              firstChangedLine: 1,
            },
          },
        },
        tool: { kind: 'write', protocol: 'native', isExploreLike: false },
      }),
    ])

    assert.deepEqual(journal.getFileChangesForTurn('turn-1', '/tmp/work'), [
      {
        turnId: 'turn-1',
        seq: 1,
        eventId: 'turn-1:1',
        runId: 'run-1',
        projectPath: '/tmp/work',
        toolId: 'write-1',
        path: 'src/write.ts',
        status: 'modified',
        additions: 1,
        deletions: 1,
        patch,
        displayDiff: null,
        firstChangedLine: 1,
        isBinary: false,
        createdAt: 1,
      },
    ])
  })
})

test('chat turn journal backfills turn file changes from persisted completed edit tools', async () => {
  await withJournal((journal) => {
    journal.createTurn({
      id: 'turn-1',
      conversationId: 'conversation-1',
      requestId: 'request-1',
      status: 'running',
      model: 'openai-codex/gpt-5.5',
      activeTurnIndex: 0,
      createdAt: 1,
    })

    const patch = [
      '--- src/renderer/features/agents/components/agent-send-button.tsx',
      '+++ src/renderer/features/agents/components/agent-send-button.tsx',
      '@@ -219,2 +219,2 @@',
      '-old',
      '+new',
    ].join('\n')

    journal.appendEvents([
      event(1, 'tool.completed', {
        toolId: 'tool-1',
        toolName: 'edit',
        label: 'edit',
        result: {
          success: {
            content: [{
              type: 'text',
              text: 'Successfully replaced 1 block(s) in src/renderer/features/agents/components/agent-send-button.tsx.',
            }],
            details: {
              diff: '-219 old\n+219 new',
              patch,
              firstChangedLine: 219,
            },
          },
        },
        tool: { kind: 'edit', protocol: 'native', isExploreLike: false },
        kind: 'edit',
        protocol: 'native',
      }),
    ])

    assert.deepEqual(journal.getFileChangesForTurn('turn-1', '/tmp/work'), [
      {
        turnId: 'turn-1',
        seq: 1,
        eventId: 'turn-1:1',
        runId: 'run-1',
        projectPath: null,
        toolId: 'tool-1',
        path: 'src/renderer/features/agents/components/agent-send-button.tsx',
        status: 'modified',
        additions: 1,
        deletions: 1,
        patch,
        displayDiff: '-219 old\n+219 new',
        firstChangedLine: 219,
        isBinary: false,
        createdAt: 1,
      },
    ])
  })
})

test('chat turn journal synthesizes a patch for Claude-style edits carrying only before/after snippets', async () => {
  await withJournal((journal) => {
    journal.createTurn({
      id: 'turn-1',
      conversationId: 'conversation-1',
      requestId: 'request-1',
      status: 'running',
      model: 'claude-code/claude-fable-5',
      activeTurnIndex: 0,
      createdAt: 1,
    })

    journal.appendEvents([
      event(1, 'tool.completed', {
        projectPath: '/tmp/work',
        toolId: 'edit-1',
        toolName: 'Edit',
        label: 'Edited file',
        kind: 'edit',
        args: { file_path: '/tmp/work/src/app.ts', old_string: 'old line', new_string: 'new line' },
        result: {
          success: {
            path: '/tmp/work/src/app.ts',
            beforeFullFileContent: 'old line',
            afterFullFileContent: 'new line',
            linesAdded: 1,
            linesRemoved: 1,
            firstChangedLine: 42,
          },
        },
        tool: { kind: 'edit', protocol: 'native', isExploreLike: false },
      }),
    ])

    const [record] = journal.getFileChangesForTurn('turn-1', '/tmp/work')
    assert.ok(record)
    assert.equal(record.path, 'src/app.ts')
    assert.equal(record.status, 'modified')
    assert.equal(record.firstChangedLine, 42)
    assert.equal(record.patch, [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -42,1 +42,1 @@',
      '-old line',
      '+new line',
      '',
    ].join('\n'))
  })
})

test('chat turn journal synthesizes a patch for content-only file.patch.updated payloads', async () => {
  await withJournal((journal) => {
    journal.createTurn({
      id: 'turn-1',
      conversationId: 'conversation-1',
      requestId: 'request-1',
      status: 'running',
      model: 'openai-codex/gpt-5.5',
      activeTurnIndex: 0,
      createdAt: 1,
    })

    journal.appendEvents([
      event(1, 'file.patch.updated', {
        projectPath: '/tmp/work',
        toolId: 'apply-1',
        file: {
          path: 'src/new.ts',
          kind: 'add',
          afterFullFileContent: 'line one\nline two\n',
          linesAdded: 2,
          linesRemoved: 0,
          newFile: true,
        },
      }),
    ])

    const [record] = journal.getFileChangesForTurn('turn-1', '/tmp/work')
    assert.ok(record)
    assert.equal(record.path, 'src/new.ts')
    assert.equal(record.status, 'added')
    assert.equal(record.additions, 2)
    assert.equal(record.patch, [
      'diff --git a/src/new.ts b/src/new.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/new.ts',
      '@@ -0,0 +1,2 @@',
      '+line one',
      '+line two',
      '',
    ].join('\n'))
  })
})

test('chat turn journal serializes circular and non-json payload values before sqlite binding', async () => {
  await withJournal((journal) => {
    journal.createTurn({
      id: 'turn-1',
      conversationId: 'conversation-1',
      requestId: 'request-1',
      status: 'running',
      model: 'openai-codex/gpt-5.5',
      activeTurnIndex: 0,
      createdAt: 1,
    })

    const circular: Record<string, unknown> = { label: 'cycle' }
    circular.self = circular
    circular.details = circular
    journal.appendEvents([
      event(1, 'tool.completed', {
        circular,
        bigint: 42n,
        fn: () => 'skip',
        symbol: Symbol('skip'),
      }),
    ])
    journal.flushAll()

    const [persisted] = journal.getEventsAfter('turn-1', 0)
    assert.deepEqual(persisted.payload.circular, {
      label: 'cycle',
      self: '[Circular]',
      details: '[Circular]',
    })
    assert.equal(persisted.payload.bigint, '42')
    assert.equal('fn' in persisted.payload, false)
    assert.equal('symbol' in persisted.payload, false)
  })
})

test('chat turn journal coerces malformed event metadata before sqlite binding', async () => {
  await withJournal((journal) => {
    const malformed = {
      ...event(1, 'message.delta', { text: 'hi' }),
      turnId: undefined,
      seq: Number.NaN,
      eventId: Symbol('event'),
      kind: undefined,
      createdAt: Number.POSITIVE_INFINITY,
    } as unknown as CanonicalRadiusAgentEvent

    journal.appendEvents([malformed])
    assert.doesNotThrow(() => journal.flushAll())

    const [persisted] = journal.getEventsAfter('unknown-turn', -1)
    assert.equal(persisted.turnId, 'unknown-turn')
    assert.equal(persisted.seq, 0)
    assert.equal(persisted.eventId, 'unknown-turn:0')
    assert.equal(persisted.kind, 'system.notice')
    assert.equal(Number.isFinite(persisted.createdAt), true)
    assert.deepEqual(persisted.payload, { text: 'hi' })
  })
})

test('chat turn journal files large images to blobs and hydrates refs', async () => {
  await withJournal((journal) => {
    journal.createTurn({
      id: 'turn-1',
      conversationId: 'conversation-1',
      requestId: 'request-1',
      status: 'running',
      model: 'openai-codex/gpt-5.5',
      activeTurnIndex: 0,
      createdAt: 1,
    })

    const bigBase64 = 'A'.repeat(20_000)
    journal.appendEvents([
      event(1, 'tool.completed', {
        result: { success: { content: [{ type: 'image', data: bigBase64, mimeType: 'image/png' }] } },
      }),
    ])
    journal.completeTurn('turn-1', 'completed')

    const turns = journal.getConversationTurns('conversation-1')
    const payload = turns[0].events[0].payload as {
      result: { success: { content: Array<{ data: unknown }> } }
    }
    const stored = payload.result.success.content[0].data
    // The base64 must NOT be stored inline anymore.
    assert.ok(typeof stored === 'string' && stored.startsWith('__INSPECTOR_IMG_REF__:'), `expected ref, got ${String(stored).slice(0, 30)}`)
    assert.ok(!stored.includes(bigBase64))

    // The ref resolves back to the original bytes via the blob store.
    const refId = stored.slice('__INSPECTOR_IMG_REF__:'.length)
    const blob = journal.readBlob(refId)
    assert.ok(blob)
    assert.equal(blob!.mimeType, 'image/png')
    assert.equal(blob!.base64, bigBase64)
  })
})

test('chat turn journal bounds hydration to the most-recent turns', async () => {
  await withJournal((journal) => {
    for (let index = 0; index < 5; index += 1) {
      journal.createTurn({
        id: `turn-${index}`,
        conversationId: 'conversation-1',
        requestId: `request-${index}`,
        status: 'completed',
        model: 'openai-codex/gpt-5.5',
        activeTurnIndex: index,
        createdAt: index + 1,
      })
      journal.appendEvents([
        { ...event(1, 'turn.started'), eventId: `turn-${index}:1`, turnId: `turn-${index}`, runId: `run-${index}`, createdAt: index + 1 },
      ])
    }

    assert.equal(journal.countConversationTurns('conversation-1'), 5)
    const recent = journal.getConversationTurns('conversation-1', { recentTurnLimit: 2 })
    assert.deepEqual(recent.map((turn) => turn.id), ['turn-3', 'turn-4'])
    const all = journal.getConversationTurns('conversation-1')
    assert.equal(all.length, 5)
  })
})

test('chat turn journal enforces event and byte budgets before selecting payload JSON', async () => {
  await withJournal((journal, db) => {
    journal.createTurn({
      id: 'turn-budget',
      conversationId: 'conversation-budget',
      requestId: 'request-budget',
      status: 'completed',
      model: 'openai-codex/gpt-5.5',
      activeTurnIndex: 0,
      createdAt: 1,
    })
    const budgetEvent = (seq: number) => ({
      ...event(seq, 'message.completed', { itemId: `assistant-${seq}`, text: `message-${seq}` }),
      eventId: `turn-budget:${seq}`,
      conversationId: 'conversation-budget',
      turnId: 'turn-budget',
      runId: 'run-budget',
    })
    journal.appendEvents([budgetEvent(1), budgetEvent(3)])
    journal.flushAll()

    // Invalid JSON proves the oversized turn cannot have been fetched/parsing
    // attempted: whole-turn admission rejects it from metadata alone.
    db.prepare(`
      INSERT INTO events (turn_id, seq, event_id, kind, created_at, payload_json)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run('turn-budget', 2, 'turn-budget:2', 'tool.output.delta', 2, `{${'x'.repeat(20_000)}`)

    const page = journal.getConversationTurnsPage('conversation-budget', {
      recentTurnLimit: 5,
      maxEventCount: 10,
      maxPayloadBytes: 5_000,
    })
    assert.deepEqual(page.turns, [])
    assert.equal(page.hydratedEventCount, 0)
    assert.ok(page.hydratedPayloadBytes <= 5_000)
    assert.equal(page.omittedEventCount, 3)
  })
})

test('chat turn journal never returns a partial turn at an aggregate page boundary', async () => {
  await withJournal((journal) => {
    for (let index = 0; index < 2; index += 1) {
      journal.createTurn({
        id: `whole-turn-${index}`,
        conversationId: 'conversation-whole-turns',
        requestId: `whole-request-${index}`,
        status: 'completed',
        model: 'openai-codex/gpt-5.5',
        activeTurnIndex: index,
        createdAt: index + 1,
      })
      journal.appendEvents([1, 2].map((seq) => ({
        ...event(seq, seq === 1 ? 'turn.started' : 'message.completed', {
          ...(seq === 2 ? { itemId: `assistant-${index}`, text: `answer-${index}` } : {}),
        }),
        eventId: `whole-turn-${index}:${seq}`,
        conversationId: 'conversation-whole-turns',
        turnId: `whole-turn-${index}`,
        runId: `whole-run-${index}`,
      })))
    }

    const newestOnly = journal.getConversationTurnsPage('conversation-whole-turns', {
      recentTurnLimit: 2,
      maxEventCount: 3,
      maxPayloadBytes: 100_000,
    })

    assert.deepEqual(newestOnly.turns.map((turn) => turn.activeTurnIndex), [1])
    assert.deepEqual(newestOnly.turns[0].events.map((entry) => entry.seq), [1, 2])
    assert.equal(newestOnly.hasEarlierTurns, true)
    assert.equal(newestOnly.oldestHydratedTurnIndex, 1)
  })
})

test('chat turn journal pages older turns under an aggregate event budget', async () => {
  await withJournal((journal) => {
    for (let index = 0; index < 5; index += 1) {
      journal.createTurn({
        id: `paged-turn-${index}`,
        conversationId: 'conversation-paged',
        requestId: `paged-request-${index}`,
        status: 'completed',
        model: 'openai-codex/gpt-5.5',
        activeTurnIndex: index,
        createdAt: index + 1,
      })
      journal.appendEvents([{
        ...event(1, 'turn.started'),
        eventId: `paged-turn-${index}:1`,
        conversationId: 'conversation-paged',
        turnId: `paged-turn-${index}`,
        runId: `paged-run-${index}`,
      }])
    }

    const recent = journal.getConversationTurnsPage('conversation-paged', {
      recentTurnLimit: 5,
      maxEventCount: 2,
      maxPayloadBytes: 100_000,
    })
    assert.deepEqual(recent.turns.map((turn) => turn.activeTurnIndex), [3, 4])
    assert.equal(recent.hasEarlierTurns, true)
    assert.equal(recent.oldestHydratedTurnIndex, 3)

    const earlier = journal.getConversationTurnsPage('conversation-paged', {
      beforeTurnIndex: recent.oldestHydratedTurnIndex,
      recentTurnLimit: 5,
      maxEventCount: 2,
      maxPayloadBytes: 100_000,
    })
    assert.deepEqual(earlier.turns.map((turn) => turn.activeTurnIndex), [1, 2])
    assert.equal(earlier.hasEarlierTurns, true)
    assert.equal(earlier.oldestHydratedTurnIndex, 1)
  })
})

test('chat turn journal selects one exact transcript turn for viewport projection', async () => {
  await withJournal((journal) => {
    for (let index = 0; index < 3; index += 1) {
      journal.createTurn({
        id: `viewport-turn-${index}`,
        conversationId: 'conversation-viewport',
        requestId: `viewport-request-${index}`,
        status: 'completed',
        model: 'openai-codex/gpt-5.5',
        activeTurnIndex: index,
        createdAt: index + 1,
      })
      journal.appendEvents([{
        ...event(1, 'turn.started'),
        eventId: `viewport-turn-${index}:1`,
        conversationId: 'conversation-viewport',
        turnId: `viewport-turn-${index}`,
        runId: `viewport-run-${index}`,
      }])
    }

    const page = journal.getConversationTurnsPage('conversation-viewport', {
      turnIndex: 1,
      recentTurnLimit: 1,
      maxEventCount: 10,
      maxPayloadBytes: 100_000,
    })

    assert.deepEqual(page.turns.map((turn) => turn.activeTurnIndex), [1])
    assert.equal(page.hasEarlierTurns, false)
    assert.equal(page.oldestHydratedTurnIndex, 1)
    assert.equal(page.totalTurns, 3)
  })
})

test('chat turn journal visits an admitted viewport turn one event at a time', async () => {
  await withJournal((journal) => {
    journal.createTurn({
      id: 'streamed-viewport-turn',
      conversationId: 'conversation-streamed-viewport',
      requestId: 'streamed-viewport-request',
      status: 'completed',
      model: 'openai-codex/gpt-5.5',
      activeTurnIndex: 4,
      createdAt: 1,
    })
    journal.appendEvents([
      {
        ...event(1, 'turn.started'),
        eventId: 'streamed-viewport-turn:1',
        conversationId: 'conversation-streamed-viewport',
        turnId: 'streamed-viewport-turn',
      },
      {
        ...event(2, 'message.completed', { text: 'project me' }),
        eventId: 'streamed-viewport-turn:2',
        conversationId: 'conversation-streamed-viewport',
        turnId: 'streamed-viewport-turn',
      },
    ])

    const visited: number[] = []
    const result = journal.visitConversationTurnEvents(
      'conversation-streamed-viewport',
      4,
      { maxEventCount: 10, maxPayloadBytes: 100_000 },
      (current) => visited.push(current.seq),
    )

    assert.deepEqual(visited, [1, 2])
    assert.equal(result?.admitted, true)
    assert.equal(result?.parseFailed, false)
    assert.equal(result?.eventCount, 2)
    assert.equal(result?.turn.activeTurnIndex, 4)

    const rejectedVisited: number[] = []
    const rejected = journal.visitConversationTurnEvents(
      'conversation-streamed-viewport',
      4,
      { maxEventCount: 1, maxPayloadBytes: 100_000 },
      (current) => rejectedVisited.push(current.seq),
    )
    assert.equal(rejected?.admitted, false)
    assert.deepEqual(rejectedVisited, [])
  })
})

test('chat turn journal yields while visiting a large viewport turn', async () => {
  await withJournal(async (journal) => {
    journal.createTurn({
      id: 'cooperative-viewport-turn',
      conversationId: 'conversation-cooperative-viewport',
      requestId: 'cooperative-viewport-request',
      status: 'completed',
      model: 'openai-codex/gpt-5.5',
      activeTurnIndex: 5,
      createdAt: 1,
    })
    journal.appendEvents(Array.from({ length: 130 }, (_, index) => ({
      ...event(index + 1, index === 0 ? 'turn.started' : 'message.delta', { text: `event-${index}` }),
      eventId: `cooperative-viewport-turn:${index + 1}`,
      conversationId: 'conversation-cooperative-viewport',
      turnId: 'cooperative-viewport-turn',
    })))

    let yielded = false
    setImmediate(() => { yielded = true })
    const visited: number[] = []
    const result = await journal.visitConversationTurnEventsAsync(
      'conversation-cooperative-viewport',
      5,
      { maxEventCount: 200, maxPayloadBytes: 1_000_000 },
      (current) => visited.push(current.seq),
    )

    assert.equal(yielded, true)
    assert.equal(result?.admitted, true)
    assert.equal(result?.parseFailed, false)
    assert.equal(visited.length, 130)
    assert.deepEqual(visited.slice(0, 3), [1, 2, 3])
    assert.deepEqual(visited.slice(-3), [128, 129, 130])
  })
})

test('journal replay preserves a reported failed run across journal reopen', async () => {
  await withJournal((journal, _db, dir) => {
    journal.createTurn({ id: 'turn-1', conversationId: 'conversation-1', requestId: 'request-1',
      status: 'running', model: 'claude-code/opus', activeTurnIndex: 0, createdAt: 1 })
    const reportedRunId = 'claude-run-12345678-1234-4321-abcd-123456789abc'
    journal.completeTurn('turn-1', 'failed', 'boom', 500, reportedRunId)
    const replay = openChatTurnJournal({ dbPath: join(dir, 'agent-chat.sqlite') })
    assert.deepEqual(replay.getEndPayload('turn-1'), { ok: false, reason: 'error', message: 'boom', reportedRunId })
  })
})

test('upgrading an existing journal keeps legacy failures eligible for fallback reporting', async () => {
  await withJournal((journal, db, dir) => {
    journal.createTurn({ id: 'legacy', conversationId: 'chat', requestId: 'request',
      status: 'failed', error: 'old failure', model: 'claude-code/opus', activeTurnIndex: 0, createdAt: 1 })
    db.exec('ALTER TABLE turns DROP COLUMN reported_run_id')
    const upgraded = openChatTurnJournal({ dbPath: join(dir, 'agent-chat.sqlite') })
    assert.deepEqual(upgraded.getEndPayload('legacy'), { ok: false, reason: 'error', message: 'old failure' })
  })
})
