import assert from 'node:assert/strict'
import test from 'node:test'

import sceneFixture from '../../native/macos-native-browser-shell/src/swift/Tests/RadiusNativeTabsTests/Fixtures/tab-scene-conformance.json' with { type: 'json' }
import {
  buildSidebarTabGroupSlots,
  type TabGroup,
} from '../../src/renderer/features/tabs/groups/tab-groups.ts'
import {
  buildSidebarLayoutSnapshot,
  resolveSidebarTabHorizontalGeometry,
  SIDEBAR_LAYOUT_METRICS,
} from '../../src/renderer/features/tabs/lib/sidebar-layout-model.ts'
import {
  prepareSidebarPinnedTargetTable,
  resolveSidebarPinnedSectionAnchorMarginPx,
  SIDEBAR_PINNED_SECTION_PADDING_BOTTOM_PX,
  SIDEBAR_PINNED_SECTION_PADDING_TOP_PX,
} from '../../src/renderer/features/tabs/lib/sidebar-pinned-section-layout.ts'
import type {
  NativeBrowserShellState,
  NativeBrowserShellTabSlotNode,
} from '../../src/shared/native-shell/contracts.ts'
import { sanitizeNativeBrowserShellState } from '../../src/shared/native-shell/sanitize.ts'

type FixtureRow = {
  id: string
  kind: 'groupEmpty' | 'groupHeader' | 'groupSpacer' | 'pinnedTab' | 'tab'
  x: number
  y: number
  width: number
  height: number
}

type FixtureSurface = Omit<FixtureRow, 'kind'>

type Fixture = {
  version: number
  scenarios: Array<{
    name: string
    state: unknown
    expectedRows: FixtureRow[]
    expectedSurfaces: FixtureSurface[]
    expectedContentHeight: number
    legacyWeb?: {
      reason: string
      rows: FixtureRow[]
      surfaces: FixtureSurface[]
      contentHeight: number
    }
  }>
}

type FixtureEntry = {
  slotId: string
  tabId: number
  tabIds: number[]
}

function tabIds(node: NativeBrowserShellTabSlotNode): number[] {
  return node.kind === 'leaf' ? [node.tabId] : node.children.flatMap(tabIds)
}

function buildEntries(state: NativeBrowserShellState): FixtureEntry[] {
  if (state.splitLayout.slots.length === 0) {
    return state.tabs.map((tab) => ({
      slotId: `tab:${tab.tabId}`,
      tabId: tab.tabId,
      tabIds: [tab.tabId],
    }))
  }
  const order = new Map(state.tabs.map((tab, index) => [tab.tabId, index]))
  const represented = new Set<number>()
  const entries = state.splitLayout.slots.map((slot) => {
    const ids = tabIds(slot.root)
    ids.forEach((id) => represented.add(id))
    return {
      slotId: slot.id,
      tabId: [...ids].sort((left, right) =>
        (order.get(left) ?? Number.MAX_SAFE_INTEGER) -
        (order.get(right) ?? Number.MAX_SAFE_INTEGER))[0]!,
      tabIds: ids,
    }
  })
  for (const tab of state.tabs) {
    if (represented.has(tab.tabId)) continue
    entries.push({ slotId: `tab:${tab.tabId}`, tabId: tab.tabId, tabIds: [tab.tabId] })
  }
  return entries.sort((left, right) =>
    (order.get(left.tabId) ?? Number.MAX_SAFE_INTEGER) -
    (order.get(right.tabId) ?? Number.MAX_SAFE_INTEGER))
}

