import { memo } from 'react'

import {
  SidebarAudioIndicator,
  SidebarCloseIcon,
  SidebarFavicon,
  SidebarTerminalCommandIndicator,
} from '@renderer/features/tabs/components/tabs-sidebar-primitives'
import { BrowserChromeTitleText } from '@renderer/features/tabs/components/browser-chrome-title-text'
import { TabTitleInlineEditor } from '@renderer/features/tabs/components/tab-title-inline-editor'
import { TabsSidebarSplitSegments } from '@renderer/features/tabs/components/tabs-sidebar-split-segments'
import { TabsSidebarTabChromeLayout } from '@renderer/features/tabs/components/tabs-sidebar-tab-chrome-layout'
import {
  getBrowserTabChromeDiffStats,
  getBrowserTabChromeTitle,
  getBrowserTabChromeTitleAnimationIdentity,
  shouldAnimateBrowserTabChromeTitle,
} from '@renderer/features/tabs/lib/browser-tab-title'
import { buildTabHoverCardPreviewItems } from '@renderer/features/tabs/lib/tab-hover-card-preview-items'
import { sidebarRenderRowKey } from '@renderer/features/tabs/lib/sidebar-layout-model'
import {
  sidebarRowDraggedLeafTabIds,
  sidebarRowIsReordering,
} from '@renderer/features/tabs/lib/sidebar-row-drag-state'
import { sidebarRowDerivedStateEqual } from '@renderer/features/tabs/lib/sidebar-row-memo'
import { resolveSidebarCloseTabId } from '@renderer/features/tabs/lib/sidebar-tab-groups'
import {
  getTabSlotVisibleActiveState,
  isTabSlotEntryVisiblyActive,
} from '@renderer/features/tabs/lib/tab-slot-active-state'
import { splitSegmentPointerDownOptions } from '@renderer/features/tabs/lib/sidebar-split-segment-drag'
import type { BrowserTab } from '@renderer/features/tabs/hooks/use-contentview-runtime'
import type {
  SidebarStyle,
  TabsSidebarEditingTabTitle,
  TabsSidebarGroupTabRowItem,
  TabsSidebarRowActions,
  TabsSidebarRowDragHandlers,
  TabsSidebarRowRefs,
  TabsSidebarRowState,
} from '@renderer/features/tabs/components/tabs-sidebar-row-types'

type TabsSidebarGroupTabRowProps = {
  actions: TabsSidebarRowActions
  dragHandlers: TabsSidebarRowDragHandlers
  item: TabsSidebarGroupTabRowItem
  refs: TabsSidebarRowRefs
  state: TabsSidebarRowState
}

// Everything this row reads from the shared row state, scoped to the row's
// own tab, leaves, and group. The memo comparator below compares two of
// these, so a row only re-renders when its own slice of the state changed.
// Any new state read in the component body MUST be added here, or the row
// will render stale values.
type GroupTabRowDerivedState = {
  closeTabId: number
  editingTitleValue: string | null
  groupBackgroundIsHovered: boolean
  groupDragVisualOffsetY: number
  isActive: boolean
  isAgentClaimed: boolean
  isDraggingTab: boolean
  isNormalGroupDragPreview: boolean
  isReordering: boolean
  isSwitcherHighlighted: boolean
  isTabDragInProgress: boolean
  isTornOut: boolean
  isVisuallyHovered: boolean
  splitDraggedLeafTabIds: ReadonlySet<number> | null
  splitEditingTabTitle: TabsSidebarEditingTabTitle | null
  splitLeafTabs: readonly (BrowserTab | undefined)[] | null
  visibleActiveCellId: string | null
  visibleActiveTabId: number | null
  wholeGroupIsDragging: boolean
  wholeGroupIsTornOut: boolean
}

