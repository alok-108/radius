import assert from 'node:assert/strict'
import test from 'node:test'

import type { BrowserTab } from '../../src/renderer/features/tabs/hooks/use-contentview-runtime.ts'
import type { TabGroup } from '../../src/renderer/features/tabs/groups/tab-groups.ts'
import { resolveSidebarSlotDropTarget } from '../../src/renderer/features/tabs/groups/tab-groups.ts'
import {
  buildSidebarLayoutSnapshot,
  buildSidebarSlotsWithPlaceholder,
  projectSidebarEntriesForPendingDrop,
  sidebarSlotKey,
  sidebarSlotTabIds,
  type PreparedSidebarSlot,
  type SidebarTabGroupSlot,
} from '../../src/renderer/features/tabs/lib/sidebar-layout-model.ts'
import { projectSidebarTabGroupsForPreview } from '../../src/renderer/features/tabs/lib/sidebar-drag-model.ts'
import { assertSidebarPendingDropProjectedSlotsInvariant } from '../../src/renderer/features/tabs/lib/sidebar-drag-projection.ts'
import {
  prepareSidebarDragTransaction,
  resolvePreparedSidebarDragTargetCommand,
} from '../../src/renderer/features/tabs/lib/sidebar-drag-transaction.ts'
import { resolveSidebarPendingGroupDropCommit } from '../../src/renderer/features/tabs/lib/sidebar-pending-group-drop-commit.ts'
import {
  sidebarRowDraggedLeafTabIds,
  sidebarRowIsReordering,
} from '../../src/renderer/features/tabs/lib/sidebar-row-drag-state.ts'
import {
  narrowSidebarTabSlotEntryToLeaves,
  splitSidebarTabSlotEntriesForPartialDrag,
  type TabSlotEntry,
} from '../../src/renderer/features/tabs/lib/sidebar-tab-slot-entries.ts'

const getTabId = (entry: TabSlotEntry) => entry.tab.tabId
const getEntryTabIds = (entry: TabSlotEntry) => entry.leaves.map((leaf) => leaf.tabId)

function makeTab(tabId: number): BrowserTab {
  return { favicons: [], pinned: false, tabId } as unknown as BrowserTab
}

function single(tabId: number): TabSlotEntry {
  return {
    kind: 'single',
    slotId: `e${tabId}`,
    tab: makeTab(tabId),
    leaves: [{ kind: 'leaf', id: `l${tabId}`, tabId }],
  } as TabSlotEntry
}

function split(tabIds: number[]): TabSlotEntry {
  return {
    kind: 'split',
    slotId: `s${tabIds.join('-')}`,
    tab: makeTab(tabIds[0]),
    leaves: tabIds.map((tabId) => ({ kind: 'leaf' as const, id: `l${tabId}`, tabId })),
  } as TabSlotEntry
}

function group(id: string, tabIds: number[]): TabGroup {
  return { collapsed: false, color: 'blue', id, name: id, tabIds } as unknown as TabGroup
}

function makeTabById(tabIds: number[]): Map<number, BrowserTab> {
  return new Map(tabIds.map((tabId) => [tabId, makeTab(tabId)]))
}

function pendingDrop(input: {
  tabId: number
  tabIds: number[]
  targetGroupId: string
  targetGroupTabIndex: number
  targetOrderIndex: number
}) {
  return {
    previewState: {
      direction: 'down' as const,
      kind: 'insideGroup' as const,
      sourceGroupId: null,
      targetGroupId: input.targetGroupId,
      targetGroupTabIndex: input.targetGroupTabIndex,
      targetOrderIndex: input.targetOrderIndex,
    },
    requiresStructuralProjection: true,
    sourceGroupId: null,
    sourceGroupPlaceholderSide: null,
    tabId: input.tabId,
    tabIds: input.tabIds,
    targetGroupId: input.targetGroupId,
    targetGroupTabIndex: input.targetGroupTabIndex,
    targetOrderIndex: input.targetOrderIndex,
    targetRect: null,
  }
}

function projectSlots(
  entries: readonly TabSlotEntry[],
  groups: readonly TabGroup[],
  pending: ReturnType<typeof pendingDrop>,
  tabById: Map<number, BrowserTab>,
): SidebarTabGroupSlot<TabSlotEntry>[] {
  const entriesForDrag = splitSidebarTabSlotEntriesForPartialDrag(entries, pending.tabIds, tabById)
  const projectedEntries = projectSidebarEntriesForPendingDrop(entriesForDrag, pending, getEntryTabIds)
  const projectedGroups = projectSidebarTabGroupsForPreview(groups, pending)
  return buildSidebarSlotsWithPlaceholder(
    projectedEntries,
    projectedGroups,
    getTabId,
    getEntryTabIds,
    null,
    'before-dragged-tab',
  )
}

