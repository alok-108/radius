import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'

import type { BrowserTab } from '@renderer/features/tabs/hooks/use-contentview-runtime'
import {
  SIDEBAR_LAYOUT_METRICS,
  buildPreparedSidebarDragGeometry,
  findPreparedCollapsedGroupTitleAtPointer,
  isSidebarGroupOrderItemKind,
  readPreparedSidebarGroupBottomClientY,
  readPreparedSidebarGroupTopClientY,
  resolvePreparedSidebarBlockDragComparison,
  resolvePreparedSidebarBlockTargetIndex,
  resolvePreparedSidebarSlotDropTarget,
  resolveSidebarTabHorizontalGeometry,
  sidebarOrderItemKindForGroup,
  sidebarOrderItemReverseReleaseMode,
  sidebarSlotKey as getSidebarSlotKey,
  sidebarSlotTabIds as getSidebarSlotTabIds,
  type PreparedSidebarBlockItem,
  type PreparedSidebarDragGeometry,
  type PreparedSidebarGroupRect,
  type PreparedSidebarRect,
  type PreparedSidebarSlot,
  type SidebarOrderItem,
} from '@renderer/features/tabs/lib/sidebar-layout-model'
import type { SidebarPendingGroupDropProjection } from '@renderer/features/tabs/lib/sidebar-pending-group-drop'
import { recordSidebarDragPerformanceCounter } from '@renderer/features/tabs/lib/sidebar-drag-performance'
import {
  buildPreparedSidebarDragPlacementSlotTable,
  resolvePreparedSidebarDragPlacementSlot,
  sidebarDragPlacementFromDropTarget,
  sidebarDragPlacementKey,
  sidebarDragPlacementSlotBandFromRegion,
  type PreparedSidebarDragPlacementSlot,
  type PreparedSidebarDragPlacementSlotTable,
  type SidebarDragPlacementSlotRegion,
} from '@renderer/features/tabs/lib/sidebar-drag-placement'
import {
  rebasePreparedSidebarDragScenePlacementClientY,
  readPreparedSidebarDragScenePlacementGeometry,
  readPreparedSidebarDragScenePlacementTable,
  resolvePreparedSidebarDragScenePlacementClientY,
  resolvePreparedSidebarDragScenePlacementSlot,
  sidebarDragScenePlacementGeometryKey,
  writePreparedSidebarDragScenePlacementTable,
  type PreparedSidebarDragScene,
  type SidebarDragScenePlacementScope,
} from '@renderer/features/tabs/lib/sidebar-drag-scene'
import {
  getScreenRect,
  readSidebarRowLayoutRect,
  type SidebarScreenRect,
} from '@renderer/features/tabs/lib/sidebar-screen-geometry'
import { setRefMapValue } from '@renderer/features/tabs/lib/sidebar-ref-map'
import {
  collapsedSidebarTearOutLayout,
  createDragCommitLayoutPublishGate,
} from '@renderer/features/tabs/lib/sidebar-tear-out-layout-publish'
import type { TabSlotEntry } from '@renderer/features/tabs/lib/sidebar-tab-slot-entries'
import {
  isProjectFolderTabGroup,
  type SidebarTabGroupSlot,
  type TabGroup,
  type TabGroupMembershipTarget,
} from '@renderer/features/tabs/groups/tab-groups'
import {
  isSidebarDragDebugEnabled,
  logSidebarDragDebug,
} from '@renderer/features/tabs/lib/sidebar-drag-debug-log'

type SidebarDragGeometryCache = {
  groupRects: Map<string, SidebarScreenRect & { tabsY: number }>
  listRect: Pick<SidebarScreenRect, 'width' | 'x' | 'y'> | null
}

type SidebarDragFrameGeometryCache = {
  rafId: number | null
  tabRects: Map<number, DOMRect | null>
}

type SidebarDragItem = SidebarOrderItem

type SidebarPlacementSlotTableScope = 'normal' | 'pinned-group'

type SidebarPlacementSlotTableCacheEntry = {
  key: string
  table: PreparedSidebarDragPlacementSlotTable
}

type SidebarPlacementSlotTableOptions = {
  allowedCollapsedGroupId?: string | null
  bottomExitBufferPx: number
  bottomExitGroupId?: string | null
  canDropOnGroupTitle?: (slot: Extract<PreparedSidebarSlot<TabSlotEntry>, { kind: 'group-title-slot' }>) => boolean
  canDropOnGroupTitleKey?: string
  draggedSlotBoundaryOffsetPx: number
  groupTitleTopEntryInsetPx: number
}

function createFallbackSidebarPlacementSlot(input: {
  dropTarget: { orderIndex: number; targetGroup: TabGroupMembershipTarget }
  isPinnedGroupId?: (groupId: string) => boolean
  pointerClientY: number
}): PreparedSidebarDragPlacementSlot {
  const placement = sidebarDragPlacementFromDropTarget({
    dropTarget: input.dropTarget,
    isPinnedGroupId: input.isPinnedGroupId,
  })
  const region: SidebarDragPlacementSlotRegion =
    placement.kind === 'group' || placement.kind === 'pinned-group'
      ? {
          groupId: placement.groupId,
          kind: 'inside-group-index',
          tabIndex: placement.tabIndex,
        }
      : { kind: 'outside' }
  return {
    band: sidebarDragPlacementSlotBandFromRegion(region),
    dropTarget: input.dropTarget,
    fromY: Number.NEGATIVE_INFINITY,
    key: sidebarDragPlacementKey(placement),
    placement,
    region,
    sampleY: input.pointerClientY,
    toY: Number.POSITIVE_INFINITY,
  }
}

function emptyPreparedSidebarDragGeometry(): PreparedSidebarDragGeometry<TabSlotEntry> {
  return buildPreparedSidebarDragGeometry({
    normalSlots: [],
  })
}

function toPreparedSidebarRect(rect: DOMRect): PreparedSidebarRect {
  return {
    bottom: rect.bottom,
    height: rect.height,
    left: rect.left,
    right: rect.right,
    top: rect.top,
    width: rect.width,
    x: rect.left,
    y: rect.top,
  }
}

function preparedRectToDomRect(rect: PreparedSidebarRect): DOMRect {
  return {
    ...rect,
    x: rect.left,
    y: rect.top,
  } as DOMRect
}

function preparedClientRectToScreenRect(rect: PreparedSidebarRect): SidebarScreenRect {
  return {
    height: Math.round(rect.height),
    width: Math.round(rect.width),
    x: Math.round(window.screenX + rect.left),
    y: Math.round(window.screenY + rect.top),
  }
}

function preparedRectFromBounds(bounds: { bottom: number; top: number }): PreparedSidebarRect {
  const height = bounds.bottom - bounds.top
  return {
    bottom: bounds.bottom,
    height,
    left: 0,
    right: 0,
    top: bounds.top,
    width: 0,
    x: 0,
    y: bounds.top,
  }
}

function summarizePreparedRect(rect: PreparedSidebarRect | DOMRect | null | undefined) {
  return rect
    ? {
        bottom: Math.round(rect.bottom),
        height: Math.round(rect.height),
        left: Math.round(rect.left),
        right: Math.round(rect.right),
        top: Math.round(rect.top),
        width: Math.round(rect.width),
      }
    : null
}

function summarizePreparedBlockItems(
  items: readonly PreparedSidebarBlockItem[],
  draggedItemId?: string,
) {
  return items.slice(0, 40).map((item, index) => ({
    id: item.id,
    index,
    isDragged: item.id === draggedItemId,
    kind: item.kind,
    midpoint: Math.round(item.orderMidpointY),
    orderMidpoint: Math.round(item.orderMidpointY),
    rectMidpoint: Math.round(item.rect.top + item.rect.height / 2),
    orderSize: item.orderSize,
    reverseReleaseMode: item.reverseReleaseMode,
    rect: summarizePreparedRect(item.rect),
    tabIds: item.tabIds,
  }))
}

