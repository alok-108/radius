import assert from 'node:assert/strict'
import test from 'node:test'

import { splitSegmentPointerDownOptions } from '../../src/renderer/features/tabs/lib/sidebar-split-segment-drag.ts'

test('grabbing the second segment of a split row drags the whole row, keyed to its primary leaf', () => {
  const options = splitSegmentPointerDownOptions(11, 12, 'cell-12')
  assert.equal(options.dragTabId, 11, 'the row is keyed by its primary leaf, not the grabbed one')
  assert.equal('draggedTabIds' in options, false, 'no draggedTabIds: the drag defaults to every leaf of the row')
  assert.deepEqual(options.selectTab, { tabId: 12, options: { focusedCellId: 'cell-12' } },
    'the grabbed leaf still drives selection and cell focus')
})