test('partial-leaf drag splits the entry: residual stays, dragged leaf is its own entry', () => {
  const entries = [split([1, 2]), single(3)]
  const tabById = makeTabById([1, 2, 3])

  const splitForSecondLeaf = splitSidebarTabSlotEntriesForPartialDrag(entries, [2], tabById)
  assert.deepEqual(
    splitForSecondLeaf.map((entry) => `${entry.slotId}:${getEntryTabIds(entry).join(',')}`),
    ['s1-2:1', 's1-2::drag:2', 'e3:3'],
  )
  assert.equal(splitForSecondLeaf[0].kind, 'single')
  assert.equal(splitForSecondLeaf[0].tab.tabId, 1)
  assert.equal(splitForSecondLeaf[1].tab.tabId, 2)

  // A dragged FIRST leaf keeps the flat leaf order (dragged before residual).
  const splitForFirstLeaf = splitSidebarTabSlotEntriesForPartialDrag(entries, [1], tabById)
  assert.deepEqual(
    splitForFirstLeaf.map((entry) => `${entry.slotId}:${getEntryTabIds(entry).join(',')}`),
    ['s1-2::drag:1', 's1-2:2', 'e3:3'],
  )
  assert.equal(splitForFirstLeaf[1].tab.tabId, 2)

  // Whole-entry drags and non-matching drags pass through untouched.
  assert.equal(splitSidebarTabSlotEntriesForPartialDrag(entries, [1, 2], tabById), entries)
  assert.equal(splitSidebarTabSlotEntriesForPartialDrag(entries, [3], tabById), entries)
  assert.equal(splitSidebarTabSlotEntriesForPartialDrag(entries, [], tabById), entries)
})

test('narrowSidebarTabSlotEntryToLeaves narrows split ghosts to the dragged leaf only', () => {
  const entry = split([1, 2])
  const tabById = makeTabById([1, 2])
  const narrowed = narrowSidebarTabSlotEntryToLeaves(entry, [2], tabById)
  assert.equal(narrowed.kind, 'single')
  assert.deepEqual(getEntryTabIds(narrowed), [2])
  assert.equal(narrowed.tab.tabId, 2)
  assert.notEqual(narrowed.slotId, entry.slotId)

  assert.equal(narrowSidebarTabSlotEntryToLeaves(entry, [1, 2], tabById), entry)
  assert.equal(narrowSidebarTabSlotEntryToLeaves(entry, [9], tabById), entry)
})

test('partial-leaf drop projection opens a gap inside the group and keeps the residual at origin', () => {
  const entries = [split([1, 2]), single(3), single(4), single(5), single(6)]
  const groups = [group('g1', [3, 4, 5])]
  const tabById = makeTabById([1, 2, 3, 4, 5, 6])
  const pending = pendingDrop({
    tabId: 2,
    tabIds: [2],
    targetGroupId: 'g1',
    targetGroupTabIndex: 1,
    targetOrderIndex: 2,
  })

  const slots = projectSlots(entries, groups, pending, tabById)
  const layout = buildSidebarLayoutSnapshot({
    hoverInsertionState: null,
    pendingGroupDrop: pending,
    sectionByGroupId: new Map(),
    slots,
  })
  const rowSummaries = layout.rows.map((row) =>
    row.kind === 'group-tab'
      ? `${row.renderKey}:pending=${row.isPendingDrop}`
      : row.renderKey,
  )
  assert.deepEqual(rowSummaries, [
    'ungrouped-tab:s1-2',
    'group-header:g1',
    'group-tab:g1:e3:pending=false',
    'group-tab:g1:s1-2::drag:pending=true',
    'group-tab:g1:e4:pending=false',
    'group-tab:g1:e5:pending=false',
    'group-spacer:g1',
    'ungrouped-tab:e6',
  ])
  // The residual origin row carries only the remaining leaf.
  const residualRow = layout.rows.find((row) => row.renderKey === 'ungrouped-tab:s1-2')
  assert.ok(residualRow && residualRow.kind === 'ungrouped-tab')
  assert.deepEqual(getEntryTabIds(residualRow.entry), [1])

  // Multi-leaf/partial parity invariant holds over the projected slots.
  assertSidebarPendingDropProjectedSlotsInvariant({
    getEntryTabIds,
    pendingGroupDrop: pending,
    slots,
  })
})

