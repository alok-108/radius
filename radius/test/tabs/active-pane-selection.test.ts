import assert from 'node:assert/strict'
import test from 'node:test'
import { activeTabCloseTarget } from '../../src/renderer/features/tabs/lib/active-tab-close-target'
import { TabWorkspaceModel } from '../../src/renderer/features/tabs/workspace/tab-workspace-model'
import { nativeFocusedSplitPaneTarget } from '../../src/renderer/features/native-shell/native-split-pane-toolbar-store'
import { flattenLeaves } from '../../src/renderer/features/tabs/lib/tab-slots'
import type { TabSlot, TabSlotView } from '../../src/renderer/features/tabs/lib/tab-slots'

const slot: TabSlot = { id: 'split', root: { kind: 'split', id: 'root', axis: 'horizontal',
  children: [{ kind: 'leaf', id: 'left', tabId: 11 }, { kind: 'leaf', id: 'right', tabId: 12 }],
  sizes: [0.5, 0.5] } }
const tabSlots: TabSlotView[] = [{ slotId: slot.id, root: slot.root, active: true, split: true,
  leaves: flattenLeaves(slot.root) }]
const handles = [{ id: 11, isDestroyed: false, highlighted: true }, { id: 12, isDestroyed: false, highlighted: true }]

test('the outline toolbar and close target follow the native active tab despite stale cell focus', () => {
  const model = new TabWorkspaceModel()
  for (let revision = 1; revision < 25; revision++) {
    const activeTabId = revision % 2 ? 11 : 12
    model.foldNativeCommit({ revision, layoutRevision: 1, ids: [11, 12], activeTabId }, {
      splits: { slots: [slot], activeSlotId: 'split', focusedCellId: 'left' },
    })
    const current = model.getLatest()
    assert.equal(activeTabCloseTarget(current, handles)?.id, activeTabId)
    assert.deepEqual(nativeFocusedSplitPaneTarget({ activeTabId,
      focusedCellId: current.splits.focusedCellId, tabSlots }), {
      cellId: activeTabId === 11 ? 'left' : 'right', tabId: activeTabId,
    })
  }
})

test('no active or live target means no close, never a highlighted neighbor', () => {
  for (const activeTabId of [null, 99]) {
    assert.equal(activeTabCloseTarget({ activeTabId, orderedTabIds: [11, 12] }, handles), null)
    assert.equal(nativeFocusedSplitPaneTarget({ activeTabId, focusedCellId: 'left', tabSlots }), null)
  }
  assert.equal(activeTabCloseTarget({ activeTabId: 12, orderedTabIds: [11, 12] }, [handles[0]]), null)
  assert.equal(activeTabCloseTarget({ activeTabId: 12, orderedTabIds: [11, 12] },
    [handles[0], { ...handles[1], isDestroyed: true }]), null)
})

test('closing the selected split sends the active id, not the old focused cell, to native', async () => {
  const model = new TabWorkspaceModel()
  model.foldNativeCommit({ revision: 2, layoutRevision: 1, ids: [11, 12], activeTabId: 12 }, {
    splits: { slots: [slot], activeSlotId: 'split', focusedCellId: 'left' },
  })
  const closeIds: number[] = []
  model.bindNativeCapabilities({
    closeActiveTab: async (options) => {
      closeIds.push(options.activeTabId)
      return { acceptedRevision: 3, acceptedLayoutRevision: 2, ids: [11], activeTabId: 11,
        closedTabIds: [12], blockedTabIds: [], results: { 12: { closed: true } } }
    },
    readNativeSnapshot: () => ({ revision: 3, layoutRevision: 2, ids: [11], activeTabId: 11,
      states: [], groups: [], handles: [] }),
    resolveLiveNativeGroupId: () => null,
  } as unknown as Parameters<TabWorkspaceModel['bindNativeCapabilities']>[0])
  const target = activeTabCloseTarget(model.getLatest(), handles)
  assert.ok(target)
  const outcome = await model.closeActiveTab({ activeTabId: target.id })
  assert.deepEqual(closeIds, [12])
  assert.deepEqual(outcome?.closedTabIds, [12])
  assert.deepEqual(outcome?.snapshot.orderedTabIds, [11])
  assert.equal(outcome?.snapshot.activeTabId, 11)
})