function projectWebScene(state: NativeBrowserShellState): {
  rows: FixtureRow[]
  surfaces: FixtureSurface[]
  contentHeight: number
} {
  const entries = buildEntries(state)
  const groupByTabId = new Map<number, string>()
  const groups: TabGroup[] = state.tabGroups.map((group, index) => {
    group.tabIds.forEach((tabId) => groupByTabId.set(tabId, group.id))
    return {
      ...group,
      createdAt: index,
      kind: group.kind as TabGroup['kind'],
      workspaceKind: group.workspaceKind as TabGroup['workspaceKind'],
    }
  })
  const tabById = new Map(state.tabs.map((tab) => [tab.tabId, tab]))
  const standalonePinnedEntries = entries.filter((entry) => {
    const tab = tabById.get(entry.tabId)
    return tab?.pinned === true && !groupByTabId.has(entry.tabId)
  })
  const normalEntries = entries.filter((entry) => !standalonePinnedEntries.includes(entry))
  const rows: FixtureRow[] = []
  let normalOffset = 0

  if (standalonePinnedEntries.length > 0) {
    const table = prepareSidebarPinnedTargetTable({
      metrics: { paddingLeft: 8, paddingRight: 2, paddingTop: 8 },
      pinnedTabSlotEntriesLength: standalonePinnedEntries.length,
      sourcePinned: true,
      zoneRect: { left: 0, right: state.sidebarWidth, top: 0, bottom: 10_000 },
    })
    assert.ok(table)
    for (const [index, entry] of standalonePinnedEntries.entries()) {
      const rect = table.targets[index]!.rect
      rows.push({
        id: `slot:${entry.slotId}`,
        kind: 'pinnedTab',
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
      })
    }
    const gridHeight = table.rowCount * 40 + Math.max(0, table.rowCount - 1) * 6
    const sectionHeight =
      SIDEBAR_PINNED_SECTION_PADDING_TOP_PX +
      gridHeight +
      SIDEBAR_PINNED_SECTION_PADDING_BOTTOM_PX
    normalOffset = sectionHeight + resolveSidebarPinnedSectionAnchorMarginPx(table.rowCount)
  }

  const normalGroups = groups.filter((group) => group.pinned !== true)
  const slots = buildSidebarTabGroupSlots(normalEntries, normalGroups, (entry) => entry.tabId)
  const layout = buildSidebarLayoutSnapshot({
    metrics: {
      ...SIDEBAR_LAYOUT_METRICS,
      listPaddingTop: standalonePinnedEntries.length > 0 ? 4 : 8,
    },
    slots,
  })
  for (const row of layout.rows) {
    const geometry = row.kind === 'group-header' || row.kind === 'group-spacer'
      ? {
          x: SIDEBAR_LAYOUT_METRICS.normalLeftInset,
          width: state.sidebarWidth -
            SIDEBAR_LAYOUT_METRICS.normalLeftInset -
            SIDEBAR_LAYOUT_METRICS.groupHeaderRightInset,
        }
      : resolveSidebarTabHorizontalGeometry({
          base: row.kind === 'group-tab' || row.kind === 'group-empty' ? 'group-row' : 'section',
          baseWidth: state.sidebarWidth,
          baseX: 0,
          shape: row.kind === 'group-tab' || row.kind === 'group-empty'
            ? 'grouped'
            : 'normal',
        })
    const expected = (() => {
      switch (row.kind) {
        case 'group-header':
          return { id: `group:${row.group.id}`, kind: 'groupHeader' as const }
        case 'group-empty':
          return { id: `group-empty:${row.group.id}`, kind: 'groupEmpty' as const }
        case 'group-spacer':
          return { id: `group-spacer:${row.groupId}`, kind: 'groupSpacer' as const }
        case 'group-tab':
          return { id: `slot:${row.entry.slotId}`, kind: 'tab' as const }
        case 'ungrouped-tab':
          return { id: `slot:${row.entry.slotId}`, kind: 'tab' as const }
        case 'phantom':
        case 'section-header':
          throw new Error(`unsupported conformance row: ${row.kind}`)
      }
    })()
    rows.push({
      ...expected,
      x: geometry.x,
      y: normalOffset + row.layout.top,
      width: geometry.width,
      height: row.layout.height,
    })
  }

  const finalRow = rows.at(-1)
  const surfaces = state.tabGroups.flatMap((group): FixtureSurface[] => {
    const groupRows = rows.filter((row) =>
      row.id === `group:${group.id}` ||
      row.id === `group-empty:${group.id}` ||
      (group.tabIds.some((tabId) => row.id === `slot:tab:${tabId}`))
    )
    const first = groupRows[0]
    const last = groupRows.at(-1)
    if (!first || !last) return []
    return [{
      id: `group-surface:${group.id}`,
      x: SIDEBAR_LAYOUT_METRICS.normalLeftInset,
      y: first.y,
      width: state.sidebarWidth -
        SIDEBAR_LAYOUT_METRICS.normalLeftInset -
        SIDEBAR_LAYOUT_METRICS.groupHeaderRightInset,
      height: last.y + last.height - first.y +
        (last.kind === 'groupHeader' ? 0 : SIDEBAR_LAYOUT_METRICS.groupBackgroundBottomPadding),
    }]
  })
  return {
    rows,
    surfaces,
    contentHeight: finalRow ? finalRow.y + finalRow.height + 4 : 1,
  }
}

test('web and native tab scenes retain shared geometry and documented native enhancements', () => {
  const fixture = sceneFixture as Fixture
  assert.equal(fixture.version, 1)
  for (const scenario of fixture.scenarios) {
    const state = sanitizeNativeBrowserShellState(scenario.state)
    const actual = projectWebScene(state)
    if (scenario.legacyWeb) assert.ok(scenario.legacyWeb.reason.trim())
    assert.deepEqual(actual.rows, scenario.legacyWeb?.rows ?? scenario.expectedRows, scenario.name)
    assert.deepEqual(actual.surfaces, scenario.legacyWeb?.surfaces ?? scenario.expectedSurfaces, scenario.name)
    assert.equal(actual.contentHeight, scenario.legacyWeb?.contentHeight ?? scenario.expectedContentHeight, scenario.name)
  }
})