function summarizeCrossedBlockItems(input: {
  blockItems: readonly PreparedSidebarBlockItem[]
  direction: 'down' | 'up'
  draggedBounds: { bottom: number; top: number }
  fallbackDraggedItem?: PreparedSidebarBlockItem | null
  draggedItemId: string
}) {
  const draggedItem =
    input.blockItems.find((item) => item.id === input.draggedItemId) ??
    input.fallbackDraggedItem ??
    null
  const dragComparison = resolvePreparedSidebarBlockDragComparison(input)
  return input.blockItems
    .filter((item) => item.id !== input.draggedItemId)
    .map((item, index) => {
      const compareOrderMidpoints =
        draggedItem !== null &&
        isSidebarGroupOrderItemKind(draggedItem.kind) &&
        dragComparison.draggedUsesOrderMidpoint
      const draggedComparisonY = compareOrderMidpoints
        ? dragComparison.draggedComparisonY
        : dragComparison.draggedLeadingEdgeY
      const midpoint = compareOrderMidpoints
        ? item.orderMidpointY
        : item.rect.top + item.rect.height / 2
      const crossed = input.direction === 'up'
        ? draggedComparisonY < midpoint
        : draggedComparisonY > midpoint
      return {
        compareOrderMidpoints,
        crossed,
        draggedComparisonY: Math.round(draggedComparisonY),
        draggedLeadingEdge: Math.round(dragComparison.draggedLeadingEdgeY),
        draggedOrderMidpoint: Math.round(dragComparison.draggedOrderMidpointY),
        draggedUsesOrderMidpoint: dragComparison.draggedUsesOrderMidpoint,
        id: item.id,
        index,
        kind: item.kind,
        midpoint: Math.round(midpoint),
        orderMidpoint: Math.round(item.orderMidpointY),
        rectMidpoint: Math.round(item.rect.top + item.rect.height / 2),
        orderSize: item.orderSize,
        reverseReleaseMode: item.reverseReleaseMode,
        tabIds: item.tabIds,
      }
    })
    .filter((item) => item.crossed)
    .slice(0, 40)
}

function summarizeSidebarSlot(slot: SidebarTabGroupSlot<TabSlotEntry>) {
  return {
    key: getSidebarSlotKey(slot),
    kind: slot.kind,
    tabIds: getSidebarSlotTabIds(slot, (entry) => entry.leaves.map((leaf) => leaf.tabId)),
    groupId: slot.kind === 'group-title-slot' || slot.kind === 'group-tab-slot'
      ? slot.group.id
      : null,
  }
}

function summarizeIds(ids: readonly number[], limit = 8) {
  return {
    count: ids.length,
    first: ids.slice(0, limit),
    last: ids.length > limit ? ids.slice(-limit) : [],
  }
}

function buildPreparedGroupRects(
  slots: readonly PreparedSidebarSlot<TabSlotEntry>[],
  groupRowElements: ReadonlyMap<string, ReadonlySet<HTMLElement>> = new Map(),
): Map<string, PreparedSidebarGroupRect> {
  const groupRects = new Map<string, PreparedSidebarGroupRect>()
  const groupById = new Map<string, TabGroup>()
  for (const slot of slots) {
    if (slot.kind !== 'group-title-slot') continue
    groupById.set(slot.group.id, slot.group)
    const groupSlots = slots.filter((candidate) => (
      candidate.kind === 'group-title-slot' || candidate.kind === 'group-tab-slot'
    ) && candidate.group.id === slot.group.id)
    if (groupSlots.length === 0) continue
    const left = Math.min(...groupSlots.map((candidate) => candidate.rect.left))
    const top = Math.min(...groupSlots.map((candidate) => candidate.rect.top))
    const right = Math.max(...groupSlots.map((candidate) => candidate.rect.right))
    const bottom = Math.max(...groupSlots.map((candidate) => candidate.rect.bottom))
    const firstTabRect = groupSlots.find((candidate) => candidate.kind === 'group-tab-slot')?.rect
    groupRects.set(slot.group.id, {
      bottom,
      height: bottom - top,
      left,
      right,
      tabsY: firstTabRect?.top ?? slot.rect.top + slot.rect.height + SIDEBAR_LAYOUT_METRICS.groupedRowGap,
      top,
      width: right - left,
      x: left,
      y: top,
    })
  }
  for (const [groupId, elements] of groupRowElements) {
    const baseRect = groupRects.get(groupId)
    if (!baseRect) continue
    const group = groupById.get(groupId) ?? null
    if (
      !group ||
      group.tabIds.length > 0 ||
      !isProjectFolderTabGroup(group)
    ) {
      continue
    }
    let left = baseRect.left
    let top = baseRect.top
    let right = baseRect.right
    let bottom = baseRect.bottom
    for (const element of elements) {
      const rowKind = element.dataset.rowKind
      if (rowKind !== 'group-header' && rowKind !== 'group-tab' && rowKind !== 'group-empty') continue
      const rect = toPreparedSidebarRect(readStableElementClientRect(element))
      left = Math.min(left, rect.left)
      top = Math.min(top, rect.top)
      right = Math.max(right, rect.right)
      bottom = Math.max(bottom, rect.bottom)
    }
    groupRects.set(groupId, {
      ...baseRect,
      bottom,
      height: bottom - top,
      left,
      right,
      top,
      width: right - left,
      x: left,
      y: top,
    })
  }
  return groupRects
}

function resolvePreparedBlockOrderMidpointY(
  item: SidebarDragItem,
  rect: PreparedSidebarRect | PreparedSidebarGroupRect,
): number {
  if (
    isSidebarGroupOrderItemKind(item.kind) &&
    item.orderSize === 1 &&
    'tabsY' in rect &&
    rect.height > SIDEBAR_LAYOUT_METRICS.groupedHeight + SIDEBAR_LAYOUT_METRICS.groupedRowGap
  ) {
    const slotHeight = item.tabIds.length === 0
      ? SIDEBAR_LAYOUT_METRICS.groupEmptyHeight
      : SIDEBAR_LAYOUT_METRICS.groupedHeight
    return rect.tabsY + slotHeight / 2
  }
  return rect.top + rect.height / 2
}

function resolveFallbackDraggedBlockOrderMidpointY(
  item: SidebarDragItem,
  bounds: { bottom: number; top: number },
): number {
  if (isSidebarGroupOrderItemKind(item.kind) && item.orderSize === 1) {
    const slotHeight = item.tabIds.length === 0
      ? SIDEBAR_LAYOUT_METRICS.groupEmptyHeight
      : SIDEBAR_LAYOUT_METRICS.groupedHeight
    return bounds.top +
      SIDEBAR_LAYOUT_METRICS.groupedHeight +
      SIDEBAR_LAYOUT_METRICS.groupedRowGap +
      slotHeight / 2
  }
  return bounds.top + (bounds.bottom - bounds.top) / 2
}

function createFallbackDraggedBlockItem(input: {
  draggedBounds: { bottom: number; top: number }
  draggedItem: SidebarDragItem | null | undefined
  groupRects: ReadonlyMap<string, PreparedSidebarGroupRect>
}): PreparedSidebarBlockItem | null {
  if (!input.draggedItem) return null
  const groupId = input.draggedItem.id.startsWith('group:')
    ? input.draggedItem.id.slice('group:'.length)
    : null
  const groupRect = groupId ? input.groupRects.get(groupId) ?? null : null
  const rect = groupRect ?? preparedRectFromBounds(input.draggedBounds)
  return {
    id: input.draggedItem.id,
    kind: input.draggedItem.kind,
    orderMidpointY: groupRect
      ? resolvePreparedBlockOrderMidpointY(input.draggedItem, groupRect)
      : resolveFallbackDraggedBlockOrderMidpointY(input.draggedItem, input.draggedBounds),
    orderSize: input.draggedItem.orderSize,
    reverseReleaseMode: input.draggedItem.reverseReleaseMode,
    rect,
    tabIds: input.draggedItem.tabIds,
  }
}

