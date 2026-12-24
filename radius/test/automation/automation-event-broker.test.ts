import assert from 'node:assert/strict'
import test from 'node:test'

import type { RadiusAutomationEvent } from '../../../packages/radius-cli/src/protocol.ts'
import {
  RadiusAutomationEventBroker,
  changedWorkspaceScope,
  commandEventScope,
  scopeWithCommandResult,
  type AutomationEventWriter,
  type AutomationWorkspaceSnapshot,
} from '../../src/main/features/automation/automation-event-broker.ts'

function tab(id: string, groupId: string | null = null): AutomationWorkspaceSnapshot['tabs'][number] {
  const nativeId = Number(id.replace('tab_', ''))
  return { id, nativeId, groupId, title: id, active: false }
}

function snapshot(input: Partial<AutomationWorkspaceSnapshot> = {}): AutomationWorkspaceSnapshot {
  return {
    workspaceRevision: 1,
    nativeRevision: 1,
    nativeLayoutRevision: 1,
    activeTabId: 'tab_1',
    displayOrder: ['tab_1', 'tab_2'],
    nativeOrder: ['tab_1', 'tab_2'],
    groups: [
      { id: 'group_alpha', name: 'Alpha', tabIds: ['tab_1'] },
      { id: 'group_beta', name: 'Beta', tabIds: ['tab_2'] },
    ],
    tabs: [tab('tab_1', 'group_alpha'), tab('tab_2', 'group_beta')],
    splits: {
      slots: [{
        id: 'slot-main',
        root: {
          kind: 'split',
          id: 'split-main',
          axis: 'horizontal',
          sizes: [0.5, 0.5],
          children: [
            { kind: 'leaf', id: 'cell-1', tabId: 1 },
            { kind: 'leaf', id: 'cell-2', tabId: 2 },
          ],
        },
      }],
      activeSlotId: 'slot-main',
      focusedCellId: 'cell-1',
    },
    ...input,
  }
}

function writer(): AutomationEventWriter & { events: RadiusAutomationEvent[] } {
  const events: RadiusAutomationEvent[] = []
  return {
    events,
    write(chunk) {
      events.push(JSON.parse(chunk.trim()) as RadiusAutomationEvent)
    },
  }
}

test('move receipts retain every moved split member in event scope after source removal', () => {
  const scope = scopeWithCommandResult('instance', {
    instanceId: 'instance', windowId: 'window_1', tabIds: ['tab_1'], groupIds: ['group_source'],
  }, { id: 'tab_1', movedTabIds: ['tab_1', 'tab_2'], spaceId: 'work' }, null)
  assert.deepEqual(scope.tabIds, ['tab_1', 'tab_2'])
  assert.deepEqual(scope.groupIds, ['group_source'])
})

test('normalizes event envelopes and emits current snapshots before live events without replay', () => {
  const broker = new RadiusAutomationEventBroker('instance-test')
  broker.publishRendererEvent('window_2', {
    event: 'window.ready',
    timestamp: '2026-08-21T20:00:00.000Z',
    payload: snapshot({ workspaceRevision: 2 }),
  })
  broker.publishRendererEvent('window_1', {
    event: 'window.ready',
    timestamp: '2026-08-21T20:00:01.000Z',
    payload: snapshot(),
  })

  const output = writer()
  const subscription = broker.addSubscriber({}, output)
  assert.equal(subscription.ok, true)
  if (!subscription.ok) return
  broker.writeInitialSnapshots(subscription.subscriber, '2026-08-21T20:00:02.000Z')
  broker.publish({
    event: 'command.finished',
    timestamp: '2026-08-21T20:00:03.000Z',
    payload: { requestId: 'request-1' },
  }, {
    windowId: '1',
    groupIds: ['beta', 'group_alpha', 'group_alpha'],
    tabIds: ['2', 'tab_1', 'tab_1'],
  })

  assert.deepEqual(output.events.map((event) => event.event), [
    'workspace.snapshot',
    'workspace.snapshot',
    'command.finished',
  ])
  assert.deepEqual(output.events.map((event) => event.windowId), ['window_1', 'window_2', 'window_1'])
  assert.deepEqual(output.events[2].scope, {
    instanceId: 'instance-test',
    windowId: 'window_1',
    groupIds: ['group_alpha', 'group_beta'],
    tabIds: ['tab_1', 'tab_2'],
  })
  assert.equal(output.events[2].schemaVersion, 1)
})

