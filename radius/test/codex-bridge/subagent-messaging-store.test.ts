import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { SubagentStore, sendStoredSubagentMessage, type SubagentMessageRun } from '../../src/main/lib/chat/subagent-store.ts'

const request = { conversationId: 'chat', threadId: 'child', text: 'Follow up', clientMessageId: 'one' }
function setup(t: test.TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), 'subagent-send-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new SubagentStore(root)
  store.write('chat', 'parent-request', { threadId: 'child', name: 'Child', agentPath: 'child', status: 'completed', runs: [], updatedAt: 1 })
  return { root, store }
}
const tick = () => new Promise(resolve => setImmediate(resolve))

test('only durable native acceptance exposes the input; retries dedupe before and after restart', async t => {
  const { store, root } = setup(t)
  let run!: SubagentMessageRun
  let finish!: () => void
  let settled = false
  const send = sendStoredSubagentMessage(request, store, async r => { run = r; r.dispatch(); await new Promise<void>(resolve => { finish = resolve }) })
  void send.then(() => { settled = true })
  await tick()
  assert.equal(settled, false)
  assert.equal(store.read('chat', 'child').detail?.userMessages, undefined)
  assert.throws(() => new SubagentStore(root).acquireConversation('chat'), /Wait/)
  run.accept(0)
  assert.deepEqual(await send, { ok: true })
  assert.deepEqual(new SubagentStore(root).read('chat', 'child').detail?.userMessages, [{ id: 'one', text: 'Follow up', turnIndex: 0 }])
  assert.deepEqual(await sendStoredSubagentMessage(request, new SubagentStore(root), async () => assert.fail('duplicate dispatched')), { ok: true })
  assert.equal((await sendStoredSubagentMessage({ ...request, text: 'Different' }, store, async () => {})).ok, false)
  finish(); await tick()
  const release = store.acquireConversation('chat'); release()
})

test('failed and unsupported sends keep drafts unaccepted; uncertain retries cannot resend', async t => {
  const { store } = setup(t)
  assert.equal((await sendStoredSubagentMessage(request, store, async () => { throw new Error('Unsupported provider') })).ok, false)
  assert.equal(store.readAttempt(request), undefined)
  assert.equal(store.read('chat', 'child').detail?.userMessages, undefined)
  await tick()
  assert.equal((await sendStoredSubagentMessage(request, store, async run => { run.dispatch(); throw new Error('Lost ACK') })).ok, false)
  await tick()
  assert.equal(store.readAttempt(request)?.text, 'Follow up')
  assert.equal(store.read('chat', 'child').detail?.userMessages, undefined)
  assert.equal((await sendStoredSubagentMessage(request, store, async run => { assert.equal(run.attempted, true); run.dispatch() })).ok, false)
  await tick()
  assert.deepEqual(await sendStoredSubagentMessage(request, store, async run => { assert.equal(run.attempted, true); run.accept(0) }), { ok: true })
})

test('post-accept transport failure remains visible without retracting durable user input', async t => {
  const { store } = setup(t)
  const result = await sendStoredSubagentMessage(request, store, async run => { run.dispatch(); run.accept(0); throw new Error('Transport disappeared') })
  assert.equal(result.ok, true)
  await tick()
  const detail = store.read('chat', 'child').detail!
  assert.equal(detail.status, 'failed')
  assert.match(detail.error!, /Transport disappeared/)
  assert.equal(detail.userMessages?.length, 1)
})

