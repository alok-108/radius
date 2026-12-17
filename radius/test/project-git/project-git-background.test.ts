import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'

import '../helpers/electron.ts'

const {
  cancelBranchDiffInBackground,
  enumerateBranchDiffInBackground,
  summarizeBranchDiffPathsInBackground,
} = await import('../../src/main/lib/project-git/project-git-background.ts')
type ProjectGitBackgroundDeps = import('../../src/main/lib/project-git/project-git-background.ts').ProjectGitBackgroundDeps
type ProjectGitWorkerRequest = import('../../src/main/lib/project-git/project-git-background.ts').ProjectGitWorkerRequest

type Worker = EventEmitter & { entry: string; kills: number; payload: ProjectGitWorkerRequest; serviceName: string }

/** A stand-in for `utilityProcess`: records every worker it is asked to start. */
function workers(t: TestContext, options: { failToStart?: string } = {}) {
  t.mock.method(console, 'info', () => {})
  const forked: Worker[] = []
  const deps = {
    utilityProcess: {
      fork(entry: string, args: string[], forkOptions: { serviceName: string }) {
        if (options.failToStart) throw new Error(options.failToStart)
        const worker: Worker = Object.assign(new EventEmitter(), {
          entry,
          kills: 0,
          payload: JSON.parse(Buffer.from(args[0], 'base64').toString('utf8')) as ProjectGitWorkerRequest,
          serviceName: forkOptions.serviceName,
          kill() { worker.kills += 1; return true },
        })
        forked.push(worker)
        return worker
      },
    },
    bundleDirectory: () => '/app/out/main',
  } as unknown as ProjectGitBackgroundDeps
  return { deps, forked }
}

test('identical enumerations share one project-git utility process and both receive its result', async (t) => {
  const { deps, forked } = workers(t)
  const first = enumerateBranchDiffInBackground({ projectPath: ' /repo/shared ', mode: 'staged', requestId: 'first' }, deps)
  const second = enumerateBranchDiffInBackground({ projectPath: '/repo/shared', mode: 'staged', requestId: 'second' }, deps)

  assert.equal(forked.length, 1)
  assert.equal(forked[0].serviceName, 'project-git-diff')
  assert.equal(forked[0].entry, join('/app/out/main', 'project-git-worker.js'))
  assert.deepEqual(forked[0].payload, {
    id: 'first',
    kind: 'enumerate',
    request: { projectPath: '/repo/shared', baseBranch: null, mode: 'staged', requestId: 'first', maxFiles: 5_000, includeHunkStats: false },
  })

  const result = { success: true, projectPath: '/repo/shared', files: [] }
  forked[0].emit('message', { id: 'first', kind: 'enumerate', ok: true, result })
  assert.equal(await first, result)
  assert.equal(await second, result)
  assert.equal(forked[0].kills, 1, 'the worker is stopped once it has answered')

  void enumerateBranchDiffInBackground({ projectPath: '/repo/shared', mode: 'staged', requestId: 'third' }, deps)
  assert.equal(forked.length, 2, 'a settled request is not reused')
  cancelBranchDiffInBackground('third')
})

test('a diff request is cancelled only when its last waiting caller cancels', async (t) => {
  const { deps, forked } = workers(t)
  const pending = enumerateBranchDiffInBackground({ projectPath: '/repo/cancel', requestId: 'one' }, deps)
  void enumerateBranchDiffInBackground({ projectPath: '/repo/cancel', requestId: 'two' }, deps)

  assert.deepEqual(cancelBranchDiffInBackground('one'), { success: true, requestId: 'one', cancelled: true })
  assert.equal(forked[0].kills, 0, 'another caller is still waiting on this worker')

  assert.deepEqual(cancelBranchDiffInBackground(' two '), { success: true, requestId: 'two', cancelled: true })
  assert.ok(forked[0].kills > 0)
  const response = await pending
  assert.equal(response.success, false)
  assert.equal(!response.success && response.errorType, 'diff-cancelled')
  assert.equal(response.projectPath, '/repo/cancel')

  assert.deepEqual(cancelBranchDiffInBackground('two'), { success: true, requestId: 'two', cancelled: false })
  assert.deepEqual(cancelBranchDiffInBackground('  '), {
    success: false, requestId: '', cancelled: false, error: 'Missing project git diff request id.',
  })
})

test('a worker that cannot start or exits before answering reports the worker as unavailable', async (t) => {
  const broken = workers(t, { failToStart: 'helper binary missing' })
  const unstarted = await enumerateBranchDiffInBackground({ projectPath: '/repo/unstarted', baseBranch: 'main' }, broken.deps)
  assert.deepEqual(
    [unstarted.success, !unstarted.success && unstarted.errorType, !unstarted.success && unstarted.error, unstarted.baseBranch],
    [false, 'diff-worker-unavailable', 'helper binary missing', 'main'],
  )

  const { deps, forked } = workers(t)
  const pending = enumerateBranchDiffInBackground({ projectPath: '/repo/exits' }, deps)
  forked[0].emit('exit', 3)
  const exited = await pending
  assert.deepEqual(
    [exited.success, !exited.success && exited.errorType, !exited.success && exited.error],
    [false, 'diff-worker-unavailable', 'Project git worker exited with code 3 before returning a result.'],
  )
})

test('a worker that has not answered after 20 seconds is stopped and the request times out', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { deps, forked } = workers(t)
  let settled = false
  const pending = enumerateBranchDiffInBackground({ projectPath: '/repo/slow' }, deps).then((response) => { settled = true; return response })

  t.mock.timers.tick(19_999)
  await Promise.resolve()
  assert.equal(settled, false)
  assert.equal(forked[0].kills, 0)

  t.mock.timers.tick(1)
  const response = await pending
  assert.deepEqual(
    [response.success, !response.success && response.errorType, !response.success && response.error],
    [false, 'diff-timeout', 'Project git diff enumeration timed out after 20s.'],
  )
  assert.ok(forked[0].kills > 0)
})

test('path summaries run in the same worker service and surface worker errors with no removed paths', async (t) => {
  const { deps, forked } = workers(t)
  const pending = summarizeBranchDiffPathsInBackground({ projectPath: '/repo/summary', paths: ['b.ts', 'a.ts'] }, deps)

  assert.equal(forked[0].serviceName, 'project-git-diff')
  assert.equal(forked[0].payload.kind, 'path-summary')
  assert.deepEqual(forked[0].payload.request, { projectPath: '/repo/summary', baseBranch: null, mode: 'branch', paths: ['b.ts', 'a.ts'] })

  forked[0].emit('message', { id: forked[0].payload.id, kind: 'path-summary', ok: false, error: 'bad object' })
  const response = await pending
  assert.equal(response.success, false)
  assert.deepEqual(
    [!response.success && response.errorType, !response.success && response.error, response.removedPaths, response.files],
    ['git-command-failed', 'bad object', [], []],
  )

  const answered = summarizeBranchDiffPathsInBackground({ projectPath: '/repo/summary', paths: ['a.ts'] }, deps)
  const result = { success: true, projectPath: '/repo/summary', files: [], removedPaths: ['a.ts'] }
  forked[1].emit('message', { id: forked[1].payload.id, kind: 'path-summary', ok: true, result })
  assert.equal(await answered, result)
})