test('uses the versioned envelope for every live event and preserves request correlation', () => {
  const broker = new RadiusAutomationEventBroker('instance-test')
  const output = writer()
  const subscription = broker.addSubscriber({}, output)
  assert.equal(subscription.ok, true)
  broker.publishRendererEvent('window_1', {
    event: 'window.ready',
    timestamp: '2026-08-21T20:00:00.000Z',
    payload: snapshot(),
  })
  broker.publishRendererEvent('window_1', {
    event: 'workspace.changed',
    timestamp: '2026-08-21T20:00:01.000Z',
    payload: snapshot({ workspaceRevision: 2, activeTabId: 'tab_2' }),
  })
  for (const event of ['command.started', 'command.finished', 'command.failed'] as const) {
    broker.publish({
      event,
      timestamp: '2026-08-21T20:00:02.000Z',
      payload: { requestId: 'request-42' },
    }, { windowId: 'window_1', groupIds: ['group_alpha'], tabIds: ['tab_1'] })
  }
  assert.deepEqual(output.events.map((event) => event.event), [
    'window.ready',
    'workspace.changed',
    'command.started',
    'command.finished',
    'command.failed',
  ])
  for (const event of output.events) {
    assert.equal(event.schemaVersion, 1)
    assert.equal(event.scope.instanceId, 'instance-test')
    assert.equal(event.windowId, event.scope.windowId)
  }
  assert.deepEqual(output.events.slice(2).map((event) => (event.payload as { requestId: string }).requestId), [
    'request-42',
    'request-42',
    'request-42',
  ])
})

test('validates filters and projects group snapshots and live workspace changes', () => {
  const broker = new RadiusAutomationEventBroker('instance-test')
  broker.publishRendererEvent('window_1', {
    event: 'window.ready',
    timestamp: '2026-08-21T20:00:00.000Z',
    payload: snapshot({ activeTabId: 'tab_2' }),
  })
  broker.publishRendererEvent('window_2', {
    event: 'window.ready',
    timestamp: '2026-08-21T20:00:00.000Z',
    payload: snapshot({
      groups: [{ id: 'group_gamma', name: 'Gamma', tabIds: ['tab_1', 'tab_2'] }],
      tabs: [tab('tab_1', 'group_gamma'), tab('tab_2', 'group_gamma')],
    }),
  })

  assert.deepEqual(broker.addSubscriber({ windowId: 'window_9' }, writer()), {
    ok: false,
    code: 'WINDOW_NOT_FOUND',
    message: 'Window window_9 was not found',
  })
  assert.deepEqual(broker.addSubscriber({ groupId: 'group_missing' }, writer()), {
    ok: false,
    code: 'GROUP_NOT_FOUND',
    message: 'Group group_missing was not found',
  })
  assert.deepEqual(broker.addSubscriber({ windowId: 'window_1', groupId: 'group_gamma' }, writer()), {
    ok: false,
    code: 'GROUP_NOT_FOUND',
    message: 'Group group_gamma was not found',
  })

  const output = writer()
  const subscription = broker.addSubscriber({ windowId: '1', groupId: 'alpha' }, output)
  assert.equal(subscription.ok, true)
  if (!subscription.ok) return
  broker.writeInitialSnapshots(subscription.subscriber)
  assert.equal(output.events.length, 1)
  const initial = output.events[0]
  assert.deepEqual(initial.scope.groupIds, ['group_alpha'])
  assert.deepEqual(initial.scope.tabIds, ['tab_1'])
  assert.deepEqual((initial.payload as AutomationWorkspaceSnapshot).groups.map((group) => group.id), ['group_alpha'])
  assert.deepEqual((initial.payload as AutomationWorkspaceSnapshot).tabs.map((candidate) => candidate.id), ['tab_1'])
  assert.deepEqual((initial.payload as AutomationWorkspaceSnapshot).displayOrder, ['tab_1'])
  assert.equal((initial.payload as AutomationWorkspaceSnapshot).activeTabId, null)
  assert.deepEqual((initial.payload as AutomationWorkspaceSnapshot).splits, {
    slots: [{ id: 'slot-main', root: { kind: 'leaf', id: 'cell-1', tabId: 1 } }],
    activeSlotId: 'slot-main',
    focusedCellId: 'cell-1',
  })

  broker.publishRendererEvent('window_1', {
    event: 'workspace.changed',
    timestamp: '2026-08-21T20:00:05.000Z',
    payload: snapshot({
      workspaceRevision: 2,
      groups: [{ id: 'group_beta', name: 'Beta', tabIds: ['tab_1', 'tab_2'] }],
      tabs: [tab('tab_1', 'group_beta'), tab('tab_2', 'group_beta')],
    }),
  })
  assert.equal(output.events.length, 2)
  assert.deepEqual(output.events[1].scope.groupIds, ['group_alpha', 'group_beta'])
  assert.deepEqual((output.events[1].payload as AutomationWorkspaceSnapshot).groups, [])
  assert.deepEqual((output.events[1].payload as AutomationWorkspaceSnapshot).tabs, [])
})

