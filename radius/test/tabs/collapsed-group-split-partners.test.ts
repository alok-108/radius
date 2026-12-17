import assert from 'node:assert/strict'
import test from 'node:test'

import { splitPartnerGroupOperations } from '../../src/renderer/features/tabs/lib/collapsed-group-split-partners.ts'
import type { TabSlotsState } from '../../src/renderer/features/tabs/lib/tab-slots.ts'

const leaf = (tabId: number) => ({ kind: 'leaf' as const, id: `cell-${tabId}`, tabId })

// Strip: [1 | 2] split, then 3, then [4 | 5] split. The group holds 1, 3 and 5.
const tabSlots: TabSlotsState = {
  slots: [
    { id: 'slot-a', root: { kind: 'split', id: 'split-a', axis: 'horizontal', children: [leaf(1), leaf(2)] } },
    { id: 'slot-b', root: leaf(3) },
    { id: 'slot-c', root: { kind: 'split', id: 'split-c', axis: 'horizontal', children: [leaf(4), leaf(5)] } },
  ],
  activeSlotId: 'slot-a',
  focusedCellId: 'cell-1',
}

test('collapsing a group adopts each missing split partner right after its grouped anchor', () => {
  assert.deepEqual(splitPartnerGroupOperations({
    tabSlots, groupTabIds: [1, 3, 5], missingSplitTabIds: [2, 4], nativeGroupId: 9,
  }), [
    { type: 'groupTabs', tabs: [2], options: { groupId: 9, index: 1 } },
    { type: 'groupTabs', tabs: [4], options: { groupId: 9, index: 3 } },
  ])
})

test('a partner with no grouped anchor goes to the end of the group', () => {
  assert.deepEqual(splitPartnerGroupOperations({
    tabSlots, groupTabIds: [3], missingSplitTabIds: [2], nativeGroupId: 9,
  }), [{ type: 'groupTabs', tabs: [2], options: { groupId: 9, index: 1 } }])
})