test('whole split-row drop projection lands the row as one atomic grouped slot', () => {
  const entries = [split([1, 2]), single(3), single(4), single(5)]
  const groups = [group('g1', [3, 4, 5])]
  const tabById = makeTabById([1, 2, 3, 4, 5])
  const pending = pendingDrop({
    tabId: 1,
    tabIds: [1, 2],
    targetGroupId: 'g1',
    targetGroupTabIndex: 2,
    targetOrderIndex: 2,
  })

  const slots = projectSlots(entries, groups, pending, tabById)
  const droppedSlots = slots.filter((slot) =>
    slot.kind !== 'group-title-slot' &&
    getEntryTabIds(slot.entry).some((tabId) => tabId === 1 || tabId === 2),
  )
  assert.equal(droppedSlots.length, 1)
  const droppedSlot = droppedSlots[0]
  assert.equal(droppedSlot.kind, 'group-tab-slot')
  assert.ok(droppedSlot.kind === 'group-tab-slot' && droppedSlot.group.id === 'g1')
  assert.deepEqual(
    droppedSlot.kind === 'group-tab-slot' ? getEntryTabIds(droppedSlot.entry) : [],
    [1, 2],
  )
  assertSidebarPendingDropProjectedSlotsInvariant({
    getEntryTabIds,
    pendingGroupDrop: pending,
    slots,
  })
})

test('projected-slots invariant rejects a dragged leaf left outside the target group', () => {
  const entries = [split([1, 2]), single(3)]
  const groups = [group('g1', [3])]
  // Simulate the pre-fix bug: the whole split entry stays ungrouped while a
  // single leaf claims membership in the target group.
  const slots = buildSidebarSlotsWithPlaceholder(entries, groups, getTabId, getEntryTabIds, null, 'before-dragged-tab')
  assert.throws(() => {
    assertSidebarPendingDropProjectedSlotsInvariant({
      getEntryTabIds,
      pendingGroupDrop: pendingDrop({
        tabId: 2,
        tabIds: [2],
        targetGroupId: 'g1',
        targetGroupTabIndex: 0,
        targetOrderIndex: 1,
      }),
      slots,
    })
  }, /project every dragged leaf into the target group/)
})

test('drop-target order index counts the residual leaves of a partially dragged split slot', () => {
  const entries = [split([1, 2]), single(3), single(4), single(5), single(6)]
  const groups = [group('g1', [3, 4, 5])]
  const slots = buildSidebarSlotsWithPlaceholder(entries, groups, getTabId, getEntryTabIds, null, 'before-dragged-tab')
  let top = 0
  const prepared: PreparedSidebarSlot<TabSlotEntry>[] = slots.map((slot) => {
    const rect = {
      bottom: top + 34, height: 34, left: 0, right: 200, top, width: 200, x: 0, y: top,
    }
    top += 38
    return {
      ...slot,
      key: sidebarSlotKey(slot),
      rect,
      tabIds: sidebarSlotTabIds(slot, getEntryTabIds),
    } as PreparedSidebarSlot<TabSlotEntry>
  })
  const resolve = (draggedTabIds: number[], pointerY: number) =>
    resolveSidebarSlotDropTarget(
      prepared,
      draggedTabIds,
      pointerY,
      24,
      (slot) => slot.tabIds,
      (slot) => slot.rect,
      { draggedSlotBoundaryOffsetPx: 12, groupTitleTopEntryInsetPx: 8 },
    )

  // Pointer above group tab 4's midpoint (rows: split, header, 3, 4, ...).
  const pointerY = 3 * 38 + 4
  // Partial drag of leaf 2: the residual leaf 1 still occupies an order slot.
  assert.deepEqual(resolve([2], pointerY), {
    orderIndex: 2,
    targetGroup: { groupId: 'g1', tabIndex: 1 },
  })
  // Whole-row drag: both leaves leave the strip, so the block above counts 0.
  assert.deepEqual(resolve([1, 2], pointerY), {
    orderIndex: 1,
    targetGroup: { groupId: 'g1', tabIndex: 1 },
  })
})

test('runtime transform command for a partial-leaf group drop opens the gap and anchors the landing rect', () => {
  const entries = [split([1, 2]), single(3), single(4), single(5), single(6)]
  const groups = [group('g1', [3, 4, 5])]
  const tabById = makeTabById([1, 2, 3, 4, 5, 6])
  const baseSlots = buildSidebarSlotsWithPlaceholder(entries, groups, getTabId, getEntryTabIds, null, 'before-dragged-tab')
  const baseLayout = buildSidebarLayoutSnapshot({
    hoverInsertionState: null,
    pendingGroupDrop: null,
    sectionByGroupId: new Map(),
    slots: baseSlots,
  })
  const transaction = prepareSidebarDragTransaction({
    activeDrag: { draggedTabIds: [2], sourceGroupId: null },
    baseLayout,
    dragSourceGroupPlaceholder: null,
    entries: splitSidebarTabSlotEntriesForPartialDrag(entries, [2], tabById),
    getEntryTabIds,
    getTabId,
    hoverInsertionState: null,
    normalGroups: groups,
    pinningPreviewTabId: null,
    pinningPreviewTabIsGrouped: false,
    shouldUsePinnedPreviewPlaceholder: false,
    sourceGroupBelongsToNormalLayout: false,
    tabGroups: groups,
  })
  const command = resolvePreparedSidebarDragTargetCommand(transaction, {
    kind: 'pending-drop',
    pendingGroupDrop: pendingDrop({
      tabId: 2,
      tabIds: [2],
      targetGroupId: 'g1',
      targetGroupTabIndex: 1,
      targetOrderIndex: 2,
    }),
  })
  assert.ok(command, 'partial-leaf group drop must resolve a prepared runtime command')
  // Rows below the insertion point shift down: the gap opens inside the group.
  assert.ok(command.runtimeCommand.transforms.get('group-tab:g1:e4')?.includes('38px'))
  assert.ok(command.runtimeCommand.transforms.get('group-tab:g1:e5')?.includes('38px'))
  // The origin row is untouched: the residual leaf stays in place.
  assert.equal(command.runtimeCommand.transforms.has('ungrouped-tab:s1-2'), false)
  // The landing rect exists, so the drag ghost snaps to the grouped slot.
  assert.ok(command.runtimeCommand.targetLayout)
})

