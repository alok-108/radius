import assert from 'node:assert/strict'
import test from 'node:test'

import {
  clampSidebarWidth,
  DEFAULT_SIDEBAR_WIDTH_PX,
  EXPANDED_MACOS_MIN_SIDEBAR_WIDTH_PX,
  getMinimumSidebarWidth,
  MAX_SIDEBAR_WIDTH_PX,
  MIN_SIDEBAR_WIDTH_PX,
} from '../../src/renderer/features/tabs/lib/sidebar-width.ts'

test('sidebar width clamps invalid, narrow, wide, and fractional values', () => {
  assert.equal(clampSidebarWidth(Number.NaN), DEFAULT_SIDEBAR_WIDTH_PX)
  assert.equal(clampSidebarWidth(MIN_SIDEBAR_WIDTH_PX - 100), MIN_SIDEBAR_WIDTH_PX)
  assert.equal(clampSidebarWidth(MAX_SIDEBAR_WIDTH_PX + 100), MAX_SIDEBAR_WIDTH_PX)
  assert.equal(clampSidebarWidth(220.6), 221)
})

test('sidebar minimum width expands with macOS titlebar spacing', () => {
  assert.equal(getMinimumSidebarWidth(15), MIN_SIDEBAR_WIDTH_PX)
  assert.equal(getMinimumSidebarWidth(26), EXPANDED_MACOS_MIN_SIDEBAR_WIDTH_PX)
  assert.equal(
    clampSidebarWidth(MIN_SIDEBAR_WIDTH_PX - 100, EXPANDED_MACOS_MIN_SIDEBAR_WIDTH_PX),
    EXPANDED_MACOS_MIN_SIDEBAR_WIDTH_PX,
  )
})
