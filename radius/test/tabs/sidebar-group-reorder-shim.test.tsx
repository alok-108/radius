// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'

import type { ReorderTabGroupOptions, TabGroup } from '../../src/renderer/features/tabs/groups/tab-groups'
import {
  useSidebarTabReorderShims,
  type SidebarTabReorderShims,
} from '../../src/renderer/features/tabs/hooks/use-sidebar-tab-reorder-shims'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true

let root: Root | null = null

afterEach(() => {
  act(() => root?.unmount())
  root = null
})

function group(id: string, tabIds: number[], pinned: boolean): TabGroup {
  return { id, name: id, tabIds, collapsed: false, createdAt: 0, pinned }
}

/** Mounts the shims over a strip with no tabs: only empty groups. */
function mountShims(tabGroups: TabGroup[]) {
  const reorderTabGroup = vi.fn<(groupId: string, index: number, options?: ReorderTabGroupOptions) => void>()
  let shims: SidebarTabReorderShims | null = null
  function Host() {
    shims = useSidebarTabReorderShims({
      tabs: [],
      tabGroups,
      tabSlots: [],
      moveTabToSidebarSlot: () => null,
      reorderTabBlock: () => {},
      reorderTabGroup,
    })
    return null
  }
  root = createRoot(document.createElement('div'))
  act(() => root!.render(<Host />))
  return { shims: shims!, reorderTabGroup }
}

it('dropping an empty folder into the pinned area pins it at the clamped pinned-group index', () => {
  const { shims, reorderTabGroup } = mountShims([
    group('pinned-a', [], true),
    group('folder', [], false),
  ])
  shims.reorderPinnedTabGroup('folder', 7)
  expect(reorderTabGroup).toHaveBeenCalledTimes(1)
  expect(reorderTabGroup.mock.calls[0][2]).toEqual({ pinned: true, pinnedGroupIndex: 1 })
})

it('moving an empty folder within the normal area unpins it at its group order index', () => {
  const { shims, reorderTabGroup } = mountShims([group('folder', [], true)])
  shims.reorderUnpinnedTabGroup('folder', [], 3)
  expect(reorderTabGroup).toHaveBeenCalledTimes(1)
  expect(reorderTabGroup.mock.calls[0][2]).toEqual({ pinned: false, normalGroupOrderIndex: 3 })
})

it('a normal-area group with tabs is placed by its tabs, with no group order options', () => {
  const { shims, reorderTabGroup } = mountShims([group('folder', [4, 5], false)])
  shims.reorderUnpinnedTabGroup('folder', [4, 5], 0)
  expect(reorderTabGroup).toHaveBeenCalledTimes(1)
  expect(reorderTabGroup.mock.calls[0][2]).toBeUndefined()
})
