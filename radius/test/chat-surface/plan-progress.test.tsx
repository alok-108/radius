import assert from 'node:assert/strict'
import test from 'node:test'

import type {
  AgentRunEntry,
  CanonicalRadiusAgentEvent,
  RadiusReducedPlanProgress,
  ToolItem,
} from '@inspector/chat-core'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createCanonicalRadiusAgentEvent } from '../../../packages/chat-core/src/agent/canonical-radius-events.ts'
import { RadiusAgentEventReducer } from '../../../packages/chat-core/src/agent/radius-event-reducer.ts'

import {
  derivePlanProgressState,
  planProgressFromToolItem,
} from '../../src/renderer/features/chat/plan-progress/plan-progress-model.ts'
import {
  PlanProgressActivity,
  PlanProgressPill,
} from '../../src/renderer/features/chat/plan-progress/plan-progress-pill.tsx'

function planTool(overrides: Partial<ToolItem> = {}): ToolItem {
  return {
    kind: 'tool',
    key: 'plan-tool',
    runId: 'run-1',
    callId: 'plan-call',
    label: 'Plan',
    toolName: 'CodexPlan',
    tool: {
      kind: 'todos',
      protocol: 'codex_wrapper',
      isExploreLike: false,
    },
    status: 'completed',
    payload: {
      result: {
        success: {
          todos: [
            { id: 'one', content: 'Inspect the current flow', status: 'completed' },
            { id: 'two', content: 'Build the plan pill', status: 'in_progress' },
            { id: 'three', content: 'Verify both surfaces', status: 'pending' },
          ],
          totalCount: 3,
        },
      },
    },
    ...overrides,
  }
}

function canonicalEvent(
  seq: number,
  kind: CanonicalRadiusAgentEvent['kind'],
  payload: Record<string, unknown> = {},
): CanonicalRadiusAgentEvent {
  return createCanonicalRadiusAgentEvent({
    conversationId: 'conversation-1',
    turnId: 'turn-claude',
    seq,
    kind,
    source: 'claude-code',
    runId: 'run-claude',
    payload,
    createdAt: seq,
  })
}

function claudePlanEvents(): CanonicalRadiusAgentEvent[] {
  return [
    canonicalEvent(1, 'turn.started'),
    canonicalEvent(2, 'tool.completed', {
      toolId: 'create-1',
      toolName: 'TaskCreate',
      planMutation: {
        operation: 'upsert',
        id: '1',
        content: 'Inspect the current flow',
        status: 'pending',
      },
    }),
    canonicalEvent(3, 'tool.completed', {
      toolId: 'create-2',
      toolName: 'TaskCreate',
      planMutation: {
        operation: 'upsert',
        id: '2',
        content: 'Verify the result',
        status: 'pending',
      },
    }),
    canonicalEvent(4, 'tool.completed', {
      toolId: 'update-1',
      toolName: 'TaskUpdate',
      planMutation: { operation: 'upsert', id: '1', status: 'in_progress' },
    }),
    canonicalEvent(5, 'tool.completed', {
      toolId: 'update-2',
      toolName: 'TaskUpdate',
      planMutation: { operation: 'upsert', id: '1', status: 'completed' },
    }),
    canonicalEvent(6, 'tool.completed', {
      toolId: 'update-3',
      toolName: 'TaskUpdate',
      planMutation: { operation: 'upsert', id: '2', status: 'in_progress' },
    }),
  ]
}

test('derives Codex plan progress and removes plan updates from transcript runs', () => {
  const item = planTool()
  const run: AgentRunEntry = {
    key: 'run-entry',
    turnIndex: 2,
    runId: 'run-1',
    items: [
      item,
      {
        kind: 'assistant',
        key: 'assistant',
        runId: 'run-1',
        segmentId: 'segment',
        text: 'Working on it.',
        isFinal: false,
      },
    ],
  }

  const state = derivePlanProgressState([run], 2)

  assert.deepEqual(state.activePlan, {
    key: 'plan-tool',
    steps: [
      { id: 'one', content: 'Inspect the current flow', status: 'completed' },
      { id: 'two', content: 'Build the plan pill', status: 'in_progress' },
      { id: 'three', content: 'Verify both surfaces', status: 'pending' },
    ],
    totalCount: 3,
    completedCount: 1,
    currentStepIndex: 1,
  })
  assert.deepEqual(state.transcriptAgentRuns[0].items.map((entry) => entry.key), ['assistant'])
})

