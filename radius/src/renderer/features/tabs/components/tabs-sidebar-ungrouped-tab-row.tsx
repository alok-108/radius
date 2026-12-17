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
  TabsSidebarEditingTabTitle,
  TabsSidebarRowActions,
  TabsSidebarRowDragHandlers,
  TabsSidebarRowRefs,
  TabsSidebarRowState,
  TabsSidebarUngroupedTabRowItem,
} from '@renderer/features/tabs/components/tabs-sidebar-row-types'

type TabsSidebarUngroupedTabRowProps = {
  actions: TabsSidebarRowActions
  dragHandlers: TabsSidebarRowDragHandlers
  item: TabsSidebarUngroupedTabRowItem
  refs: TabsSidebarRowRefs
  state: TabsSidebarRowState
}

// Everything this row reads from the shared row state, scoped to the row's
// own tab and leaves. The memo comparator below compares two of these, so a
// row only re-renders when its own slice of the state changed. Any new
// state read in the component body MUST be added here, or the row will
// render stale values.
type UngroupedRowDerivedState = {
  closeTabId: number
  editingTitleValue: string | null
  isActive: boolean
  isAgentClaimed: boolean
  isDraggingTab: boolean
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
}

function deriveUngroupedRowState(
  item: TabsSidebarUngroupedTabRowItem,
  state: TabsSidebarRowState,
): UngroupedRowDerivedState {
  const tab = item.entry.tab
  const leaves = item.entry.leaves
  const isSplit = item.entry.kind === 'split'
  const visibleActiveState = isSplit
    ? getTabSlotVisibleActiveState(leaves, state)
    : null
  const containsLeafTabId = (tabId: number | null | undefined) =>
    typeof tabId === 'number' &&
    leaves.some((leaf) => leaf.tabId === tabId)
  return {
    closeTabId: resolveSidebarCloseTabId(leaves, state.activeCellId, state.activeTabId, tab.tabId),
    editingTitleValue:
      !isSplit && state.editingTabTitle?.tabId === tab.tabId
        ? state.editingTabTitle.value
        : null,
    isActive: isTabSlotEntryVisiblyActive(leaves, state),
    isAgentClaimed: leaves.some((leaf) => state.agentClaimedTabIds.has(leaf.tabId)),
    isDraggingTab: containsLeafTabId(state.draggingTabId),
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
  }
}