function readStableElementClientRect(element: HTMLElement): DOMRect {
  const layoutRect = readSidebarRowLayoutRect(element)
  recordSidebarDragPerformanceCounter('domRectReads')
  const measuredRect = element.getBoundingClientRect()
  const width = element.offsetWidth || measuredRect.width
  const height = element.offsetHeight || measuredRect.height
  return {
    ...measuredRect,
    bottom: layoutRect.top + height,
    height,
    left: layoutRect.left,
    right: layoutRect.left + width,
    top: layoutRect.top,
    width,
    x: layoutRect.left,
    y: layoutRect.top,
  } as DOMRect
}

type UseSidebarDragGeometryOptions = {
  hoverInsertionState: unknown
  pendingGroupDrop: SidebarPendingGroupDropProjection | null
  pendingGroupDropRef: RefObject<SidebarPendingGroupDropProjection | null>
  pinnedGroupSidebarSlots?: readonly SidebarTabGroupSlot<TabSlotEntry>[]
  sidebarDragSceneRef: RefObject<PreparedSidebarDragScene<TabSlotEntry> | null>
  sidebarSlots: readonly SidebarTabGroupSlot<TabSlotEntry>[]
  sidebarWidth: number
  tabGroupIdByTabIdRef: RefObject<Map<number, string | null>>
  tabGroups: readonly TabGroup[]
  tabs: readonly BrowserTab[]
  tabSlotEntries: readonly TabSlotEntry[]
  tornOutGroupId: string | null
  tornOutTabId: number | null
}

