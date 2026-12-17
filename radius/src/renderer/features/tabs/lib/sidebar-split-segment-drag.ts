import type { BrowserTabSelectionOptions } from '@renderer/features/tabs/hooks/use-contentview-runtime'

/**
 * Pointer-down options for one segment of a split row. Grabbing any segment
 * drags the WHOLE split row as one unit: `draggedTabIds` is left unset so it
 * defaults to every leaf, and `dragTabId` stays the row's primary leaf so row
 * keying (reordering, pending drop) matches the slot. The grabbed leaf only
 * drives selection and cell focus. A per-leaf drag would pass
 * `draggedTabIds: [tabId]`, e.g. behind a modifier.
 */
export function splitSegmentPointerDownOptions(
  primaryTabId: number,
  grabbedTabId: number,
  grabbedCellId: string,
): {
  dragTabId: number
  selectTab: { tabId: number; options: BrowserTabSelectionOptions }
} {
  return {
    dragTabId: primaryTabId,
    selectTab: { tabId: grabbedTabId, options: { focusedCellId: grabbedCellId } },
  }
}
