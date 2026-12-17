import type { ScreenRect, TearOutTargetBarLayoutRequest } from '@shared/tabs/tab-tearout'

/**
 * The tear-out target layout a collapsed sidebar publishes: a zero-width bar
 * with no slots. Main evicts its cached layout for a zero-size bar, so a tab
 * dragged from another window can no longer drop into the invisible strip.
 */
export function collapsedSidebarTearOutLayout(tabBarRect: ScreenRect): TearOutTargetBarLayoutRequest {
  return { tabBarRect: { ...tabBarRect, width: 0 }, slots: [], orientation: 'vertical' }
}

/**
 * Decides when the sidebar republishes its tear-out target layout as its
 * slots change. During an in-strip drag (a drag scene that has not lifted into
 * a tear-out) commits re-run the slot effect many times per gesture, and only
 * cross-window hover reads the layout, so those publishes are skipped and one
 * is replayed when the drag scene clears on release. A lifted drag publishes
 * at once: the source window is a re-dock target for its own preview.
 */
export function createDragCommitLayoutPublishGate() {
  let suppressed = false
  return {
    slotsChanged(state: { dragSceneActive: boolean; tornOut: boolean }, publishNow: () => void): void {
      if (state.dragSceneActive && !state.tornOut) {
        suppressed = true
        return
      }
      suppressed = false
      publishNow()
    },
    /** The drag scene cleared. Replays a skipped publish, once. */
    flush(publishOnNextFrame: () => void): void {
      if (!suppressed) return
      suppressed = false
      publishOnNextFrame()
    },
  }
}