function deriveGroupTabRowState(
  item: TabsSidebarGroupTabRowItem,
  state: TabsSidebarRowState,
): GroupTabRowDerivedState {
  const tab = item.entry.tab
  const leaves = item.entry.leaves
  const isSplit = item.entry.kind === 'split'
  const visibleActiveState = isSplit
    ? getTabSlotVisibleActiveState(leaves, state)
    : null
  const wholeGroupIsDragging = state.draggingGroupVisual?.groupId === item.group.id
  const containsLeafTabId = (tabId: number | null | undefined) =>
    typeof tabId === 'number' &&
    leaves.some((leaf) => leaf.tabId === tabId)
  return {
    closeTabId: resolveSidebarCloseTabId(leaves, state.activeCellId, state.activeTabId, tab.tabId),
    editingTitleValue:
      !isSplit && state.editingTabTitle?.tabId === tab.tabId
        ? state.editingTabTitle.value
        : null,
    groupBackgroundIsHovered:
      state.hoveredGroupId === item.group.id ||
      item.group.tabIds.some((tabId) => state.popoverPreviewTabId === tabId),
    groupDragVisualOffsetY:
      wholeGroupIsDragging && state.draggingGroupVisual ? state.draggingGroupVisual.offsetY : 0,
    isActive: isTabSlotEntryVisiblyActive(leaves, state),
    isAgentClaimed: leaves.some((leaf) => state.agentClaimedTabIds.has(leaf.tabId)),
    isDraggingTab: containsLeafTabId(state.draggingTabId),
    isNormalGroupDragPreview: state.normalGroupDragPreviewGroupId === item.group.id,
    isReordering: sidebarRowIsReordering(item.entry, state),
    isSwitcherHighlighted: leaves.some(
      (leaf) => state.tabSwitcherHighlightedTabId === leaf.tabId,
    ),
    isTabDragInProgress: state.isTabDragInProgress,
    isTornOut: containsLeafTabId(state.tornOutTabId),
    isVisuallyHovered: containsLeafTabId(state.popoverPreviewTabId),
    splitDraggedLeafTabIds: sidebarRowDraggedLeafTabIds(item.entry, state),
    splitEditingTabTitle:
      isSplit &&
      state.editingTabTitle &&
      leaves.some((leaf) => leaf.tabId === state.editingTabTitle?.tabId)
        ? state.editingTabTitle
        : null,
    splitLeafTabs: isSplit ? leaves.map((leaf) => state.tabById.get(leaf.tabId)) : null,
    visibleActiveCellId: visibleActiveState?.activeCellId ?? null,
    visibleActiveTabId: visibleActiveState?.activeTabId ?? null,
    wholeGroupIsDragging,
    wholeGroupIsTornOut: state.tornOutGroupId === item.group.id,
  }
}

