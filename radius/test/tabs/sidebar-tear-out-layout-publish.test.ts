import assert from 'node:assert/strict'
import test from 'node:test'

import {
  collapsedSidebarTearOutLayout,
  createDragCommitLayoutPublishGate,
} from '../../src/renderer/features/tabs/lib/sidebar-tear-out-layout-publish.ts'

function publisher() {
  const published: string[] = []
  return {
    published,
    now: () => { published.push('now') },
    nextFrame: () => { published.push('next-frame') },
  }
}

test('slot changes publish the tear-out layout at once while no drag is active', () => {
  const gate = createDragCommitLayoutPublishGate()
  const p = publisher()
  gate.slotsChanged({ dragSceneActive: false, tornOut: false }, p.now)
  gate.flush(p.nextFrame)
  assert.deepEqual(p.published, ['now'], 'nothing was skipped, so release replays nothing')
})

test('an in-strip drag skips its commit publishes and replays one on release', () => {
  const gate = createDragCommitLayoutPublishGate()
  const p = publisher()
  for (let commit = 0; commit < 3; commit += 1) {
    gate.slotsChanged({ dragSceneActive: true, tornOut: false }, p.now)
  }
  assert.deepEqual(p.published, [])
  gate.flush(p.nextFrame)
  gate.flush(p.nextFrame)
  assert.deepEqual(p.published, ['next-frame'], 'exactly one replay after release')
})

test('a drag lifted into a tear-out publishes at once, so its own window stays a re-dock target', () => {
  const gate = createDragCommitLayoutPublishGate()
  const p = publisher()
  gate.slotsChanged({ dragSceneActive: true, tornOut: false }, p.now)
  gate.slotsChanged({ dragSceneActive: true, tornOut: true }, p.now)
  gate.flush(p.nextFrame)
  assert.deepEqual(p.published, ['now'], 'the lift publish supersedes the skipped one')
})

test('a collapsed sidebar publishes a zero-width tab bar with no slots', () => {
  const rect = { x: 10, y: 40, width: 220, height: 600 }
  assert.deepEqual(collapsedSidebarTearOutLayout(rect), {
    tabBarRect: { x: 10, y: 40, width: 0, height: 600 },
    slots: [],
    orientation: 'vertical',
  })
  assert.equal(rect.width, 220)
})
