import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import '../helpers/electron.ts'
import { QuitDiagnostics, quitDiagnosticAttributes } from '../../src/main/lib/observability/quit-diagnostics'
import { createQuitLocalLog } from '../../src/main/lib/observability/quit-local-log'
import { setCloseDiagnosticSink } from '../../src/main/windows/close-diagnostic-events'
import { consumeQuitDiagnostic } from '../../src/main/lib/observability/quit-diagnostic-checkpoint'
import { AppQuitLifecycle } from '../../src/main/windows/app-quit-lifecycle'

type Attributes = Record<string, string | number | boolean>
function fixture(overrides: Partial<ConstructorParameters<typeof QuitDiagnostics>[0]> = {}) {
  const logs: { event: string; attributes: Attributes; level: string }[] = []
  const checkpoints: (Attributes | null)[] = []
  const diagnostics = new QuitDiagnostics({
    emit: (event, attributes, level) => { logs.push({ event, attributes, level }) },
    snapshot: () => ({ windowCount: 3 }),
    flush: async () => true,
    checkpoint: attributes => { checkpoints.push(attributes) },
    ...overrides,
  })
  return { diagnostics, logs, checkpoints }
}

test('window logs allow only known numeric and boolean metadata', () => {
  assert.deepEqual(quitDiagnosticAttributes({ windowId: 7, deferred: true, accepted: false,
    rendererPid: 20, presentationHostId: null, elapsedMs: NaN, exitCode: Infinity,
    url: 'https://private.test', title: 'Secret', profileId: 'personal', path: '/Users/private',
    error: new Error('private'), reason: 'secret', pending: 'secret', quitPhase: 'arbitrary' }),
  { windowId: 7, deferred: true, accepted: false, rendererPid: 20 })
})

test('interrupted quit reports its previous phase once without forwarding arbitrary disk contents', t => {
  const dir = mkdtempSync(join(tmpdir(), 'quit-diagnostics-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'checkpoint.json')
  const marker = { quitRunId: 'aac5430f-0eab-4141-8911-9b1b4629fa08', quitAttempt: 2, quitPhase: 'voting', createdAt: 1000 }
  writeFileSync(path, JSON.stringify({ ...marker, private: 'secret', windowTitle: 'secret' }))
  assert.deepEqual(consumeQuitDiagnostic(path, 2000), { previousQuitRunId: marker.quitRunId,
    previousQuitAttempt: 2, previousQuitPhase: 'voting', sinceQuitMs: 1000 })
  assert.equal(consumeQuitDiagnostic(path, 2000), null)
  for (const raw of ['invalid', 'null', JSON.stringify({ ...marker, createdAt: 3000 }),
    JSON.stringify({ ...marker, createdAt: -1e9 }), JSON.stringify({ ...marker, quitPhase: 'private URL' }),
    JSON.stringify({ ...marker, quitRunId: '/Users/private' })]) {
    writeFileSync(path, raw)
    assert.equal(consumeQuitDiagnostic(path, 2000), null)
    assert.equal(existsSync(path), false)
  }
})

test('reentrant quit events share an attempt, cancellation clears its marker and retry gets a new attempt', () => {
  const { diagnostics, logs, checkpoints } = fixture()
  diagnostics.begin('last-browser-surface')
  diagnostics.begin()
  diagnostics.setPhase('voting')
  diagnostics.windowEvent('window-close:native-cancelled', { windowId: 2 })
  diagnostics.finish('cancelled')
  assert.equal(checkpoints.at(-1), null)
  assert(logs.every(log => log.attributes.quitAttempt === 1))
  assert(logs.every(log => log.attributes.quitSource === 'last-browser-surface'))
  diagnostics.begin()
  assert.equal(logs.at(-1)?.attributes.quitAttempt, 2)
  assert.equal(logs.at(-1)?.attributes.quitRunId, logs[0].attributes.quitRunId)
  diagnostics.finish('exited')
})

test('watchdog identifies unfinished cleanup but never resolves it and stops on cancellation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { diagnostics, logs } = fixture()
  diagnostics.begin()
  diagnostics.setPhase('cleaning')
  let resolve!: () => void
  let finished = false
  const work = diagnostics.step('browser-harness', () => new Promise<void>(done => { resolve = done }))
    .then(() => { finished = true })
  t.mock.timers.tick(5_000)
  const watchdog = logs.find(log => log.event === 'radius.quit.watchdog')!
  assert.equal(watchdog.attributes.pendingSteps, 'browser-harness')
  assert.equal(watchdog.attributes.quitPhase, 'cleaning')
  assert.equal(watchdog.attributes.windowCount, 3)
  assert.equal(finished, false)
  diagnostics.finish('cancelled')
  t.mock.timers.tick(60_000)
  assert.equal(logs.filter(log => log.event === 'radius.quit.watchdog').length, 1)
  resolve()
  await work
})

test('synchronous and asynchronous work keep their results and errors when every diagnostic port throws', async () => {
  const fail = () => { throw new Error('diagnostics unavailable') }
  const { diagnostics } = fixture({ emit: fail, snapshot: fail, checkpoint: fail, flush: fail })
  diagnostics.begin()
  let calls = 0
  assert.equal(diagnostics.step('sync', () => ++calls), 1)
  assert.equal(await diagnostics.step('async', async () => ++calls), 2)
  const error = new Error('application failure')
  assert.throws(() => diagnostics.step('sync-failure', () => { throw error }), value => value === error)
  await assert.rejects(diagnostics.step('async-failure', async () => { throw error }), value => value === error)
  await diagnostics.flush()
  diagnostics.finish('exited')
})

test('a late prior-attempt step cannot remove current pending work', async () => {
  const { diagnostics, logs } = fixture()
  diagnostics.begin()
  let release!: () => void
  const old = diagnostics.step('save', () => new Promise<void>(done => { release = done }))
  diagnostics.finish('cancelled')
  diagnostics.begin()
  void diagnostics.step('save', () => new Promise<void>(() => {}))
  release()
  await old
  diagnostics.record('check')
  assert.equal(logs.at(-1)?.attributes.pendingSteps, 'save')
  diagnostics.finish('exited')
})

test('forced exit reports outstanding tasks before a bounded transport drain', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { diagnostics, logs, checkpoints } = fixture({ flush: () => new Promise(() => {}) })
  diagnostics.begin()
  diagnostics.setPhase('cleaning')
  void diagnostics.step('worktree-deletions', () => new Promise(() => {}))
  diagnostics.finish('forced-exit')
  assert.equal(logs.at(-1)?.attributes.pendingSteps, 'worktree-deletions')
  assert.equal(logs.at(-1)?.level, 'error')
  assert.equal(checkpoints.at(-1)?.quitPhase, 'cleaning')
  let exited = false
  const drain = diagnostics.flush(100).then(() => { exited = true })
  await Promise.resolve()
  t.mock.timers.tick(99)
  assert.equal(exited, false)
  t.mock.timers.tick(1)
  await drain
  assert.equal(exited, true)
  diagnostics.finish('exited')
  assert.equal(checkpoints.at(-1), null)
})

