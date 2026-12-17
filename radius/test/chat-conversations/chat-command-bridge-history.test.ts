import assert from 'node:assert/strict'
import test from 'node:test'
import type { ChatMessage } from '@inspector/contracts'
import { historyLoads, holdMainReads, installBridge, settle } from './chat-command-bridge-harness.ts'

test('bootstrap retries share history, completed ready replays reuse it, and reload reads again', async (t) => {
  holdMainReads({ historyLoads: true })
  const bridge = installBridge({ url: 'radius://chat/?id=history-chat', conversations: [{ id: 'history-chat', label: 'test' }] })
  t.after(() => {
    holdMainReads({ historyLoads: false })
    bridge.dispose()
  })
  const reads = () => historyLoads.filter(load => load.sessionId === 'history-chat')
  const saved: ChatMessage[] = [{ id: 'one', role: 'assistant', parts: [] }]
  const answer = async (messages: ChatMessage[]) => {
    reads().at(-1)!.resolve(messages)
    await settle()
  }
  const ready = async () => {
    bridge.command({ type: 'ready', chatId: 'history-chat' })
    await settle()
  }
  const publishedMessages = () => bridge.snapshots().map(snapshot => snapshot.session?.messages?.map(message => message.id))

  await ready()
  await ready()
  assert.equal(reads().length, 1, 'the bootstrap retry and the page ready share the pending read')
  assert.deepEqual(publishedMessages(), [], 'nothing is published before the transcript is read')
  await answer(saved)
  await ready()
  await ready()
  assert.equal(reads().length, 1, 'ready retries after completion only replay the live snapshot')
  assert.deepEqual(publishedMessages(), [['one']])

  // The handle can stay ready while the native document identity changes.
  bridge.documentChanged()
  await ready()
  assert.equal(reads().length, 1, 'initial document commit preserves prefetched history')
  bridge.documentReady()
  await settle()
  bridge.documentChanged()
  await ready()
  assert.equal(reads().length, 2, 'committed document replacement invalidates even without ready=false')
  await answer(saved)
  assert.deepEqual(publishedMessages().at(-1), ['one'], 'the new document gets the whole transcript again')
  bridge.documentReady()
  await settle()

  bridge.nativeReady(true)
  bridge.nativeReady(false)
  await ready()
  assert.equal(reads().length, 3, 'a ready transition also refreshes durable history')
  // A reload while the read is pending must fence the stale result.
  const beforeStale = bridge.snapshots().length
  bridge.nativeReady(true)
  bridge.nativeReady(false)
  await answer([])
  assert.equal(bridge.snapshots().length, beforeStale, 'the stale read publishes nothing')
  await ready()
  assert.equal(reads().length, 4, 'the stale read does not count as this document being loaded')
  await answer(saved)
  assert.deepEqual(publishedMessages().at(-1), ['one'])
  assert.equal(bridge.snapshots().length, beforeStale + 1)
})
