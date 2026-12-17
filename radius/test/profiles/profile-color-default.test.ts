import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_PROFILE_COLOR_ID,
  getProfileColorDefinition,
  resolveProfileColor,
} from '../../src/shared/profiles/palette.ts'

test('profile color defaults to blue when no valid color is set', () => {
  assert.equal(DEFAULT_PROFILE_COLOR_ID, 'blue')
  assert.equal(getProfileColorDefinition(undefined).id, 'blue')
  assert.equal(getProfileColorDefinition('not-a-profile-color').id, 'blue')
  assert.equal(resolveProfileColor(null).id, 'blue')
  assert.equal(resolveProfileColor({ id: 'default' }).id, 'blue')
  assert.equal(resolveProfileColor({ id: 'work' }).id, 'blue')
  assert.equal(resolveProfileColor({ id: 'work', color: 'purple' }).id, 'purple')
})
