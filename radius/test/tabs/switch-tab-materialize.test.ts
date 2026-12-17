import assert from 'node:assert/strict'
import test from 'node:test'

import { switchTargetNeedsMaterialize } from '../../src/renderer/features/tabs/runtime/switch-tab-materialize.ts'

test('switching to a tab native reports as unmaterialized materializes it even when the renderer has a handle', () => {
  assert.equal(switchTargetNeedsMaterialize(true, { materialized: false }), true)
})

test('a switch to a live tab does not materialize it again', () => {
  assert.equal(switchTargetNeedsMaterialize(true, { materialized: true }), false)
  assert.equal(switchTargetNeedsMaterialize(true, {}), false)
  assert.equal(switchTargetNeedsMaterialize(true, undefined), false)
})

test('a switch to a tab the renderer has no handle for materializes it only when native knows the tab', () => {
  assert.equal(switchTargetNeedsMaterialize(false, { materialized: true }), true)
  assert.equal(switchTargetNeedsMaterialize(false, { materialized: false }), true)
  assert.equal(switchTargetNeedsMaterialize(false, undefined), false)
})