function TabsSidebarGroupTabRowComponent({
  actions,
  dragHandlers,
  item,
  refs,
  state,
}: TabsSidebarGroupTabRowProps) {
  const groupEntry = item.entry
  const groupTab = groupEntry.tab
  const groupTabTitle = getBrowserTabChromeTitle(groupTab)
  const groupSlotLeaves = groupEntry.leaves
  const groupIsSplit = groupEntry.kind === 'split'
  const groupFavicon = groupTab.favicons[0] || ''
  const derived = deriveGroupTabRowState(item, state)
  const splitPreviewItems = derived.splitLeafTabs
    ? buildTabHoverCardPreviewItems(derived.splitLeafTabs, { includeDefaultRows: true })
    : undefined
  const groupIsPendingDrop = item.isPendingDrop
  const groupIsLastVisibleRow = item.groupTabIndex >= item.group.tabIds.length - 1

  return (
    <li
      key={`group-tab:${item.group.id}:${groupEntry.slotId}`}
      ref={(element) => {
        refs.setSidebarRowElementRef(sidebarRenderRowKey(item), element)
        refs.setSidebarSlotElementRef(`tab-slot:${groupEntry.slotId}`, element)
      }}
      className="tabs-sidebar__group-row tabs-sidebar__group-row--tab"
      data-drag-state={derived.wholeGroupIsDragging ? 'dragging' : derived.isReordering ? 'reordering' : undefined}
      data-group-id={item.group.id}
      data-group-last-row={groupIsLastVisibleRow ? 'true' : 'false'}
      data-group-row-index={item.groupTabIndex}
      data-hovered={!derived.isTabDragInProgress && derived.groupBackgroundIsHovered ? 'true' : 'false'}
      data-normal-group-preview={derived.isNormalGroupDragPreview ? 'true' : undefined}
      data-pending-drop={groupIsPendingDrop ? 'true' : 'false'}
      data-reordering={derived.isReordering ? 'true' : 'false'}
      data-row-kind="group-tab"
      data-slot-kind="group-tab"
      data-torn-out={derived.wholeGroupIsTornOut || derived.isTornOut ? 'true' : 'false'}
      onMouseEnter={() => actions.groupMouseEnter(item.group.id)}
      onMouseLeave={() => actions.groupMouseLeave(item.group.id)}
      style={{
        '--tabs-sidebar-group-drag-y': `${derived.groupDragVisualOffsetY}px`,
      } as SidebarStyle}
    >
      {groupIsPendingDrop ? null : (
        <div
          ref={(element) => {
            if (!groupIsSplit) refs.setTabElementRef(groupTab.tabId, element)
          }}
          role="button"
          tabIndex={0}
          className="tabs-sidebar__tab"
          data-active={derived.isActive ? 'true' : 'false'}
          data-agent-claimed={derived.isAgentClaimed ? 'true' : undefined}
          data-dragging={derived.isDraggingTab ? 'true' : 'false'}
          data-hovered={!derived.isTabDragInProgress && derived.isVisuallyHovered ? 'true' : 'false'}
          data-in-group="true"
          data-switcher-highlighted={derived.isSwitcherHighlighted ? 'true' : undefined}
          data-tab-id={groupTab.tabId}
          onMouseEnter={(event) => {
            actions.tabMouseEnter(event.currentTarget, groupTab, {
              items: splitPreviewItems,
            })
          }}
          onMouseLeave={() => actions.tabMouseLeave(groupTab.tabId)}
          onClick={(event) => {
            if (event.currentTarget.dataset.active === 'true') return
            actions.selectTab(groupTab.tabId)
          }}
          onDoubleClick={(event) => {
            if (groupIsSplit) return
            event.preventDefault()
            event.stopPropagation()
            actions.renameTab(groupTab.tabId)
          }}
          onContextMenu={(event) => actions.showTabContextMenu(event, groupTab.tabId, item.group)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            actions.selectTab(groupTab.tabId)
          }}
          onPointerDown={(event) => dragHandlers.groupTabPointerDown(event, item.group, groupEntry)}
        >
          {groupIsSplit ? (
            <TabsSidebarSplitSegments
              activeCellId={derived.visibleActiveCellId}
              activeTabId={derived.visibleActiveTabId}
              draggedLeafTabIds={derived.splitDraggedLeafTabIds}
              leaves={groupSlotLeaves}
              onCloseSplitTab={actions.closeTab}
              onCancelSplitTabTitleEdit={actions.cancelEditingTabTitle}
              onChangeSplitTabTitleEdit={actions.changeEditingTabTitle}
              onCommitSplitTabTitleEdit={actions.commitEditingTabTitle}
              onRenameSplitTab={actions.renameTab}
              onSelectSplitTab={(tabId, cellId) => actions.selectTab(tabId, { focusedCellId: cellId })}
              onShowSplitTabContextMenu={(tabId, event) => actions.showTabContextMenu(event, tabId, item.group)}
              onSplitTabElementRef={refs.setTabElementRef}
              onToggleSplitTabMuted={(tabId, muted) => actions.toggleTabMuted(tabId, muted)}
              onSplitTabPointerDown={(tabId, cellId, event) => {
                // Grabbing any segment drags the whole split row (see the helper).
                dragHandlers.groupTabPointerDown(event, item.group, groupEntry, splitSegmentPointerDownOptions(groupEntry.tab.tabId, tabId, cellId))
              }}
              tabById={state.tabById}
              editingTabTitle={derived.splitEditingTabTitle}
            />
          ) : (
            <TabsSidebarTabChromeLayout
              leading={(
                <>
                  <SidebarFavicon src={groupFavicon} />
                  <SidebarAudioIndicator
                    audible={groupTab.audible === true}
                    muted={groupTab.muted === true}
                    onToggleMuted={() => actions.toggleTabMuted(groupTab.tabId, groupTab.muted === true)}
                  />
                  <SidebarTerminalCommandIndicator tabId={groupTab.tabId} />
                </>
              )}
              title={derived.editingTitleValue !== null ? (
                  <TabTitleInlineEditor
                    ariaLabel="Tab name"
                    className="tabs-sidebar__title tabs-sidebar__title-input"
                    value={derived.editingTitleValue}
                    onCancel={() => actions.cancelEditingTabTitle(groupTab.tabId)}
                    onChange={(value) => actions.changeEditingTabTitle(groupTab.tabId, value)}
                    onCommit={(value) => actions.commitEditingTabTitle(groupTab.tabId, value)}
                  />
                ) : (
                  <BrowserChromeTitleText
                    animateFromNewChat={shouldAnimateBrowserTabChromeTitle(groupTab)}
                    animationIdentity={getBrowserTabChromeTitleAnimationIdentity(groupTab)}
                    className="tabs-sidebar__title"
                    diffStats={getBrowserTabChromeDiffStats(groupTab)}
                    title={groupTabTitle}
                  />
                )}
              trailing={(
                <button
                  type="button"
                  className="tabs-sidebar__close"
                  onPointerDown={(event) => {
                    event.stopPropagation()
                  }}
                  onClick={(event) => {
                    actions.closeTab(derived.closeTabId, event)
                  }}
                  aria-label="Close tab"
                >
                  <SidebarCloseIcon />
                </button>
              )}
            />
          )}
        </div>
      )}
    </li>
  )
}

function areGroupTabRowPropsEqual(
  previous: TabsSidebarGroupTabRowProps,
  next: TabsSidebarGroupTabRowProps,
): boolean {
  return (
    previous.actions === next.actions &&
    previous.dragHandlers === next.dragHandlers &&
    previous.refs === next.refs &&
    previous.item.renderKey === next.item.renderKey &&
    previous.item.entry === next.item.entry &&
    previous.item.group === next.item.group &&
    previous.item.groupTabIndex === next.item.groupTabIndex &&
    previous.item.isPendingDrop === next.item.isPendingDrop &&
    sidebarRowDerivedStateEqual(
      deriveGroupTabRowState(previous.item, previous.state),
      deriveGroupTabRowState(next.item, next.state),
    )
  )
}

export const TabsSidebarGroupTabRow = memo(
  TabsSidebarGroupTabRowComponent,
  areGroupTabRowPropsEqual,
)