test('reads Claude TodoWrite plans from tool arguments', () => {
  const item = planTool({
    key: 'claude-plan',
    toolName: 'TodoWrite',
    tool: {
      kind: 'todos',
      protocol: 'native',
      isExploreLike: false,
    },
    payload: {
      args: {
        todos: [
          { content: 'Trace the event', status: 'TODO_STATUS_COMPLETED' },
          { content: 'Update the composer', status: 'TODO_STATUS_IN_PROGRESS' },
        ],
      },
    },
  })

  assert.deepEqual(planProgressFromToolItem(item), {
    key: 'claude-plan',
    steps: [
      { id: 'claude-plan-step-0', content: 'Trace the event', status: 'completed' },
      { id: 'claude-plan-step-1', content: 'Update the composer', status: 'in_progress' },
    ],
    totalCount: 2,
    completedCount: 1,
    currentStepIndex: 1,
  })
})

test('skips cancelled steps when selecting the next current step', () => {
  const plan = planProgressFromToolItem(planTool({
    payload: {
      result: {
        success: {
          todos: [
            { id: 'one', content: 'Complete setup', status: 'completed' },
            { id: 'two', content: 'Skip obsolete work', status: 'cancelled' },
            { id: 'three', content: 'Verify the result', status: 'pending' },
          ],
        },
      },
    },
  }))

  assert.equal(plan?.currentStepIndex, 2)
})

test('reduces Claude task mutations into active plan progress', () => {
  const state = new RadiusAgentEventReducer().apply(claudePlanEvents(), { isStreaming: true })

  assert.deepEqual(state.planProgress, [{
    turnId: 'turn-claude',
    key: 'plan:turn-claude',
    contributingToolIds: ['create-1', 'create-2', 'update-1', 'update-2', 'update-3'],
    steps: [
      { id: '1', content: 'Inspect the current flow', status: 'completed' },
      { id: '2', content: 'Verify the result', status: 'in_progress' },
    ],
    totalCount: 2,
    completedCount: 1,
    currentStepIndex: 1,
    lastSeq: 6,
  }])
})

test('reduces the total when Claude deletes a task', () => {
  const state = new RadiusAgentEventReducer().apply([
    ...claudePlanEvents(),
    canonicalEvent(7, 'tool.completed', {
      toolId: 'delete-2',
      toolName: 'TaskUpdate',
      planMutation: { operation: 'remove', id: '2' },
    }),
  ], { isStreaming: true })

  assert.deepEqual(state.planProgress, [{
    turnId: 'turn-claude',
    key: 'plan:turn-claude',
    contributingToolIds: ['create-1', 'create-2', 'update-1', 'update-2', 'update-3', 'delete-2'],
    steps: [
      { id: '1', content: 'Inspect the current flow', status: 'completed' },
    ],
    totalCount: 1,
    completedCount: 1,
    currentStepIndex: 0,
    lastSeq: 7,
  }])
})

test('rebuilds the same Claude plan from out-of-order journal events', () => {
  const events = claudePlanEvents()
  const reference = new RadiusAgentEventReducer().apply(events, { isStreaming: true })
  const replay = new RadiusAgentEventReducer()

  replay.apply([events[events.length - 1]], { isStreaming: true })
  const replayed = replay.apply(events.slice(0, -1), { isStreaming: true })

  assert.deepEqual(replayed.planProgress, reference.planProgress)
})