test('derives precise workspace scopes for focus, ordering, grouping, renames, and splits', () => {
  const base = snapshot()
  const focused = snapshot({
    workspaceRevision: 2,
    activeTabId: 'tab_2',
    tabs: [
      { ...tab('tab_1', 'group_alpha'), active: false },
      { ...tab('tab_2', 'group_beta'), active: true },
    ],
  })
  assert.deepEqual(changedWorkspaceScope('instance-test', 'window_1', base, focused), {
    instanceId: 'instance-test',
    windowId: 'window_1',
    groupIds: ['group_alpha', 'group_beta'],
    tabIds: ['tab_1', 'tab_2'],
  })

  const reordered = snapshot({ workspaceRevision: 2, displayOrder: ['tab_2', 'tab_1'] })
  assert.deepEqual(changedWorkspaceScope('instance-test', 'window_1', base, reordered).tabIds, ['tab_1', 'tab_2'])

  const moved = snapshot({
    workspaceRevision: 2,
    groups: [{ id: 'group_beta', name: 'Beta', tabIds: ['tab_1', 'tab_2'] }],
    tabs: [tab('tab_1', 'group_beta'), tab('tab_2', 'group_beta')],
  })
  assert.deepEqual(changedWorkspaceScope('instance-test', 'window_1', base, moved), {
    instanceId: 'instance-test',
    windowId: 'window_1',
    groupIds: ['group_alpha', 'group_beta'],
    tabIds: ['tab_1', 'tab_2'],
  })

  const renamed = snapshot({
    workspaceRevision: 2,
    groups: [
      { id: 'group_alpha', name: 'Renamed', tabIds: ['tab_1'] },
      { id: 'group_beta', name: 'Beta', tabIds: ['tab_2'] },
    ],
  })
  assert.deepEqual(changedWorkspaceScope('instance-test', 'window_1', base, renamed), {
    instanceId: 'instance-test',
    windowId: 'window_1',
    groupIds: ['group_alpha'],
    tabIds: [],
  })

  const splitResized = snapshot({
    workspaceRevision: 2,
    splits: {
      ...(base.splits as Record<string, unknown>),
      slots: [{
        id: 'slot-main',
        root: {
          kind: 'split',
          id: 'split-main',
          axis: 'horizontal',
          sizes: [0.7, 0.3],
          children: [
            { kind: 'leaf', id: 'cell-1', tabId: 1 },
            { kind: 'leaf', id: 'cell-2', tabId: 2 },
          ],
        },
      }],
    },
  })
  assert.deepEqual(changedWorkspaceScope('instance-test', 'window_1', base, splitResized).tabIds, ['tab_1', 'tab_2'])

  const created = snapshot({
    workspaceRevision: 2,
    displayOrder: ['tab_1', 'tab_2', 'tab_3'],
    nativeOrder: ['tab_1', 'tab_2', 'tab_3'],
    groups: [
      { id: 'group_alpha', name: 'Alpha', tabIds: ['tab_1', 'tab_3'] },
      { id: 'group_beta', name: 'Beta', tabIds: ['tab_2'] },
    ],
    tabs: [tab('tab_1', 'group_alpha'), tab('tab_2', 'group_beta'), tab('tab_3', 'group_alpha')],
  })
  assert.deepEqual(changedWorkspaceScope('instance-test', 'window_1', base, created).tabIds, ['tab_3'])
  assert.deepEqual(changedWorkspaceScope('instance-test', 'window_1', created, base).tabIds, ['tab_3'])
})

