import assert from 'node:assert/strict'
import test from 'node:test'

import { truncateProfileSwitcherLabel } from '../../src/renderer/features/profiles/lib/profile-switcher-label.ts'
import {
  getSidebarProfilePillMinimumWidth,
  getSidebarProfileSwitcherVariant,
  SIDEBAR_HEADER_ACTION_GAP_PX,
  SIDEBAR_HEADER_MIN_TRAILING_WIDTH_PX,
  SIDEBAR_PROFILE_LABEL_MAX_CHARS,
} from '../../src/renderer/features/tabs/lib/sidebar-profile-switcher.ts'

test('sidebar profile switcher uses the pill when the measured trailing controls leave enough room', () => {
  const minimumWidth = getSidebarProfilePillMinimumWidth(SIDEBAR_HEADER_MIN_TRAILING_WIDTH_PX)

  assert.equal(
    getSidebarProfileSwitcherVariant({
      collapsed: false,
      sidebarWidth: minimumWidth,
      trailingWidth: SIDEBAR_HEADER_MIN_TRAILING_WIDTH_PX,
    }),
    'pill',
  )
  assert.equal(
    getSidebarProfileSwitcherVariant({
      collapsed: false,
      sidebarWidth: minimumWidth - 1,
      trailingWidth: SIDEBAR_HEADER_MIN_TRAILING_WIDTH_PX,
    }),
    'icon',
  )
  assert.equal(
    getSidebarProfileSwitcherVariant({
      collapsed: true,
      sidebarWidth: 360,
      trailingWidth: SIDEBAR_HEADER_MIN_TRAILING_WIDTH_PX,
    }),
    'icon',
  )
})

test('sidebar profile switcher stays as a pill longer when downloads are not visible', () => {
  const tabSearchOnlyWidth = SIDEBAR_HEADER_MIN_TRAILING_WIDTH_PX
  const downloadsAndTabSearchWidth =
    SIDEBAR_HEADER_MIN_TRAILING_WIDTH_PX * 2 + SIDEBAR_HEADER_ACTION_GAP_PX
  const tabSearchOnlyMinimumWidth = getSidebarProfilePillMinimumWidth(tabSearchOnlyWidth)
  const downloadsMinimumWidth = getSidebarProfilePillMinimumWidth(downloadsAndTabSearchWidth)

  assert.ok(tabSearchOnlyMinimumWidth < downloadsMinimumWidth)
  assert.equal(
    getSidebarProfileSwitcherVariant({
      collapsed: false,
      sidebarWidth: downloadsMinimumWidth - 1,
      trailingWidth: tabSearchOnlyWidth,
    }),
    'pill',
  )
  assert.equal(
    getSidebarProfileSwitcherVariant({
      collapsed: false,
      sidebarWidth: downloadsMinimumWidth - 1,
      trailingWidth: downloadsAndTabSearchWidth,
    }),
    'icon',
  )
})

test('sidebar profile switcher truncates long profile names before CSS ellipsis', () => {
  assert.equal(
    truncateProfileSwitcherLabel('Google Chrome cheese', SIDEBAR_PROFILE_LABEL_MAX_CHARS),
    'Google Chr...',
  )
  assert.equal(
    truncateProfileSwitcherLabel('Work', SIDEBAR_PROFILE_LABEL_MAX_CHARS),
    'Work',
  )
})