test('uses reduced Claude progress and removes task mutations from nested work groups', () => {
  const reducedPlan: RadiusReducedPlanProgress = {
    turnId: 'turn-claude',
    key: 'plan:turn-claude',
    contributingToolIds: ['task-create'],
    steps: [
      { id: '1', content: 'Inspect the current flow', status: 'in_progress' },
      { id: '2', content: 'Verify the result', status: 'pending' },
    ],
    totalCount: 2,
    completedCount: 0,
    currentStepIndex: 0,
    lastSeq: 4,
  }
  const taskCreate = planTool({
    key: 'task-create',
    callId: 'task-create',
    toolName: 'TaskCreate',
    payload: {
      args: { subject: 'Inspect the current flow' },
      result: { success: { text: 'Task #1 created successfully' } },
    },
  })
  const bash = planTool({
    key: 'bash',
    callId: 'bash',
    toolName: 'Bash',
    tool: { kind: 'terminal', protocol: 'bash', isExploreLike: false },
    payload: { args: { command: 'sleep 1' } },
  })
  const state = derivePlanProgressState([{
    key: 'run-entry',
    turnIndex: 2,
    turnId: 'turn-claude',
    runId: 'run-claude',
    items: [{
      kind: 'interleaved-explore',
      key: 'work',
      runId: 'run-claude',
      items: [taskCreate, bash],
      isActive: true,
    }],
  }], 2, 'turn-claude', [reducedPlan])

  assert.deepEqual(state.activePlan, {
    key: 'plan:turn-claude',
    steps: reducedPlan.steps,
    totalCount: 2,
    completedCount: 0,
    currentStepIndex: 0,
  })
  assert.deepEqual(
    state.transcriptAgentRuns[0].items.flatMap((item) =>
      item.kind === 'interleaved-explore' ? item.items.map((nested) => nested.key) : [item.key]),
    ['bash'],
  )
})

test('retains failed and planless Claude task rows when another task established the plan', () => {
  const contributingCreate = planTool({
    key: 'contributing-create',
    callId: 'different-task-create',
    toolName: 'TaskCreate',
    payload: {
      args: { subject: 'Inspect the flow' },
      result: { success: { text: 'Task #1 created successfully' } },
    },
  })
  const failedUpdate = planTool({
    key: 'failed-update',
    callId: 'failed-update',
    toolName: 'TaskUpdate',
    payload: {
      args: { taskId: '1', status: 'completed' },
      result: { error: { message: 'Task update rejected' } },
    },
  })
  const planlessCreate = planTool({
    key: 'planless-create',
    callId: 'planless-create',
    toolName: 'TaskCreate',
    payload: {
      args: { subject: 'Create an unavailable task' },
      result: { success: { text: 'No task id returned' } },
    },
  })

  const withExistingPlan = derivePlanProgressState([{
    key: 'run-with-plan',
    turnIndex: 2,
    turnId: 'turn-claude',
    runId: 'run-claude',
    items: [contributingCreate, failedUpdate, planlessCreate],
  }], 2, 'turn-claude', [{
    turnId: 'turn-claude',
    key: 'plan:turn-claude',
    contributingToolIds: ['different-task-create'],
    steps: [{ id: '1', content: 'Inspect the flow', status: 'in_progress' }],
    totalCount: 1,
    completedCount: 0,
    currentStepIndex: 0,
    lastSeq: 2,
  }])
  const withoutPlan = derivePlanProgressState([{
    key: 'run-without-plan',
    turnIndex: 3,
    turnId: 'turn-planless',
    runId: 'run-planless',
    items: [planlessCreate],
  }], 3, 'turn-planless')

  assert.deepEqual(
    withExistingPlan.transcriptAgentRuns[0].items.map((item) => item.key),
    ['failed-update', 'planless-create'],
  )
  assert.deepEqual(withoutPlan.transcriptAgentRuns[0].items.map((item) => item.key), ['planless-create'])
})