test('resolves command scopes before execution and enriches successful results', () => {
  const base = snapshot()
  const started = commandEventScope('instance-test', 'window_1', {
    resource: 'tab',
    verb: 'split',
    subject: 'tab_1',
    options: { targetTabId: 'tab_2' },
  }, base)
  assert.deepEqual(started, {
    instanceId: 'instance-test',
    windowId: 'window_1',
    groupIds: ['group_alpha', 'group_beta'],
    tabIds: ['tab_1', 'tab_2'],
  })

  const finished = scopeWithCommandResult('instance-test', started, {
    id: 'tab_3',
    closedTabIds: ['tab_2'],
  }, snapshot({
    displayOrder: ['tab_1', 'tab_3'],
    nativeOrder: ['tab_1', 'tab_3'],
    groups: [{ id: 'group_alpha', name: 'Alpha', tabIds: ['tab_1', 'tab_3'] }],
    tabs: [tab('tab_1', 'group_alpha'), tab('tab_3', 'group_alpha')],
  }))
  assert.deepEqual(finished, {
    instanceId: 'instance-test',
    windowId: 'window_1',
    groupIds: ['group_alpha', 'group_beta'],
    tabIds: ['tab_1', 'tab_2', 'tab_3'],
  })

  const listed = scopeWithCommandResult('instance-test', commandEventScope(
    'instance-test',
    'window_1',
    { resource: 'tab', verb: 'list' },
    base,
  ), {
    groups: [{ id: 'group_alpha' }],
    tabs: [{ id: 'tab_1' }, { id: 'tab_2' }],
  }, base)
  assert.deepEqual(listed.groupIds, ['group_alpha', 'group_beta'])
  assert.deepEqual(listed.tabIds, ['tab_1', 'tab_2'])
})

test('applies combined scope filters to live command events and excludes app-global events', () => {
  const broker = new RadiusAutomationEventBroker('instance-test')
  broker.publishRendererEvent('window_1', {
    event: 'window.ready',
    timestamp: '2026-08-21T20:00:00.000Z',
    payload: snapshot(),
  })
  const output = writer()
  const subscription = broker.addSubscriber({ windowId: 'window_1', groupId: 'group_alpha' }, output)
  assert.equal(subscription.ok, true)
  broker.publish({
    event: 'command.started',
    timestamp: '2026-08-21T20:00:01.000Z',
    payload: { requestId: 'global' },
  })
  broker.publish({
    event: 'command.started',
    timestamp: '2026-08-21T20:00:02.000Z',
    payload: { requestId: 'wrong-group' },
  }, { windowId: 'window_1', groupIds: ['group_beta'] })
  broker.publish({
    event: 'command.started',
    timestamp: '2026-08-21T20:00:03.000Z',
    payload: { requestId: 'matching' },
  }, { windowId: 'window_1', groupIds: ['group_alpha'] })
  assert.deepEqual(output.events.map((event) => (event.payload as { requestId: string }).requestId), ['matching'])
})

test('removes subscribers when their writer closes and never replays prior live events', () => {
  const broker = new RadiusAutomationEventBroker('instance-test')
  const output = writer()
  const subscription = broker.addSubscriber({}, output)
  assert.equal(subscription.ok, true)
  broker.publish({ event: 'command.started', timestamp: '2026-08-21T20:00:00.000Z', payload: { requestId: 'one' } })
  assert.equal(output.events.length, 1)
  broker.removeWriter(output)
  broker.publish({ event: 'command.finished', timestamp: '2026-08-21T20:00:01.000Z', payload: { requestId: 'one' } })
  assert.equal(output.events.length, 1)

  const later = writer()
  const laterSubscription = broker.addSubscriber({}, later)
  assert.equal(laterSubscription.ok, true)
  if (laterSubscription.ok) broker.writeInitialSnapshots(laterSubscription.subscriber)
  assert.deepEqual(later.events, [])
})