test('diagnostics preserve native quit veto, save retry and one final cleanup', async () => {
  const { diagnostics, logs } = fixture()
  const calls: string[] = []
  const tick = async () => { await new Promise<void>(resolve => setImmediate(resolve)); await new Promise<void>(resolve => setImmediate(resolve)) }
  const event = () => ({ preventDefault() {} })
  const lifecycle = new AppQuitLifecycle({
    requested: () => { if (lifecycle.phase === 'idle') diagnostics.begin() },
    confirm: async () => true,
    prepare: async () => { diagnostics.setPhase('saving'); diagnostics.step('save', () => calls.push('save')) },
    closingWindows: () => diagnostics.setPhase('voting'),
    cancelled: () => diagnostics.finish('cancelled'),
    cleanup: async () => {
      diagnostics.setPhase('cleaning')
      diagnostics.step('cleanup', () => calls.push('cleanup'))
      diagnostics.setPhase('ready')
      await diagnostics.flush()
    },
    failed: () => assert.fail('quit failed'),
    requestQuit: () => {},
  })
  lifecycle.beforeQuit(event())
  await tick()
  assert.equal(lifecycle.cancel(), true)
  assert.deepEqual(calls, ['save'])
  lifecycle.beforeQuit(event())
  await tick()
  lifecycle.willQuit(event())
  await tick()
  assert.equal(lifecycle.phase, 'ready')
  assert.deepEqual(calls, ['save', 'save', 'cleanup'])
  assert.equal(logs.at(-1)?.attributes.quitAttempt, 2)
  diagnostics.finish('exited')
})

