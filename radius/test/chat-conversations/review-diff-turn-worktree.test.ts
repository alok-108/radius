import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createChatTurnService, fakeHarness, fakeWebContents, startRequest } from '../chat/chat-turn-service-harness.ts'

function git(dir: string, args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' })
}

test('a file the turn deleted from the terminal is reported as a turn worktree diff before the turn completes', async (t) => {
  const project = mkdtempSync(join(tmpdir(), 'radius-turn-worktree-project-'))
  t.after(() => { rmSync(project, { recursive: true, force: true }) })
  git(project, ['init', '-q'])
  git(project, ['config', 'user.email', 'test@example.com'])
  git(project, ['config', 'user.name', 'Test'])
  writeFileSync(join(project, 'kept.md'), 'kept\n')
  writeFileSync(join(project, 'delete-me.md'), 'one\ntwo\n')
  git(project, ['add', '.'])
  git(project, ['commit', '-qm', 'initial'])

  const harness = fakeHarness('test-harness')
  const { service, journal, turnCompleted } = createChatTurnService(t, [harness])
  const started = await service.startTurn(
    startRequest({ requestId: 'request-1', provider: 'test-harness', model: 'model-1', cwd: project }),
    fakeWebContents().webContents,
  )
  const turnId = started.turnId!
  const handedToHarness = harness.nextStart()
  service.continueTurn({ turnId })
  const run = await handedToHarness

  rmSync(join(project, 'delete-me.md'))
  run.sink.end({ ok: true })
  await turnCompleted(turnId)

  const events = journal.getEventsAfter(turnId, 0)
  const diff = events.findIndex(event => event.kind === 'tool.completed' && event.payload.toolName === 'TurnWorktreeDiff')
  assert.notEqual(diff, -1, 'the turn reports what it changed in the worktree')
  assert.ok(diff < events.findIndex(event => event.kind === 'turn.completed'))
  const files = (events[diff].payload.result as { success: { files: Array<{ path: string; kind: string; linesRemoved: number }> } }).success.files
  assert.deepEqual(files.map(file => [file.path, file.kind, file.linesRemoved]), [['delete-me.md', 'delete', 2]])
  assert.equal(events[diff].payload.projectPath, project)

  const patch = events.find(event => event.kind === 'file.patch.updated')
  assert.equal(patch?.payload.toolName, 'TurnWorktreeDiff')
  assert.equal(patch?.payload.snapshotScope, 'turn')
  assert.equal(patch?.payload.snapshotComplete, true)
  assert.deepEqual(patch?.payload.snapshotPaths, ['delete-me.md'])
  assert.equal((patch?.payload.file as { path: string }).path, 'delete-me.md')
})