test('isolates throwing subscribers on publish and evicts failed writers', () => {
  const broker = new RadiusAutomationEventBroker('instance-test')
  let brokenWrites = 0
  const broken: AutomationEventWriter = {
    destroyed: false,
    write: () => {
      brokenWrites += 1
      throw new Error('EPIPE')
    },
  }
  const healthy = writer()
  assert.equal(broker.addSubscriber({}, broken).ok, true)
  assert.equal(broker.addSubscriber({}, healthy).ok, true)

  broker.publish({ event: 'command.started', timestamp: '2026-08-21T20:00:00.000Z', payload: { requestId: 'first' } })
  broker.publish({ event: 'command.finished', timestamp: '2026-08-21T20:00:01.000Z', payload: { requestId: 'second' } })

  assert.equal(brokenWrites, 1)
  assert.deepEqual(healthy.events.map((event) => (event.payload as { requestId: string }).requestId), ['first', 'second'])
})

test('evicts failing writers during writeInitialSnapshots without throwing', () => {
  const broker = new RadiusAutomationEventBroker('instance-test')
  broker.publishRendererEvent('window_1', {
    event: 'window.ready',
    timestamp: '2026-08-21T20:00:00.000Z',
    payload: snapshot(),
  })
  broker.publishRendererEvent('window_2', {
    event: 'window.ready',
    timestamp: '2026-08-21T20:00:01.000Z',
    payload: snapshot({ workspaceRevision: 2 }),
  })

  let snapshotWrites = 0
  const broken: AutomationEventWriter = {
    destroyed: false,
    write: () => {
      snapshotWrites += 1
      broken.destroyed = true
      throw new Error('socket closed')
    },
  }
  const sub = broker.addSubscriber({}, broken)
  assert.equal(sub.ok, true)
  if (sub.ok) broker.writeInitialSnapshots(sub.subscriber)
  broker.publish({ event: 'command.started', timestamp: '2026-08-21T20:00:02.000Z', payload: { requestId: 'after' } })

  assert.equal(snapshotWrites, 1)
})

test('prunes destroyed subscribers automatically on publish and addSubscriber', () => {
  const broker = new RadiusAutomationEventBroker('instance-test')
  broker.publishRendererEvent('window_1', {
    event: 'window.ready',
    timestamp: '2026-08-21T20:00:00.000Z',
    payload: snapshot(),
  })

  let staleWrites = 0
  const stale: AutomationEventWriter = {
    destroyed: false,
    write: () => {
      staleWrites += 1
    },
  }
  assert.equal(broker.addSubscriber({ windowId: 'window_1' }, stale).ok, true)
  stale.destroyed = true

  // Even an unmatched event prunes already-destroyed subscribers from the broker set.
  broker.publish({ event: 'command.started', timestamp: '2026-08-21T20:00:01.000Z', payload: { requestId: 'other' } }, { windowId: 'window_2' })
  stale.destroyed = false
  broker.publish({ event: 'command.finished', timestamp: '2026-08-21T20:00:02.000Z', payload: { requestId: 'target' } }, { windowId: 'window_1' })

  assert.equal(staleWrites, 0)

  // Adding a new subscriber also prunes prior destroyed writers before any publish runs.
  let secondWrites = 0
  const staleBeforeSubscribe: AutomationEventWriter = {
    destroyed: false,
    write: () => {
      secondWrites += 1
    },
  }
  assert.equal(broker.addSubscriber({ windowId: 'window_1' }, staleBeforeSubscribe).ok, true)
  staleBeforeSubscribe.destroyed = true
  const healthy = writer()
  assert.equal(broker.addSubscriber({ windowId: 'window_1' }, healthy).ok, true)
  staleBeforeSubscribe.destroyed = false
  broker.publish({ event: 'command.finished', timestamp: '2026-08-21T20:00:03.000Z', payload: { requestId: 'live' } }, { windowId: 'window_1' })

  assert.equal(secondWrites, 0)
  assert.deepEqual(healthy.events.map((event) => (event.payload as { requestId: string }).requestId), ['live'])
})