test('the production quit recorder keeps a content-free local trace and replays only interrupted phase metadata', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'quit-sentry-'))
  const previousTmpdir = process.env.TMPDIR
  // The Electron stand-in reports the OS temp directory as userData.
  process.env.TMPDIR = dir
  t.after(() => {
    setCloseDiagnosticSink(undefined)
    if (previousTmpdir === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previousTmpdir
    rmSync(dir, { recursive: true, force: true })
  })
  const { quitDiagnostics: diagnostics, reportInterruptedQuit } = await import('../../src/main/lib/observability/quit-sentry.ts')
  const trace = () => readFileSync(join(dir, 'diagnostics', 'quit.jsonl'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line) as Record<string, unknown>)
  diagnostics.begin('last-browser-surface')
  diagnostics.setPhase('voting')
  diagnostics.windowEvent('window-close:native-cancelled', { windowId: 7, url: 'PRIVATE', title: 'PRIVATE' })
  diagnostics.setPhase('cleaning')
  await diagnostics.step('browser-harness', async () => true)
  diagnostics.finish('forced-exit')
  await diagnostics.flush()
  const checkpoint = JSON.parse(readFileSync(join(dir, 'quit-diagnostic.json'), 'utf8'))
  assert.equal(checkpoint.quitPhase, 'cleaning')
  assert.deepEqual(Object.keys(checkpoint).sort(), ['createdAt', 'quitAttempt', 'quitPhase', 'quitRunId'])
  reportInterruptedQuit()
  assert.equal(existsSync(join(dir, 'quit-diagnostic.json')), false)
  diagnostics.finish('exited')
  await diagnostics.flush()
  const events = trace()
  const names = events.map(event => event.event)
  for (const name of ['radius.quit.window', 'radius.quit.step.finished', 'radius.quit.forced-exit', 'radius.quit.interrupted']) {
    assert.ok(names.includes(name), `Missing ${name} from the local quit trace`)
  }
  const interrupted = events.find(event => event.event === 'radius.quit.interrupted')
  assert.equal(interrupted?.previousQuitRunId, checkpoint.quitRunId)
  assert.equal(interrupted?.previousQuitPhase, 'cleaning')
  assert.equal(JSON.stringify(events).includes('PRIVATE'), false)
  reportInterruptedQuit()
  assert.equal(trace().filter(event => event.event === 'radius.quit.interrupted').length, 1)
})


test('watchdogs identify unacknowledged tabs and remove completed prompts', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { diagnostics, logs } = fixture()
  diagnostics.begin()
  diagnostics.setPhase('voting')
  diagnostics.closeEvent('native', { scope: 'guest', nativeStage: 'dispatch-beforeunload', windowId: 1, tabId: 10 })
  diagnostics.closeEvent('native', { scope: 'guest', nativeStage: 'dispatch-beforeunload', windowId: 2, tabId: 20 })
  diagnostics.closeEvent('native', { scope: 'guest', nativeStage: 'beforeunload-reply', windowId: 1, tabId: 10, proceed: true })
  diagnostics.closeEvent('prompt', { windowId: 2, tabId: 20, stage: 'requested', pending: true })
  diagnostics.closeEvent('prompt', { windowId: 2, tabId: 20, stage: 'settled', pending: false })
  t.mock.timers.tick(5000)
  const pending = logs.filter(log => log.event === 'radius.quit.pending-close')
  assert.equal(pending.length, 1)
  assert.equal(pending[0].attributes.tabId, 20)
  assert.equal(pending[0].attributes.nativeStage, 'dispatch-beforeunload')
  diagnostics.finish('cancelled')
  diagnostics.begin()
  t.mock.timers.tick(5000)
  assert.equal(logs.filter(log => log.event === 'radius.quit.pending-close').length, 1)
  diagnostics.finish('exited')
})

test('a Sentry failure does not prevent the bounded local trace from retaining evidence', t => {
  const dir = mkdtempSync(join(tmpdir(), 'quit-local-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'quit.jsonl')
  const write = createQuitLocalLog(() => path, 300)
  for (let i = 0; i < 12; i++) write('radius.quit.test', { sequence: i }, 'info')
  assert(existsSync(path + '.1'))
  for (const file of [path, path + '.1']) {
    const contents = readFileSync(file, 'utf8')
    assert(Buffer.byteLength(contents) <= 300)
    for (const line of contents.trim().split('\n')) assert.equal(JSON.parse(line).event, 'radius.quit.test')
  }
  const offlineWrite = createQuitLocalLog(() => join(dir, 'offline.jsonl'))
  const { diagnostics } = fixture({ emit: (event, attributes, level) => { offlineWrite(event, attributes, level); throw new Error('offline') } })
  diagnostics.record('offline', { id: 1 })
  assert.match(readFileSync(join(dir, 'offline.jsonl'), 'utf8'), /radius.quit.offline/)
  assert.doesNotThrow(() => createQuitLocalLog(() => '/dev/null/quit.jsonl')('event', {}, 'warn'))
})

test('closed and committed participants no longer appear as outstanding transactions', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { diagnostics, logs } = fixture()
  diagnostics.begin()
  for (const windowId of [1, 2, 3]) {
    diagnostics.closeEvent('transaction', { transactionId: 7, windowId, reason: 'started', pending: true })
    diagnostics.closeEvent('native', { scope: 'window', nativeStage: 'transaction-vote-accepted', transactionId: 7, windowId, tabId: -1 })
  }
  // A queued native commit may be dropped on destruction: closed is sufficient.
  diagnostics.windowEvent('window-close:closed', { windowId: 1, pending: true })
  diagnostics.closeEvent('native', { scope: 'window', nativeStage: 'transaction-commit', transactionId: 7, windowId: 2, tabId: -1 })
  t.mock.timers.tick(5000)
  const pending = logs.filter(log => log.event === 'radius.quit.pending-close')
  assert.equal(pending.length, 2)
  assert(pending.every(row => row.attributes.windowId === 3 && row.attributes.transactionId === 7))
  diagnostics.finish('exited')
})

test('sampling waits for native voting even after a long confirmation and save', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const captures: Attributes[][] = []
  const { diagnostics } = fixture({ stalled: pending => captures.push(pending) })
  diagnostics.begin()
  t.mock.timers.tick(20_000)
  diagnostics.setPhase('saving')
  t.mock.timers.tick(20_000)
  assert.equal(captures.length, 0)
  diagnostics.setPhase('voting')
  diagnostics.closeEvent('native', { scope: 'guest', nativeStage: 'dispatch-beforeunload', windowId: 2, tabId: 3, rendererPid: 99 })
  t.mock.timers.tick(14_999)
  assert.equal(captures.length, 0)
  t.mock.timers.tick(1)
  assert.equal(captures.length, 1)
  assert.equal(captures[0][0].rendererPid, 99)
  diagnostics.finish('cancelled')
  diagnostics.begin()
  diagnostics.setPhase('voting')
  diagnostics.setPhase('cleaning')
  t.mock.timers.tick(15_000)
  assert.equal(captures.length, 1)
  diagnostics.finish('exited')
  diagnostics.begin()
  diagnostics.setPhase('voting')
  diagnostics.finish('cancelled')
  t.mock.timers.tick(15_000)
  assert.equal(captures.length, 1)
})


