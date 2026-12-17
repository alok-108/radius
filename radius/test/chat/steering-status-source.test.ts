import assert from 'node:assert/strict'
import test from 'node:test'
import { serializeAsyncQuestionReplies } from '../../src/shared/chat/async-question-replies.ts'
import { steerServiceFixture } from './steer-service-fixture'
import { projectChatTurnForViewport } from '../../src/main/lib/chat/chat-turn-viewport-projection.ts'
import { createCanonicalRadiusAgentEvent } from '../../../packages/chat-core/src/agent/canonical-radius-events.ts'

function fixture() {
  let accept: (result: string | null) => void = () => {}
  const delivery = new Promise<string | null>(resolve => { accept = resolve })
  const f = steerServiceFixture({ dispatch: () => delivery })
  return { notices: f.notices, accept, steer: (message: string) => f.steer({ message }) }
}

const questionAnswer = serializeAsyncQuestionReplies([{ questionItemId: 'format', question: 'Format?', answer: 'Markdown' }])
for (const [name, message, steeringSource] of [
  ['ordinary message', 'Also include examples', 'user'],
  ['question answer', questionAnswer, 'question-answer'],
  ['malformed answer envelope', '<send_user_message_question_reply>[]</send_user_message_question_reply>', 'user'],
] as const) {
  test(`${name} is tagged only after acceptance and keeps its presentation after journal replay`, async () => {
    const f = fixture()
    const result = f.steer(message)
    await Promise.resolve()
    assert.equal(f.notices.length, 0)
    f.accept(null)
    assert.equal((await result).ok, true)
    assert.equal(f.notices.length, 1)
    assert.equal(f.notices[0].message, 'Steered conversation')
    assert.equal((f.notices[0].details as Record<string, unknown>).steeringSource, steeringSource)
    const event = createCanonicalRadiusAgentEvent({
      conversationId: 'chat', turnId: 'turn', runId: 'run', source: 'codex-bridge', seq: 1,
      kind: 'system.notice', payload: f.notices[0], createdAt: 1,
    })
    const projection = projectChatTurnForViewport(0, JSON.parse(JSON.stringify([event])))
    const notice = projection.agentRuns.flatMap((run) => run.items).find((item) => item.kind === 'system')
    assert.equal(notice?.details?.steeringSource, steeringSource)
    const work = projection.renderManifest.workBlocks[0]
    assert.equal(work.pinnedStatusBlocks.length, steeringSource === 'question-answer' ? 0 : 1)
    assert.equal(work.segments[0].kind, 'steering')
  })
}

test('rejected question answers and ordinary steers leave no confirmation marker', async () => {
  for (const message of [questionAnswer, 'Ordinary steer']) {
    const f = fixture()
    const result = f.steer(message)
    f.accept('turn ended')
    assert.equal((await result).ok, false)
    assert.equal(f.notices.length, 0)
  }
})