test('ignores speculative and failed canonical plan mutations', () => {
  const reducer = new RadiusAgentEventReducer()
  const state = reducer.apply([
    canonicalEvent(1, 'tool.started', {
      toolId: 'create-started',
      toolName: 'TaskCreate',
      planMutation: {
        operation: 'upsert',
        id: '1',
        content: 'Speculative task',
        status: 'pending',
      },
    }),
    createCanonicalRadiusAgentEvent({
      conversationId: 'conversation-1',
      turnId: 'turn-claude',
      seq: 2,
      kind: 'tool.completed',
      status: 'failed',
      source: 'claude-code',
      runId: 'run-claude',
      payload: {
        toolId: 'update-failed',
        toolName: 'TaskUpdate',
        planMutation: {
          operation: 'upsert',
          id: '1',
          content: 'Failed task',
          status: 'completed',
        },
      },
      createdAt: 2,
    }),
  ], { isStreaming: true })

  assert.deepEqual(state.planProgress, [])
})

test('does not revive a stale plan from an older turn', () => {
  const state = derivePlanProgressState([
    {
      key: 'old-run',
      turnIndex: 1,
      runId: 'old',
      items: [planTool({ key: 'old-plan', runId: 'old' })],
    },
    {
      key: 'active-run',
      turnIndex: 2,
      runId: 'active',
      items: [],
    },
  ], 2)

  assert.equal(state.activePlan, null)
  assert.equal(state.transcriptAgentRuns[0].items.length, 0)
})

test('does not revive the previous turn plan while a follow-up is starting', () => {
  const state = derivePlanProgressState([
    {
      key: 'previous-run',
      turnIndex: 1,
      turnId: 'previous-turn',
      runId: 'previous',
      items: [planTool({ key: 'previous-plan', runId: 'previous' })],
    },
  ], 2, 'follow-up-turn')

  assert.equal(state.activePlan, null)
  assert.equal(state.transcriptAgentRuns[0].items.length, 0)
})

test('requires the active turn id when a replacement uses the same turn index', () => {
  const state = derivePlanProgressState([
    {
      key: 'superseded-run',
      turnIndex: 2,
      turnId: 'superseded-turn',
      runId: 'superseded',
      items: [planTool({ key: 'superseded-plan', runId: 'superseded' })],
    },
  ], 2, 'replacement-turn')

  assert.equal(state.activePlan, null)
})

test('renders the compact progress pill and complete hover list', () => {
  const plan = planProgressFromToolItem(planTool())
  assert.ok(plan)

  const html = renderToStaticMarkup(<PlanProgressPill plan={plan} />)

  assert.match(html, /data-chat-plan-progress="true"/)
  assert.match(html, /group\/plan-progress pointer-events-auto/)
  assert.match(html, /Step 2 \/ 3/)
  assert.match(html, /Plan progress: step 2 of 3/)
  assert.match(html, /role="tooltip"/)
  assert.match(html, /data-chat-plan-progress-hover-bridge="true"/)
  assert.match(html, /clip-path:polygon\(0 0, 100% 0, calc\(50% \+ 3rem\) 100%, calc\(50% - 3rem\) 100%\)/)
  assert.match(html, /animate-spin/)
  assert.match(html, /max-w-80/)
  assert.match(html, /absolute inset-x-0 bottom-1 flex min-h-7/)
  assert.doesNotMatch(html, /bg-gradient-to-t/)
  assert.match(html, /group-hover\/plan-progress:visible/)
  assert.doesNotMatch(html, /group-focus-within/)
  assert.doesNotMatch(html, /shadow-/)
  assert.doesNotMatch(html, />1\.<\/span>/)
  assert.match(html, /Inspect the current flow/)
  assert.match(html, /Build the plan pill/)
  assert.match(html, /Verify both surfaces/)
})

test('composes existing activity with plan progress', () => {
  const plan = planProgressFromToolItem(planTool())
  assert.ok(plan)

  const html = renderToStaticMarkup(
    <PlanProgressActivity plan={plan}>
      <div>Background task</div>
    </PlanProgressActivity>,
  )

  assert.match(html, /Background task/)
  assert.match(html, /data-chat-plan-progress="true"/)
  assert.equal(renderToStaticMarkup(<PlanProgressActivity plan={null} />), '')
})