test('late native transaction replies keep the original quit attempt', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { diagnostics, logs } = fixture()
  diagnostics.begin()
  diagnostics.closeEvent('transaction', { transactionId: 1, windowId: 4, reason: 'started', pending: true })
  diagnostics.finish('cancelled')
  diagnostics.begin()
  diagnostics.closeEvent('transaction', { transactionId: 2, windowId: 4, reason: 'started', pending: true })
  diagnostics.closeEvent('native', { transactionId: 1, scope: 'guest', nativeStage: 'beforeunload-reply', windowId: 4, tabId: 5 })
  assert.equal(logs.at(-1)?.attributes.quitAttempt, 1)
  assert.equal(logs.at(-1)?.attributes.lateReply, true)
  t.mock.timers.tick(5000)
  assert.equal(logs.filter(log => log.event === 'radius.quit.pending-close').length, 1)
  diagnostics.finish('exited')
})

test('duplicate close prevention and foreign replies retain outstanding votes', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { diagnostics, logs } = fixture()
  diagnostics.begin()
  diagnostics.windowEvent('window-close:requested', { windowId: 1, pending: true })
  diagnostics.windowEvent('window-close:retry-prevented', { windowId: 1, pending: true })
  diagnostics.closeEvent('native', { scope: 'guest', nativeStage: 'dispatch-beforeunload', windowId: 1, tabId: 10, generation: 2 })
  diagnostics.closeEvent('native', { scope: 'guest', nativeStage: 'foreign-beforeunload-reply', windowId: 1, tabId: 10, generation: 2 })
  diagnostics.closeEvent('native', { scope: 'window', nativeStage: 'guest-dispatch', windowId: 1, tabId: 10, guestGeneration: 2 })
  diagnostics.closeEvent('native', { scope: 'window', nativeStage: 'guest-reply-accepted', windowId: 1, tabId: 10, guestGeneration: 2, replyGeneration: 1 })
  assert.equal(logs.at(-1)?.attributes.lateReply, true)
  t.mock.timers.tick(5000)
  const pending = logs.filter(log => log.event === 'radius.quit.pending-close')
  assert.equal(pending.length, 3)
  assert.equal(pending[0].attributes.stage, 'window-close:retry-prevented')
  assert.equal(pending[1].attributes.nativeStage, 'foreign-beforeunload-reply')
  assert.equal(pending[2].attributes.nativeStage, 'guest-dispatch')
  diagnostics.windowEvent('window-close:coordinator-reply', { windowId: 1, pending: true, accepted: false })
  diagnostics.closeEvent('native', { scope: 'guest', nativeStage: 'beforeunload-reply', windowId: 1, tabId: 10, generation: 2 })
  diagnostics.closeEvent('native', { scope: 'window', nativeStage: 'guest-reply-accepted', windowId: 1, tabId: 10, guestGeneration: 2, replyGeneration: 2 })
  t.mock.timers.tick(10000)
  assert.equal(logs.at(-1)?.event, 'radius.quit.watchdog')
  assert.equal(logs.at(-1)?.attributes.pendingCloseCount, 0)
  diagnostics.finish('exited')
})