function TabsSidebarUngroupedTabRowComponent({
  actions,
  dragHandlers,
  item,
  refs,
  state,
}: TabsSidebarUngroupedTabRowProps) {
  const tab = item.entry.tab
  const tabTitle = getBrowserTabChromeTitle(tab)
  const slotLeaves = item.entry.leaves
  const isSplitGroup = item.entry.kind === 'split'
  const tabGroup = null
  const favicon = tab.favicons[0] || ''
  const derived = deriveUngroupedRowState(item, state)
  const splitPreviewItems = derived.splitLeafTabs
    ? buildTabHoverCardPreviewItems(derived.splitLeafTabs, { includeDefaultRows: true })
    : undefined

  return (
    <li
      key={tab.tabId}
      ref={(element) => {
        refs.setSidebarRowElementRef(sidebarRenderRowKey(item), element)
        refs.setSidebarItemElementRef(`slot:${item.entry.slotId}`, element)
        refs.setSidebarSlotElementRef(`tab-slot:${item.entry.slotId}`, element)
      }}
      className="tabs-sidebar__item"
      data-drag-state={derived.isReordering ? 'reordering' : undefined}
      data-in-group={tabGroup ? 'true' : 'false'}
      data-reordering={derived.isReordering ? 'true' : 'false'}
      data-row-kind="ungrouped-tab"
      data-slot-kind="ungrouped-tab"
      data-torn-out={derived.isTornOut ? 'true' : 'false'}
    >
      <div
        ref={(element) => {
          if (!isSplitGroup) refs.setTabElementRef(tab.tabId, element)
        }}
        role="button"
        tabIndex={0}
        className="tabs-sidebar__tab"
        data-active={derived.isActive ? 'true' : 'false'}
        data-agent-claimed={derived.isAgentClaimed ? 'true' : undefined}
        data-dragging={derived.isDraggingTab ? 'true' : 'false'}
        data-hovered={!derived.isTabDragInProgress && derived.isVisuallyHovered ? 'true' : 'false'}
        data-in-group={tabGroup ? 'true' : 'false'}
        data-switcher-highlighted={derived.isSwitcherHighlighted ? 'true' : undefined}
        data-tab-id={tab.tabId}
        onMouseEnter={(event) => {
          actions.tabMouseEnter(event.currentTarget, tab, {
            items: splitPreviewItems,
          })
        }}
        onMouseLeave={() => actions.tabMouseLeave(tab.tabId)}
        onClick={(event) => {
          if (event.currentTarget.dataset.active === 'true') return
          actions.selectTab(tab.tabId)
        }}
        onDoubleClick={(event) => {
          if (isSplitGroup) return
          event.preventDefault()
          event.stopPropagation()
          actions.renameTab(tab.tabId)
        }}
        onContextMenu={(event) => actions.showTabContextMenu(event, tab.tabId, tabGroup)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return
          event.preventDefault()
          actions.selectTab(tab.tabId)
        }}
        onPointerDown={(event) => dragHandlers.ungroupedTabPointerDown(event, item.entry)}
      >
        {isSplitGroup ? (
          <TabsSidebarSplitSegments
            activeCellId={derived.visibleActiveCellId}
            activeTabId={derived.visibleActiveTabId}
            draggedLeafTabIds={derived.splitDraggedLeafTabIds}
            leaves={slotLeaves}
            onCloseSplitTab={actions.closeTab}
            onCancelSplitTabTitleEdit={actions.cancelEditingTabTitle}
            onChangeSplitTabTitleEdit={actions.changeEditingTabTitle}
            onCommitSplitTabTitleEdit={actions.commitEditingTabTitle}
            onRenameSplitTab={actions.renameTab}
            onSelectSplitTab={(tabId, cellId) => actions.selectTab(tabId, { focusedCellId: cellId })}
            onShowSplitTabContextMenu={(tabId, event) => actions.showTabContextMenu(event, tabId, tabGroup)}
            onSplitTabElementRef={refs.setTabElementRef}
            onToggleSplitTabMuted={(tabId, muted) => actions.toggleTabMuted(tabId, muted)}
            onSplitTabPointerDown={(tabId, cellId, event) => {
              // Grabbing any segment drags the whole split row (see the helper).
              dragHandlers.ungroupedTabPointerDown(event, item.entry, splitSegmentPointerDownOptions(item.entry.tab.tabId, tabId, cellId))
            }}
            tabById={state.tabById}
            editingTabTitle={derived.splitEditingTabTitle}
          />
        ) : (
          <TabsSidebarTabChromeLayout
            leading={(
              <>
                <SidebarFavicon src={favicon} />
                <SidebarAudioIndicator
                  audible={tab.audible === true}
                  muted={tab.muted === true}
                  onToggleMuted={() => actions.toggleTabMuted(tab.tabId, tab.muted === true)}
                />
                <SidebarTerminalCommandIndicator tabId={tab.tabId} />
              </>
            )}
            title={derived.editingTitleValue !== null ? (
                <TabTitleInlineEditor
                  ariaLabel="Tab name"
                  className="tabs-sidebar__title tabs-sidebar__title-input"
                  value={derived.editingTitleValue}
                  onCancel={() => actions.cancelEditingTabTitle(tab.tabId)}
                  onChange={(value) => actions.changeEditingTabTitle(tab.tabId, value)}
                  onCommit={(value) => actions.commitEditingTabTitle(tab.tabId, value)}
                />
              ) : (
                <BrowserChromeTitleText
                  animateFromNewChat={shouldAnimateBrowserTabChromeTitle(tab)}
                  animationIdentity={getBrowserTabChromeTitleAnimationIdentity(tab)}
                  className="tabs-sidebar__title"
                  diffStats={getBrowserTabChromeDiffStats(tab)}
                  title={tabTitle}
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
    </li>
  )
}

function areUngroupedTabRowPropsEqual(
  previous: TabsSidebarUngroupedTabRowProps,
  next: TabsSidebarUngroupedTabRowProps,
): boolean {
  return (
    previous.actions === next.actions &&
    previous.dragHandlers === next.dragHandlers &&
    previous.refs === next.refs &&
    previous.item.renderKey === next.item.renderKey &&
    previous.item.entry === next.item.entry &&
    sidebarRowDerivedStateEqual(
      deriveUngroupedRowState(previous.item, previous.state),
      deriveUngroupedRowState(next.item, next.state),
    )
  )
}

export const TabsSidebarUngroupedTabRow = memo(
  TabsSidebarUngroupedTabRowComponent,
  areUngroupedTabRowPropsEqual,
)