test('durable follow-up survives stale parent flushes, refresh, and a later parent capture without overriding its metadata', async t => {
  const { store, root } = setup(t)
  const stale = store.read('chat', 'child').detail!
  assert.equal((await sendStoredSubagentMessage(request, store, async run => {
    run.dispatch()
    run.detail.runs.push({ key: 'child-followup', runId: 'child-followup', turnId: 'native-followup', turnIndex: 0, items: [
      { kind: 'assistant', key: 'answer', segmentId: 'answer', runId: 'child-followup', text: 'DURABLE_CHILD_ANSWER', isFinal: true },
    ] })
    run.accept(0)
    run.detail.status = 'completed'; run.save()
  })).ok, true)
  await tick()
  new SubagentStore(root).write('chat', 'parent-request', { ...stale, status: 'running', updatedAt: Date.now() + 1000 })
  let refreshed = new SubagentStore(root).read('chat', 'child').detail!
  assert.equal(refreshed.status, 'completed', 'stale original lifecycle cannot revive the completed follow-up')
  assert.equal(refreshed.userMessages?.length, 1)
  assert.match(JSON.stringify(refreshed.runs), /DURABLE_CHILD_ANSWER/)
  store.write('chat', 'new-parent-request', { ...stale, name: 'New parent metadata', model: 'new-model', status: 'running', updatedAt: Date.now() + 2000,
    runs: [{ key: 'new-native-turn', runId: 'new-native-turn', turnIndex: 0, items: [] }],
  })
  refreshed = new SubagentStore(root).read('chat', 'child').detail!
  assert.equal(refreshed.name, 'New parent metadata')
  assert.equal(refreshed.model, 'new-model')
  assert.equal(refreshed.status, 'running', 'new parent lifecycle remains authoritative')
  assert.equal(refreshed.userMessages?.length, 1)
  assert.match(JSON.stringify(refreshed.runs), /DURABLE_CHILD_ANSWER/)
  assert.equal((await sendStoredSubagentMessage(request, store, async () => assert.fail('accepted input must not resend'))).ok, true)
  assert.equal(store.captureOwner('chat', 'child'), 'new-parent-request')
  store.deleteRun('chat', new Set(['parent-request']))
  refreshed = store.read('chat', 'child').detail!
  assert.equal(refreshed.userMessages, undefined)
  assert.doesNotMatch(JSON.stringify(refreshed.runs), /DURABLE_CHILD_ANSWER/)
})

test('deletion racing acceptance cannot resurrect child input', async t => {
  const { store } = setup(t)
  const result = await sendStoredSubagentMessage(request, store, async run => {
    run.dispatch(); store.deleteRun('chat', new Set(['parent-request'])); run.accept(0)
  })
  assert.equal(result.ok, false)
  assert.equal(store.read('chat', 'child').detail, undefined)
})

test('dead immutable lease contender is recovered automatically without unlinking a new owner', async t => {
  const { store, root } = setup(t)
  store.acquireConversation('chat')()
  const dir = path.join(root, '.leases', createHash('sha256').update('chat').digest('hex'))
  writeFileSync(path.join(dir, '2147483647-dead'), '')
  const release = store.acquireConversation('chat')
  assert.equal(readdirSync(dir).length, 1)
  assert.throws(() => new SubagentStore(root).acquireConversation('chat'), /Wait/)
  release()
  assert.equal(readdirSync(dir).length, 0)
})

test('simultaneous parent worker start and child send cannot both launch', async t => {
  const { store, root } = setup(t)
  for (let iteration = 0; iteration < 8; iteration++) {
    const worker = fork(new URL('./fixtures/subagent-lease-worker.ts', import.meta.url), [root], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
    t.after(() => worker.kill())
    await once(worker, 'message')
    const workerResult = once(worker, 'message')
    worker.send('start')
    let releaseChild!: () => void
    let childLaunched = false
    const childResult = sendStoredSubagentMessage({ ...request, clientMessageId: `race-${iteration}` }, store, async run => {
      childLaunched = true; run.dispatch(); run.accept(iteration)
      await new Promise<void>(resolve => { releaseChild = resolve })
    })
    const [parentLaunched] = await workerResult
    await childResult
    assert.equal(parentLaunched === true && childLaunched, false)
    releaseChild?.(); worker.send('release'); await once(worker, 'exit'); await tick()
  }
})

test('read preserves running status when process.kill reports EPERM instead of ESRCH', t => {
  const { store } = setup(t)
  store.write('chat', 'running-req', { threadId: 'running-child', name: 'Running Child', agentPath: 'running-child', status: 'running', runs: [], updatedAt: 2 }, true)
  const originalKill = process.kill
  process.kill = ((_pid: number, _signal?: string | number) => {
    const error = Object.assign(new Error('operation not permitted'), { code: 'EPERM' })
    throw error
  }) as typeof process.kill
  try {
    assert.equal(store.read('chat', 'running-child').detail?.status, 'running')
  } finally {
    process.kill = originalKill
  }
})