test('partial-leaf drag OUT of a group keeps the residual grouped and lands the leaf outside', () => {
  const entries = [single(3), split([1, 2]), single(4), single(6)]
  const groups = [group('g1', [3, 1, 2, 4])]
  const tabById = makeTabById([1, 2, 3, 4, 6])
  const pending = {
    previewState: {
      direction: 'down' as const,
      kind: 'outside' as const,
      sourceGroupId: 'g1',
      targetGroupId: null,
      targetGroupTabIndex: null,
      targetOrderIndex: 3,
    },
    requiresStructuralProjection: true,
    sourceGroupId: 'g1',
    sourceGroupPlaceholderSide: null,
    tabId: 2,
    tabIds: [2],
    targetGroupId: null,
    targetGroupTabIndex: null,
    targetOrderIndex: 3,
    targetRect: null,
  }
  const entriesForDrag = splitSidebarTabSlotEntriesForPartialDrag(entries, pending.tabIds, tabById)
  const projectedEntries = projectSidebarEntriesForPendingDrop(entriesForDrag, pending, getEntryTabIds)
  const projectedGroups = projectSidebarTabGroupsForPreview(groups, pending)
  // Only the dragged leaf leaves the group; the residual leaf stays grouped.
  assert.deepEqual(projectedGroups[0].tabIds, [3, 1, 4])
  const slots = buildSidebarSlotsWithPlaceholder(
    projectedEntries, projectedGroups, getTabId, getEntryTabIds, null, 'before-dragged-tab')
  const summaries = slots.map((slot) =>
    slot.kind === 'group-title-slot'
      ? `title:${slot.group.id}`
      : `${slot.kind === 'group-tab-slot' ? `group(${slot.group.id})` : 'ungrouped'}:${getEntryTabIds(slot.entry).join(',')}`,
  )
  assert.deepEqual(summaries, [
    'title:g1',
    'group(g1):3',
    'group(g1):1',
    'group(g1):4',
    'ungrouped:2',
    'ungrouped:6',
  ])
})

test('multi-leaf commit payload carries every leaf and the group join target', () => {
  const commit = resolveSidebarPendingGroupDropCommit({
    pendingGroupDrop: {
      tabId: 1,
      tabIds: [1, 2],
      targetGroupId: 'g1',
      targetGroupTabIndex: 2,
      targetOrderIndex: 4,
    },
    tabId: 1,
  })
  assert.ok(commit)
  assert.deepEqual(commit.tabIds, [1, 2])
  assert.deepEqual(commit.targetGroup, { groupId: 'g1', tabIndex: 2 })
  assert.equal(commit.targetOrderIndex, 4)
})

test('split rows only collapse at origin when every leaf is dragged', () => {
  const entry = split([1, 2])
  const wholeRowDrag = {
    draggedLeafTabIds: new Set([1, 2]),
    isTabDragInProgress: true,
    reorderingTabId: 1,
  }
  const partialDrag = {
    draggedLeafTabIds: new Set([1]),
    isTabDragInProgress: true,
    reorderingTabId: 1,
  }
  assert.equal(sidebarRowIsReordering(entry, wholeRowDrag), true)
  assert.equal(sidebarRowIsReordering(entry, partialDrag), false)
  assert.equal(sidebarRowIsReordering(single(1), partialDrag), true)
  // Per-segment hiding kicks in exactly for the dragged leaves of this row.
  assert.deepEqual(sidebarRowDraggedLeafTabIds(entry, partialDrag), new Set([1]))
  assert.equal(sidebarRowDraggedLeafTabIds(entry, {
    draggedLeafTabIds: new Set([9]),
    isTabDragInProgress: true,
    reorderingTabId: 9,
  }), null)
  assert.equal(sidebarRowDraggedLeafTabIds(single(1), partialDrag), null)
})
