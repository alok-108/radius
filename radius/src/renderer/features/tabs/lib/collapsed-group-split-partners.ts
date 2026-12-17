import { findSlotContainingTab, visibleTabIds, type TabSlotsState } from './tab-slots'

/**
 * Native operations that adopt the split partners a group is missing when it
 * collapses. Each partner is placed right after its grouped anchor (the member
 * of its split slot already in the group), not appended at the end of the
 * group block, so split members stay contiguous in the native strip order.
 */
export function splitPartnerGroupOperations(input: {
  tabSlots: TabSlotsState
  groupTabIds: readonly number[]
  missingSplitTabIds: readonly number[]
  nativeGroupId: number
}): BrowserShellElectronWebContentsTabTransactionOperation[] {
  const groupIndexByTabId = new Map(input.groupTabIds.map((groupTabId, index) => [groupTabId, index]))
  return input.missingSplitTabIds.map((missingTabId) => {
    const missingTabSlot = findSlotContainingTab(input.tabSlots, missingTabId)
    const slotTabIds = missingTabSlot ? visibleTabIds(missingTabSlot.root) : []
    const anchorGroupIndex = slotTabIds
      .map((slotTabId) => groupIndexByTabId.get(slotTabId))
      .find((index): index is number => typeof index === 'number')
    return {
      type: 'groupTabs',
      tabs: [missingTabId],
      options: {
        groupId: input.nativeGroupId,
        index: anchorGroupIndex !== undefined ? anchorGroupIndex + 1 : input.groupTabIds.length,
      },
    }
  })
}