export function useSidebarDragGeometry({
  hoverInsertionState,
  pendingGroupDrop,
  pendingGroupDropRef,
  pinnedGroupSidebarSlots = [],
  sidebarDragSceneRef,
  sidebarSlots,
  sidebarWidth,
  tabGroupIdByTabIdRef,
  tabGroups,
  tabs,
  tabSlotEntries,
  tornOutGroupId,
  tornOutTabId,
}: UseSidebarDragGeometryOptions) {
  const stripRef = useRef<HTMLUListElement>(null)
  const tabElementRefs = useRef(new Map<number, HTMLElement>())
  const sidebarRowElementRefs = useRef(new Map<string, HTMLElement>())
  const sidebarGroupRowElementRefs = useRef(new Map<string, Set<HTMLElement>>())
  const sidebarItemElementRefs = useRef(new Map<string, HTMLElement>())
  const sidebarSlotElementRefs = useRef(new Map<string, HTMLElement>())
  const sidebarSlotsRef = useRef<SidebarTabGroupSlot<TabSlotEntry>[]>([])
  const pinnedGroupSidebarSlotsRef = useRef<SidebarTabGroupSlot<TabSlotEntry>[]>([])
  const tabSlotEntriesRef = useRef<TabSlotEntry[]>([])
  const sidebarDragGeometryRef = useRef<SidebarDragGeometryCache>({
    groupRects: new Map(),
    listRect: null,
  })
  const preparedSidebarDragGeometryRef = useRef<PreparedSidebarDragGeometry<TabSlotEntry>>(
    emptyPreparedSidebarDragGeometry(),
  )
  const stableSidebarBlockTargetItemsRef = useRef<PreparedSidebarBlockItem[] | null>(null)
  const preparedSidebarDragGeometryVersionRef = useRef(0)
  const sidebarPlacementSlotTableCacheRef = useRef<SidebarPlacementSlotTableCacheEntry | null>(null)
  const sidebarDragFrameGeometryRef = useRef<SidebarDragFrameGeometryCache>({
    rafId: null,
    tabRects: new Map(),
  })
  const lastGeometryDebugSignatureRef = useRef<string | null>(null)
  const lastPublishedLayoutDebugSignatureRef = useRef<string | null>(null)
  const publishTabsRef = useRef(tabs)

  sidebarSlotsRef.current = [...sidebarSlots]
  pinnedGroupSidebarSlotsRef.current = [...pinnedGroupSidebarSlots]
  tabSlotEntriesRef.current = [...tabSlotEntries]
  publishTabsRef.current = tabs

  const setTabElementRef = useCallback((tabId: number, element: HTMLElement | null) => {
    setRefMapValue(tabElementRefs.current, tabId, element)
  }, [])
  const setSidebarRowElementRef = useCallback((rowId: string, element: HTMLElement | null) => {
    const previous = sidebarRowElementRefs.current.get(rowId) ?? null
    if (previous && previous !== element) {
      const previousGroupId = previous.dataset.groupId
      if (previousGroupId) {
        const groupElements = sidebarGroupRowElementRefs.current.get(previousGroupId)
        groupElements?.delete(previous)
        if (groupElements?.size === 0) {
          sidebarGroupRowElementRefs.current.delete(previousGroupId)
        }
      }
    }
    if (element) {
      const groupId = element.dataset.groupId
      if (groupId) {
        let groupElements = sidebarGroupRowElementRefs.current.get(groupId)
        if (!groupElements) {
          groupElements = new Set()
          sidebarGroupRowElementRefs.current.set(groupId, groupElements)
        }
        groupElements.add(element)
      }
    }
    setRefMapValue(sidebarRowElementRefs.current, rowId, element)
  }, [])
  const setSidebarItemElementRef = useCallback((itemId: string, element: HTMLElement | null) => {
    setRefMapValue(sidebarItemElementRefs.current, itemId, element)
  }, [])
  const setSidebarSlotElementRef = useCallback((slotId: string, element: HTMLElement | null) => {
    setRefMapValue(sidebarSlotElementRefs.current, slotId, element)
  }, [])

  const clearSidebarDragFrameGeometry = useCallback(() => {
    const frameCache = sidebarDragFrameGeometryRef.current
    frameCache.rafId = null
    frameCache.tabRects.clear()
  }, [])

  const scheduleSidebarDragFrameGeometryClear = useCallback(() => {
    const frameCache = sidebarDragFrameGeometryRef.current
    if (frameCache.rafId !== null) return
    frameCache.rafId = window.requestAnimationFrame(clearSidebarDragFrameGeometry)
  }, [clearSidebarDragFrameGeometry])

  const readCachedTabClientRect = useCallback((tabId: number): DOMRect | null => {
    const frameCache = sidebarDragFrameGeometryRef.current
    if (frameCache.tabRects.has(tabId)) {
      return frameCache.tabRects.get(tabId) ?? null
    }
    scheduleSidebarDragFrameGeometryClear()
    const element = tabElementRefs.current.get(tabId)
    recordSidebarDragPerformanceCounter('domRectReads')
    const rect = element?.getBoundingClientRect() ?? null
    frameCache.tabRects.set(tabId, rect)
    return rect
  }, [scheduleSidebarDragFrameGeometryClear])

  const freezeSidebarBlockTargetGeometry = useCallback(() => {
    stableSidebarBlockTargetItemsRef.current = preparedSidebarDragGeometryRef.current.blockItems.map((item) => ({
      ...item,
      orderMidpointY: item.orderMidpointY,
      rect: { ...item.rect },
      tabIds: [...item.tabIds],
    }))
  }, [])

  const clearSidebarBlockTargetGeometry = useCallback(() => {
    stableSidebarBlockTargetItemsRef.current = null
  }, [])

  const readSidebarDragHitTestGeometry = useCallback(() => {
    return readPreparedSidebarDragScenePlacementGeometry(
      sidebarDragSceneRef.current,
      preparedSidebarDragGeometryRef.current,
    )
  }, [sidebarDragSceneRef])

  const readPreparedSidebarDragGeometrySnapshot = useCallback(() => {
    return preparedSidebarDragGeometryRef.current
  }, [])

  const readSidebarDragPlacementClientY = useCallback((
    scope: SidebarDragScenePlacementScope,
    clientY: number,
  ) => {
    return resolvePreparedSidebarDragScenePlacementClientY(
      sidebarDragSceneRef.current,
      preparedSidebarDragGeometryRef.current,
      scope,
      clientY,
    )
  }, [sidebarDragSceneRef])

  const rebaseSidebarDragPlacementClientY = useCallback((
    scope: SidebarDragScenePlacementScope,
    capturedClientY: number,
  ) => {
    return rebasePreparedSidebarDragScenePlacementClientY(
      sidebarDragSceneRef.current,
      preparedSidebarDragGeometryRef.current,
      scope,
      capturedClientY,
    )
  }, [sidebarDragSceneRef])

  const readSidebarGroupPlacementScope = useCallback((
    groupId: string,
  ): SidebarDragScenePlacementScope => {
    const placementGeometry = readSidebarDragHitTestGeometry()
    return placementGeometry.pinnedGroupSlots.some((slot) => (
      slot.kind === 'group-title-slot' || slot.kind === 'group-tab-slot'
    ) && slot.group.id === groupId)
      ? 'pinned-group'
      : 'normal'
  }, [readSidebarDragHitTestGeometry])

  const buildSidebarDragItems = useCallback((): SidebarDragItem[] => {
    const visibleTabIdsForDrag = new Set(tabs.map((tab) => tab.tabId))
    const visibleSlotLeafIds = (slot: Pick<TabSlotEntry, 'leaves'>) =>
      slot.leaves
        .map((leaf) => leaf.tabId)
        .filter((tabId) => visibleTabIdsForDrag.has(tabId))

    const visitedGroupIds = new Set<string>()
    const items: SidebarDragItem[] = []
    for (const slot of sidebarSlotsRef.current) {
      if (slot.kind === 'group-title-slot') {
        if (slot.group.pinned || visitedGroupIds.has(slot.group.id)) continue
        visitedGroupIds.add(slot.group.id)
        const fallbackGroupItemKind = sidebarOrderItemKindForGroup(slot.group)
        const liveGroupTabIds: number[] = []
        const seenGroupTabIds = new Set<number>()
        for (const entry of slot.tabs) {
          for (const tabId of visibleSlotLeafIds(entry)) {
            if (seenGroupTabIds.has(tabId)) continue
            seenGroupTabIds.add(tabId)
            liveGroupTabIds.push(tabId)
          }
        }
        if (liveGroupTabIds.length > 0 || fallbackGroupItemKind === 'empty-folder-group') {
          const kind = liveGroupTabIds.length > 0 ? 'group' : fallbackGroupItemKind
          const orderSize = liveGroupTabIds.length > 0 ? liveGroupTabIds.length : 1
          items.push({
            id: `group:${slot.group.id}`,
            kind,
            orderSize,
            reverseReleaseMode: sidebarOrderItemReverseReleaseMode(kind),
            tabIds: liveGroupTabIds,
          })
        }
        continue
      }
      if (slot.kind === 'group-tab-slot') continue

      const primaryTabId = slot.entry.leaves[0]?.tabId
      if (primaryTabId === undefined) continue
      if (!visibleTabIdsForDrag.has(primaryTabId)) continue
      const tabIds = visibleSlotLeafIds(slot.entry)
      items.push({
        id: `slot:${slot.entry.slotId}`,
        kind: 'tab-slot',
        orderSize: Math.max(1, tabIds.length),
        reverseReleaseMode: sidebarOrderItemReverseReleaseMode('tab-slot'),
        tabIds,
      })
    }
    return items
  }, [tabs])

  const refreshSidebarDragGeometry = useCallback(() => {
    recordSidebarDragPerformanceCounter('domRectReads')
    const listClientRect = stripRef.current?.getBoundingClientRect() ?? null
    const listPreparedRect = listClientRect ? toPreparedSidebarRect(listClientRect) : null
    const expectedNormalSlotSummaries = isSidebarDragDebugEnabled()
      ? sidebarSlotsRef.current.map(summarizeSidebarSlot)
      : []
    const expectedPinnedGroupSlotSummaries = isSidebarDragDebugEnabled()
      ? pinnedGroupSidebarSlotsRef.current.map(summarizeSidebarSlot)
      : []
    const missingNormalSlotKeys: string[] = []
    const missingPinnedGroupSlotKeys: string[] = []
    const prepareSlot = (
      missingKeys: string[],
      slot: SidebarTabGroupSlot<TabSlotEntry>,
    ): PreparedSidebarSlot<TabSlotEntry> | null => {
      const key = getSidebarSlotKey(slot)
      const element = sidebarSlotElementRefs.current.get(key)
      if (!element) {
        missingKeys.push(key)
        return null
      }
      let rect = toPreparedSidebarRect(readStableElementClientRect(element))
      if (
        slot.kind === 'group-title-slot' &&
        slot.group.tabIds.length === 0 &&
        isProjectFolderTabGroup(slot.group)
      ) {
        let emptyRow: HTMLElement | undefined
        const groupRows = sidebarGroupRowElementRefs.current.get(slot.group.id)
        if (groupRows) {
          for (const candidate of groupRows) {
            if (candidate.dataset.rowKind !== 'group-empty') continue
            emptyRow = candidate
            break
          }
        }
        if (emptyRow) {
          const emptyRect = toPreparedSidebarRect(readStableElementClientRect(emptyRow))
          const left = Math.min(rect.left, emptyRect.left)
          const top = Math.min(rect.top, emptyRect.top)
          const right = Math.max(rect.right, emptyRect.right)
          const bottom = Math.max(rect.bottom, emptyRect.bottom)
          rect = {
            bottom,
            height: bottom - top,
            left,
            right,
            top,
            width: right - left,
          }
        }
      }
      return {
        ...slot,
        key,
        rect,
        tabIds: getSidebarSlotTabIds(
          slot,
          (entry) => entry.leaves.map((leaf) => leaf.tabId),
        ),
      }
    }
    const normalSlots = sidebarSlotsRef.current
      .map((slot) => prepareSlot(missingNormalSlotKeys, slot))
      .filter((slot): slot is PreparedSidebarSlot<TabSlotEntry> => Boolean(slot))
    const pinnedGroupSlots = pinnedGroupSidebarSlotsRef.current
      .map((slot) => prepareSlot(missingPinnedGroupSlotKeys, slot))
      .filter((slot): slot is PreparedSidebarSlot<TabSlotEntry> => Boolean(slot))
    const preparedGroupRects = buildPreparedGroupRects(
      [...pinnedGroupSlots, ...normalSlots],
      sidebarGroupRowElementRefs.current,
    )
    const blockItems: PreparedSidebarBlockItem[] = []
    const missingBlockItemIds: string[] = []
    for (const item of buildSidebarDragItems()) {
      const rect: PreparedSidebarRect | PreparedSidebarGroupRect | null = isSidebarGroupOrderItemKind(item.kind)
        ? preparedGroupRects.get(item.id.slice('group:'.length)) ?? null
        : (() => {
            const element = sidebarItemElementRefs.current.get(item.id)
            return element ? toPreparedSidebarRect(readStableElementClientRect(element)) : null
          })()
      if (!rect) {
        missingBlockItemIds.push(item.id)
        continue
      }
      blockItems.push({
        id: item.id,
        kind: item.kind,
        orderMidpointY: resolvePreparedBlockOrderMidpointY(item, rect),
        orderSize: item.orderSize,
        reverseReleaseMode: item.reverseReleaseMode,
        rect,
        tabIds: item.tabIds,
      })
    }
    const preparedGeometry = buildPreparedSidebarDragGeometry({
      blockItems,
      groupRects: preparedGroupRects,
      listRect: listPreparedRect,
      normalSlots,
      pinnedGroupSlots,
    })
    preparedSidebarDragGeometryRef.current = preparedGeometry
    preparedSidebarDragGeometryVersionRef.current += 1
    sidebarPlacementSlotTableCacheRef.current = null

    const groupRects: SidebarDragGeometryCache['groupRects'] = new Map()
    for (const [groupId, rect] of preparedGeometry.groupRects) {
      const screenRect = preparedClientRectToScreenRect(rect)
      groupRects.set(groupId, {
        ...screenRect,
        tabsY: Math.round(window.screenY + rect.tabsY),
      })
    }
    sidebarDragGeometryRef.current = {
      groupRects,
      listRect: preparedGeometry.listRect
        ? preparedClientRectToScreenRect(preparedGeometry.listRect)
        : null,
    }

    if (isSidebarDragDebugEnabled()) {
      const visibleTabIds = tabs.map((tab) => tab.tabId)
      const measuredNormalKeys = normalSlots.map((slot) => slot.key)
      const measuredPinnedKeys = pinnedGroupSlots.map((slot) => slot.key)
      const signature = JSON.stringify({
        version: preparedSidebarDragGeometryVersionRef.current,
        visibleTabIds,
        normalKeys: measuredNormalKeys,
        pinnedKeys: measuredPinnedKeys,
        missingNormalSlotKeys,
        missingPinnedGroupSlotKeys,
        missingBlockItemIds,
        width: listPreparedRect ? Math.round(listPreparedRect.width) : null,
      })
      const shouldLog =
        signature !== lastGeometryDebugSignatureRef.current ||
        missingNormalSlotKeys.length > 0 ||
        missingPinnedGroupSlotKeys.length > 0 ||
        missingBlockItemIds.length > 0
      if (shouldLog) {
        lastGeometryDebugSignatureRef.current = signature
        logSidebarDragDebug('geometry:refresh', {
          blockItemCount: blockItems.length,
          expectedNormalSlotCount: sidebarSlotsRef.current.length,
          expectedNormalSlots: expectedNormalSlotSummaries.slice(0, 16),
          expectedPinnedGroupSlotCount: pinnedGroupSidebarSlotsRef.current.length,
          expectedPinnedGroupSlots: expectedPinnedGroupSlotSummaries.slice(0, 16),
          groupRectCount: preparedGeometry.groupRects.size,
          listRect: summarizePreparedRect(preparedGeometry.listRect),
          measuredNormalSlotCount: normalSlots.length,
          measuredNormalSlots: normalSlots.slice(0, 16).map((slot) => ({
            groupId: slot.kind === 'group-title-slot' || slot.kind === 'group-tab-slot'
              ? slot.group.id
              : null,
            key: slot.key,
            kind: slot.kind,
            rect: summarizePreparedRect(slot.rect),
            tabIds: slot.tabIds,
          })),
          measuredPinnedGroupSlotCount: pinnedGroupSlots.length,
          missingBlockItemIds: missingBlockItemIds.slice(0, 16),
          missingNormalSlotKeys: missingNormalSlotKeys.slice(0, 16),
          missingPinnedGroupSlotKeys: missingPinnedGroupSlotKeys.slice(0, 16),
          tabIds: summarizeIds(visibleTabIds),
          version: preparedSidebarDragGeometryVersionRef.current,
        })
      }
    }
  }, [buildSidebarDragItems, tabs])

  const publishLayoutNow = useCallback(() => {
    const strip = stripRef.current
    if (!strip) return
    recordSidebarDragPerformanceCounter('domRectReads')
    const stripRect = strip.getBoundingClientRect()
    const tabBarRect = getScreenRect(stripRect)
    if (strip.closest('.tabs-sidebar')?.getAttribute('data-collapsed') === 'true') {
      window.browserShell.publishTearOutTargetBarLayout(collapsedSidebarTearOutLayout(tabBarRect))
      return
    }
    // Entry-aligned publish: one slot per visual row (a split row is one
    // entry carrying every leaf tabId), so main's midpoint hit-test yields
    // entry indexes and consumers can convert them to tab-strip indexes
    // via the published `tabIds`.
    const slots: Array<{
      tabId: number
      tabIds: number[]
      rect: ReturnType<typeof getScreenRect>
    }> = []
    const publishedTabIds = new Set<number>()
    for (const entry of tabSlotEntriesRef.current) {
      const entryTabIds = entry.leaves.length > 0
        ? entry.leaves.map((leaf) => leaf.tabId)
        : [entry.tab.tabId]
      const anchorTabId = entryTabIds.find((tabId) => tabElementRefs.current.has(tabId))
      if (anchorTabId === undefined) continue
      if (entryTabIds.some((tabId) => publishedTabIds.has(tabId))) continue
      const element = tabElementRefs.current.get(anchorTabId)
      if (!element) continue
      recordSidebarDragPerformanceCounter('domRectReads')
      const rect = element.getBoundingClientRect()
      if (rect.height < 4) continue
      for (const tabId of entryTabIds) publishedTabIds.add(tabId)
      slots.push({
        tabId: anchorTabId,
        tabIds: entryTabIds,
        rect: getScreenRect(rect),
      })
    }
    window.browserShell.publishTearOutTargetBarLayout({
      tabBarRect,
      slots,
      orientation: 'vertical',
    })
    if (isSidebarDragDebugEnabled()) {
      const coveredTabIds = [...publishedTabIds]
      const missingTabIds = publishTabsRef.current
        .map((tab) => tab.tabId)
        .filter((tabId) => !publishedTabIds.has(tabId))
      const signature = JSON.stringify({
        missingTabIds,
        publishedTabIds: coveredTabIds,
        tabBarRect,
      })
      if (signature !== lastPublishedLayoutDebugSignatureRef.current || missingTabIds.length > 0) {
        lastPublishedLayoutDebugSignatureRef.current = signature
        logSidebarDragDebug('geometry:publish-target-layout', {
          missingTabIds: summarizeIds(missingTabIds),
          orientation: 'vertical',
          publishedSlots: slots.slice(0, 16),
          publishedTabIds: summarizeIds(coveredTabIds),
          tabBarRect,
          totalTabs: publishTabsRef.current.length,
        })
      }
    }
  }, [])

  // A cross-window hover just entered this strip: the source drag is now
  // hit-testing against this window's cached layout in main, which may be
  // up to its staleness window (5s) old. Re-publish immediately so the
  // insertion-index math runs against fresh geometry.
  useEffect(() => {
    return window.browserShell.onTearOutTargetHoverEnter((event) => {
      if ((event.orientation ?? 'horizontal') !== 'vertical') return
      publishLayoutNow()
    })
  }, [publishLayoutNow])

  // While an in-window strip drag is active (prepared scene, not lifted into
  // a native tear-out), structural-fallback commits re-run the slot-change
  // effect below many times per gesture. The published tear-out target layout
  // only feeds CROSS-WINDOW hover consumers, which cannot be hovering this
  // strip mid-gesture (the hover-enter republish above covers them the moment
  // one arrives), so skip those publishes and flush once when the drag scene
  // clears on release. Lift (tornOut*) publishes immediately: the source
  // window is a re-dock target for its own torn-out preview.
  const [dragCommitLayoutPublishGate] = useState(createDragCommitLayoutPublishGate)
  const flushSuppressedTearOutLayoutPublish = useCallback(() => {
    // The release commit renders after the synchronous scene clear; defer a
    // frame so the rect reads observe the committed row order.
    dragCommitLayoutPublishGate.flush(() => window.requestAnimationFrame(() => publishLayoutNow()))
  }, [dragCommitLayoutPublishGate, publishLayoutNow])

  useEffect(() => {
    const strip = stripRef.current
    if (!strip) return
    const frameCache = sidebarDragFrameGeometryRef.current
    let publishTimerId: number | null = null
    const schedulePublishedLayout = () => {
      if (publishTimerId !== null) window.clearTimeout(publishTimerId)
      // Row close/create bursts do not need synchronous drag geometry. Local
      // pointer-down refreshes prepared geometry explicitly; this publication
      // only keeps cross-window tear-out targets fresh, so debounce forced
      // layout reads behind the mutation burst.
      publishTimerId = window.setTimeout(() => {
        publishTimerId = null
        publishLayoutNow()
      }, 160)
    }
    schedulePublishedLayout()
    const ro = new ResizeObserver(schedulePublishedLayout)
    ro.observe(strip)
    const sidebar = strip.closest('.tabs-sidebar')
    const visibilityObserver = new MutationObserver(() => {
      if (sidebar?.getAttribute('data-collapsed') === 'true') {
        if (publishTimerId !== null) window.clearTimeout(publishTimerId)
        publishTimerId = null
        publishLayoutNow()
      } else {
        schedulePublishedLayout()
      }
    })
    if (sidebar) visibilityObserver.observe(sidebar, { attributes: true, attributeFilter: ['data-collapsed'] })
    const scrollParent = strip.parentElement
    scrollParent?.addEventListener('scroll', schedulePublishedLayout, { passive: true })
    // The pinned groups section CSS-transitions its flow size (height/margin)
    // during group pin/unpin previews, which moves the whole strip below it.
    // Slot-change refreshes fire one frame into that transition and bake
    // mid-flight positions into the prepared rects, so refresh again once the
    // section settles. Transition events bubble to the scroll parent.
    const handleSectionFlowTransitionSettled = (event: TransitionEvent) => {
      const target = event.target as HTMLElement | null
      if (!target?.classList?.contains('tabs-sidebar__pinned-groups-section')) return
      schedulePublishedLayout()
    }
    scrollParent?.addEventListener('transitionend', handleSectionFlowTransitionSettled)
    scrollParent?.addEventListener('transitioncancel', handleSectionFlowTransitionSettled)
    window.addEventListener('resize', schedulePublishedLayout)
    let lastScreenX = window.screenX
    let lastScreenY = window.screenY
    const pollIntervalId = window.setInterval(() => {
      if (window.screenX !== lastScreenX || window.screenY !== lastScreenY) {
        lastScreenX = window.screenX
        lastScreenY = window.screenY
        schedulePublishedLayout()
      }
    }, 200)
    return () => {
      ro.disconnect()
      visibilityObserver.disconnect()
      scrollParent?.removeEventListener('scroll', schedulePublishedLayout)
      scrollParent?.removeEventListener('transitionend', handleSectionFlowTransitionSettled)
      scrollParent?.removeEventListener('transitioncancel', handleSectionFlowTransitionSettled)
      window.removeEventListener('resize', schedulePublishedLayout)
      window.clearInterval(pollIntervalId)
      if (publishTimerId !== null) window.clearTimeout(publishTimerId)
      if (frameCache.rafId !== null) {
        window.cancelAnimationFrame(frameCache.rafId)
        frameCache.rafId = null
      }
    }
  }, [publishLayoutNow])

  useEffect(() => {
    dragCommitLayoutPublishGate.slotsChanged({
      dragSceneActive: sidebarDragSceneRef.current !== null,
      tornOut: tornOutTabId !== null || tornOutGroupId !== null,
    }, publishLayoutNow)
    window.requestAnimationFrame(refreshSidebarDragGeometry)
  }, [
    dragCommitLayoutPublishGate,
    hoverInsertionState,
    pendingGroupDrop,
    pinnedGroupSidebarSlots,
    publishLayoutNow,
    refreshSidebarDragGeometry,
    sidebarDragSceneRef,
    sidebarSlots,
    sidebarWidth,
    tabGroups,
    tabSlotEntries,
    tabs,
    tornOutGroupId,
    tornOutTabId,
  ])

  const readDraggedTabSlotScreenRect = useCallback(
    (tabId: number): { x: number; y: number; width: number; height: number } | null => {
      const rect = readCachedTabClientRect(tabId)
      if (!rect) return null
      return getScreenRect(rect)
    },
    [readCachedTabClientRect],
  )

  const readGroupedDropSlotScreenRect = useCallback(
    (
      groupId: string,
      slotIndex = 0,
    ): { x: number; y: number; width: number; height: number } | null => {
      const groupRect = sidebarDragGeometryRef.current.groupRects.get(groupId)
      if (!groupRect) return null
      const horizontalGeometry = resolveSidebarTabHorizontalGeometry({
        base: 'group-row',
        baseWidth: groupRect.width,
        baseX: groupRect.x,
        shape: 'grouped',
      })
      return {
        x: Math.round(horizontalGeometry.x),
        y: Math.round(
          groupRect.tabsY +
          slotIndex * (SIDEBAR_LAYOUT_METRICS.groupedHeight + SIDEBAR_LAYOUT_METRICS.groupedRowGap),
        ),
        width: Math.round(horizontalGeometry.width),
        height: SIDEBAR_LAYOUT_METRICS.groupedHeight,
      }
    },
    [],
  )

  const readNormalSidebarSlotScreenRect = useCallback(
    (top?: number): { x: number; y: number; width: number; height: number } | null => {
      const listRect = sidebarDragGeometryRef.current.listRect
      if (!listRect) return null
      const horizontalGeometry = resolveSidebarTabHorizontalGeometry({
        base: 'section',
        baseWidth: listRect.width,
        baseX: listRect.x,
        shape: 'normal',
      })
      return {
        x: Math.round(horizontalGeometry.x),
        y: Math.round(top ?? listRect.y),
        width: Math.round(horizontalGeometry.width),
        height: SIDEBAR_LAYOUT_METRICS.normalHeight,
      }
    },
    [],
  )

  const readSidebarListClientRect = useCallback((): DOMRect | null => {
    const rect = preparedSidebarDragGeometryRef.current.listRect
    return rect ? preparedRectToDomRect(rect) : null
  }, [])

  const readStableDraggedTabSlotScreenRect = useCallback(
    (tabId: number): { x: number; y: number; width: number; height: number } | null => {
      const liveRect = readDraggedTabSlotScreenRect(tabId)
      const groupId = tabGroupIdByTabIdRef.current.get(tabId) ?? null
      const stableRect = groupId
        ? readGroupedDropSlotScreenRect(
          groupId,
          Math.max(
            0,
            tabGroups.find((group) => group.id === groupId)?.tabIds.filter((candidate) => candidate !== tabId).length ?? 0,
          ),
        )
        : readNormalSidebarSlotScreenRect(liveRect?.y)
      return stableRect ?? liveRect
    },
    [readDraggedTabSlotScreenRect, readGroupedDropSlotScreenRect, readNormalSidebarSlotScreenRect, tabGroupIdByTabIdRef, tabGroups],
  )

  const readDragPreviewTargetScreenRect = useCallback(
    (tabId: number): { x: number; y: number; width: number; height: number } | null => {
      const pending = pendingGroupDropRef.current
      if (pending?.tabId !== tabId) {
        return readStableDraggedTabSlotScreenRect(tabId)
      }
      if (pending.targetGroupId) {
        return pending.targetRect ?? (
          pending.targetGroupTabIndex !== null
            ? readGroupedDropSlotScreenRect(pending.targetGroupId, pending.targetGroupTabIndex)
            : null
        ) ?? readGroupedDropSlotScreenRect(pending.targetGroupId)
      }

      const liveRect = readDraggedTabSlotScreenRect(tabId)
      return pending.targetRect ?? readNormalSidebarSlotScreenRect(liveRect?.y) ?? liveRect
    },
    [pendingGroupDropRef, readDraggedTabSlotScreenRect, readGroupedDropSlotScreenRect, readNormalSidebarSlotScreenRect, readStableDraggedTabSlotScreenRect],
  )

  const findCollapsedGroupTitleAtPointer = useCallback(
    (pointerClientY: number): string | null => {
      return findPreparedCollapsedGroupTitleAtPointer(
        readSidebarDragHitTestGeometry().normalSlots,
        readSidebarDragPlacementClientY('normal', pointerClientY),
      )
    },
    [readSidebarDragHitTestGeometry, readSidebarDragPlacementClientY],
  )

  const readPreparedSidebarPlacementSlotTable = useCallback((input: {
    draggedTabIds: readonly number[]
    options: SidebarPlacementSlotTableOptions
    scope: SidebarPlacementSlotTableScope
  }): { key: string; table: PreparedSidebarDragPlacementSlotTable } => {
    const preparedGeometry = readSidebarDragHitTestGeometry()
    const slots = input.scope === 'pinned-group'
      ? preparedGeometry.pinnedGroupSlots
      : preparedGeometry.normalSlots
    const pinnedGroupIds = new Set<string>()
    for (const slot of preparedGeometry.pinnedGroupSlots) {
      if (slot.kind === 'group-title-slot' || slot.kind === 'group-tab-slot') {
        pinnedGroupIds.add(slot.group.id)
      }
    }

    const scene = sidebarDragSceneRef.current
    const key = [
      sidebarDragScenePlacementGeometryKey(
        scene,
        preparedSidebarDragGeometryVersionRef.current,
      ),
      input.scope,
      input.draggedTabIds.join(','),
      input.options.allowedCollapsedGroupId ?? 'none',
      input.options.bottomExitBufferPx,
      input.options.bottomExitGroupId ?? 'none',
      input.options.canDropOnGroupTitleKey ?? 'default',
      input.options.draggedSlotBoundaryOffsetPx,
      input.options.groupTitleTopEntryInsetPx,
    ].join('|')
    const sceneTable = readPreparedSidebarDragScenePlacementTable(scene, key)
    if (sceneTable) return { key, table: sceneTable }

    const cached = sidebarPlacementSlotTableCacheRef.current
    if (!scene && cached?.key === key) return { key, table: cached.table }

    const table = buildPreparedSidebarDragPlacementSlotTable({
      allowedCollapsedGroupId: input.options.allowedCollapsedGroupId ?? null,
      bottomExitBufferPx: input.options.bottomExitBufferPx,
      bottomExitGroupId: input.options.bottomExitGroupId ?? null,
      canDropOnGroupTitle: input.options.canDropOnGroupTitle,
      draggedSlotBoundaryOffsetPx: input.options.draggedSlotBoundaryOffsetPx,
      draggedTabIds: input.draggedTabIds,
      groupTitleTopEntryInsetPx: input.options.groupTitleTopEntryInsetPx,
      isPinnedGroupId: (groupId) => pinnedGroupIds.has(groupId),
      slots,
    })
    if (scene) {
      return {
        key,
        table: writePreparedSidebarDragScenePlacementTable(scene, key, table),
      }
    }
    sidebarPlacementSlotTableCacheRef.current = { key, table }
    return { key, table }
  }, [readSidebarDragHitTestGeometry, sidebarDragSceneRef])

  const computeSidebarPlacementSlot = useCallback(
    (
      pointerClientY: number,
      draggedTabIds: readonly number[],
      options: {
        allowedCollapsedGroupId?: string | null
        bottomExitGroupId?: string | null
        bottomExitBufferPx: number
        draggedSlotBoundaryOffsetPx: number
        groupTitleTopEntryInsetPx: number
      },
    ) => {
      const preparedGeometry = readSidebarDragHitTestGeometry()
      const placementPointerClientY = readSidebarDragPlacementClientY('normal', pointerClientY)
      const preparedTable = readPreparedSidebarPlacementSlotTable({
        draggedTabIds,
        options,
        scope: 'normal',
      })
      const slot =
        resolvePreparedSidebarDragScenePlacementSlot(
          sidebarDragSceneRef.current,
          preparedTable.key,
          placementPointerClientY,
        ) ??
        resolvePreparedSidebarDragPlacementSlot(preparedTable.table, placementPointerClientY)
      if (slot) return slot

      const dropTarget = resolvePreparedSidebarSlotDropTarget({
          allowedCollapsedGroupId: options.allowedCollapsedGroupId ?? null,
          bottomExitBufferPx: options.bottomExitBufferPx,
          bottomExitGroupId: options.bottomExitGroupId ?? null,
          draggedSlotBoundaryOffsetPx: options.draggedSlotBoundaryOffsetPx,
          draggedTabIds,
          groupTitleTopEntryInsetPx: options.groupTitleTopEntryInsetPx,
          pointerClientY: placementPointerClientY,
          slots: preparedGeometry.normalSlots,
        })
      return createFallbackSidebarPlacementSlot({
        dropTarget,
        pointerClientY,
      })
    },
    [readPreparedSidebarPlacementSlotTable, readSidebarDragHitTestGeometry, readSidebarDragPlacementClientY, sidebarDragSceneRef],
  )

  const computeSidebarSlotDropTarget = useCallback(
    (
      pointerClientY: number,
      draggedTabIds: readonly number[],
      options: {
        allowedCollapsedGroupId?: string | null
        bottomExitGroupId?: string | null
        bottomExitBufferPx: number
        draggedSlotBoundaryOffsetPx: number
        groupTitleTopEntryInsetPx: number
      },
    ) => {
      return computeSidebarPlacementSlot(pointerClientY, draggedTabIds, options).dropTarget
    },
    [computeSidebarPlacementSlot],
  )

  const readGroupClientRect = useCallback((groupId: string): DOMRect | null => {
    const rect = readSidebarDragHitTestGeometry().groupRects.get(groupId)
    if (!rect) return null
    const scope = readSidebarGroupPlacementScope(groupId)
    const top = rebaseSidebarDragPlacementClientY(scope, rect.top)
    return preparedRectToDomRect({
      ...rect,
      bottom: top + rect.height,
      top,
      y: top,
    })
  }, [readSidebarDragHitTestGeometry, readSidebarGroupPlacementScope, rebaseSidebarDragPlacementClientY])

  const readStableGroupBottomClientY = useCallback((groupId: string, excludedTabIds: ReadonlySet<number>): number | null => {
    const bottom = readPreparedSidebarGroupBottomClientY(
      readSidebarDragHitTestGeometry(),
      groupId,
      excludedTabIds,
    )
    return bottom === null
      ? null
      : rebaseSidebarDragPlacementClientY(readSidebarGroupPlacementScope(groupId), bottom)
  }, [readSidebarDragHitTestGeometry, readSidebarGroupPlacementScope, rebaseSidebarDragPlacementClientY])

  const readStableGroupTopClientY = useCallback((groupId: string): number | null => {
    const top = readPreparedSidebarGroupTopClientY(readSidebarDragHitTestGeometry(), groupId)
    return top === null
      ? null
      : rebaseSidebarDragPlacementClientY(readSidebarGroupPlacementScope(groupId), top)
  }, [readSidebarDragHitTestGeometry, readSidebarGroupPlacementScope, rebaseSidebarDragPlacementClientY])

  const computePinnedGroupPlacementSlot = useCallback(
    (
      pointerClientY: number,
      draggedTabIds: readonly number[],
      options: {
        allowedCollapsedGroupId?: string | null
        bottomExitGroupId?: string | null
        bottomExitBufferPx: number
        draggedSlotBoundaryOffsetPx: number
        groupTitleTopEntryInsetPx: number
      },
    ) => {
      const preparedSlots = readSidebarDragHitTestGeometry().pinnedGroupSlots
      const placementPointerClientY = readSidebarDragPlacementClientY('pinned-group', pointerClientY)
      const preparedTable = readPreparedSidebarPlacementSlotTable({
        draggedTabIds,
        options: {
          ...options,
          canDropOnGroupTitle: () => true,
          canDropOnGroupTitleKey: 'always',
        },
        scope: 'pinned-group',
      })
      const resolvedSlot =
        resolvePreparedSidebarDragScenePlacementSlot(
          sidebarDragSceneRef.current,
          preparedTable.key,
          placementPointerClientY,
        ) ??
        resolvePreparedSidebarDragPlacementSlot(preparedTable.table, placementPointerClientY)
      const resolved = resolvedSlot?.dropTarget ??
        resolvePreparedSidebarSlotDropTarget({
          allowedCollapsedGroupId: options.allowedCollapsedGroupId ?? null,
          bottomExitBufferPx: options.bottomExitBufferPx,
          bottomExitGroupId: options.bottomExitGroupId ?? null,
          canDropOnGroupTitle: () => true,
          draggedSlotBoundaryOffsetPx: options.draggedSlotBoundaryOffsetPx,
          draggedTabIds,
          groupTitleTopEntryInsetPx: options.groupTitleTopEntryInsetPx,
          pointerClientY: placementPointerClientY,
          slots: preparedSlots,
        })
      if (resolved.targetGroup || preparedSlots.length === 0) {
        return resolvedSlot ?? createFallbackSidebarPlacementSlot({
          dropTarget: resolved,
          isPinnedGroupId: (groupId) => preparedSlots.some((slot) =>
            (slot.kind === 'group-title-slot' || slot.kind === 'group-tab-slot') &&
            slot.group.id === groupId,
          ),
          pointerClientY,
        })
      }

      const groupSlots = preparedSlots
        .filter((slot): slot is Extract<PreparedSidebarSlot<TabSlotEntry>, { kind: 'group-title-slot' }> =>
          slot.kind === 'group-title-slot',
        )
      const firstGroupSlot = groupSlots[0]
      if (!firstGroupSlot) {
        return createFallbackSidebarPlacementSlot({
          dropTarget: resolved,
          pointerClientY,
        })
      }

      let nearestGroupSlot = firstGroupSlot
      let nearestDistance = Number.POSITIVE_INFINITY
      for (const slot of groupSlots) {
        const centerY = slot.rect.top + slot.rect.height / 2
        const distance = Math.abs(placementPointerClientY - centerY)
        if (distance < nearestDistance) {
          nearestDistance = distance
          nearestGroupSlot = slot
        }
      }
      const orderIndex = preparedSlots
        .slice(0, preparedSlots.indexOf(nearestGroupSlot))
        .reduce((count, slot) => {
          if (slot.kind === 'group-title-slot') return count
          return count + slot.entry.leaves.length
        }, 0)
      const dropTarget = {
        orderIndex,
        targetGroup: {
          groupId: nearestGroupSlot.group.id,
          tabIndex: 0,
        },
      }
      return createFallbackSidebarPlacementSlot({
        dropTarget,
        isPinnedGroupId: (groupId) => groupId === nearestGroupSlot.group.id,
        pointerClientY,
      })
    },
    [readPreparedSidebarPlacementSlotTable, readSidebarDragHitTestGeometry, readSidebarDragPlacementClientY, sidebarDragSceneRef],
  )

  const computePinnedGroupSlotDropTarget = useCallback(
    (
      pointerClientY: number,
      draggedTabIds: readonly number[],
      options: {
        allowedCollapsedGroupId?: string | null
        bottomExitGroupId?: string | null
        bottomExitBufferPx: number
        draggedSlotBoundaryOffsetPx: number
        groupTitleTopEntryInsetPx: number
      },
    ) => {
      return computePinnedGroupPlacementSlot(pointerClientY, draggedTabIds, options).dropTarget
    },
    [computePinnedGroupPlacementSlot],
  )

  const getSidebarDragItems = useCallback((): SidebarDragItem[] => {
    const preparedItems = preparedSidebarDragGeometryRef.current.blockItems
    if (preparedItems.length > 0) {
      return preparedItems.map((item): SidebarDragItem => ({
        id: item.id,
        kind: item.kind,
        orderSize: item.orderSize,
        reverseReleaseMode: item.reverseReleaseMode,
        tabIds: [...item.tabIds],
      }))
    }
    return buildSidebarDragItems()
  }, [buildSidebarDragItems])

  const computeSidebarBlockTargetIndex = useCallback(
    (
      draggedBounds: { bottom: number; top: number },
      draggedItemId: string,
      direction: 'down' | 'up',
      draggedItem?: SidebarDragItem | null,
    ) => {
      const preparedGeometry = preparedSidebarDragGeometryRef.current
      const blockItems =
        stableSidebarBlockTargetItemsRef.current ??
        preparedGeometry.blockItems
      const fallbackDraggedItem = blockItems.some((item) => item.id === draggedItemId)
        ? null
        : createFallbackDraggedBlockItem({
            draggedBounds,
            draggedItem,
            groupRects: preparedGeometry.groupRects,
          })
      const targetIndex = resolvePreparedSidebarBlockTargetIndex({
        blockItems,
        direction,
        draggedBounds,
        fallbackDraggedItem,
        draggedItemId,
      })
      const dragComparison = resolvePreparedSidebarBlockDragComparison({
        blockItems,
        direction,
        draggedBounds,
        fallbackDraggedItem,
        draggedItemId,
      })
      if (isSidebarDragDebugEnabled()) {
        logSidebarDragDebug('group-drag:block-target-resolve', {
          blockItemCount: blockItems.length,
          blockItems: summarizePreparedBlockItems(blockItems, draggedItemId),
          crossedItems: summarizeCrossedBlockItems({
            blockItems,
            direction,
            draggedBounds,
            fallbackDraggedItem,
            draggedItemId,
          }),
          direction,
          draggedBounds,
          draggedComparisonY: dragComparison.draggedComparisonY,
          draggedLeadingEdgeY: dragComparison.draggedLeadingEdgeY,
          draggedOrderMidpointY: dragComparison.draggedOrderMidpointY,
          draggedUsesOrderMidpoint: dragComparison.draggedUsesOrderMidpoint,
          draggedItemId,
          targetIndex,
          targetGeometrySource: stableSidebarBlockTargetItemsRef.current ? 'stable' : 'live',
          usedFallbackDraggedItem: Boolean(fallbackDraggedItem),
          version: preparedSidebarDragGeometryVersionRef.current,
        })
      }
      return {
        draggedComparisonClientY: dragComparison.draggedComparisonY,
        draggedLeadingEdgeClientY: dragComparison.draggedLeadingEdgeY,
        draggedOrderMidpointClientY: dragComparison.draggedOrderMidpointY,
        draggedUsesOrderMidpoint: dragComparison.draggedUsesOrderMidpoint,
        targetIndex,
      }
    },
    [],
  )

  return {
    clearSidebarBlockTargetGeometry,
    computeSidebarBlockTargetIndex,
    computePinnedGroupPlacementSlot,
    computePinnedGroupSlotDropTarget,
    computeSidebarPlacementSlot,
    computeSidebarSlotDropTarget,
    findCollapsedGroupTitleAtPointer,
    flushSuppressedTearOutLayoutPublish,
    freezeSidebarBlockTargetGeometry,
    getSidebarDragItems,
    readDragPreviewTargetScreenRect,
    readDraggedTabSlotScreenRect,
    readGroupedDropSlotScreenRect,
    readGroupClientRect,
    readSidebarListClientRect,
    readNormalSidebarSlotScreenRect,
    readPreparedSidebarDragGeometrySnapshot,
    readStableDraggedTabSlotScreenRect,
    readStableGroupBottomClientY,
    readStableGroupTopClientY,
    refreshSidebarDragGeometry,
    setSidebarItemElementRef,
    setSidebarRowElementRef,
    setSidebarSlotElementRef,
    setTabElementRef,
    sidebarItemElementRefs,
    sidebarGroupRowElementRefs,
    sidebarRowElementRefs,
    stripRef,
    tabElementRefs,
    tabSlotEntriesRef,
  }
}
