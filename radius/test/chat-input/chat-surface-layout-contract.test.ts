import assert from 'node:assert/strict'
import test from 'node:test'

import {
  getChatInputBackingBottomExtensionPx,
} from '../../src/renderer/features/chat/components/chat-input-backing-geometry'
import {
  startComposerDropdownController,
  type PageComposerController,
} from '../../src/renderer/internal-pages/chat/start-composer-controller.ts'

test('composer backing geometry covers the full rendered footer without moving its top edge', () => {
  assert.equal(
    getChatInputBackingBottomExtensionPx({ bottom: 900 }, { bottom: 863 }),
    37,
    'branch footer and frame padding should be covered to the frame bottom',
  )
  assert.equal(
    getChatInputBackingBottomExtensionPx({ bottom: 900.2 }, { bottom: 894 }),
    7,
    'fractional layout pixels should round outward so no transcript sliver remains',
  )
  assert.equal(
    getChatInputBackingBottomExtensionPx({ bottom: 900 }, { bottom: 901 }),
    0,
    'unexpected inverted geometry should never pull the backing upward',
  )
})

test('the start composer opens the provider menu downward and the model menu upward, without a branch picker', () => {
  const controller = {
    showBranchDropdown: true,
    providers: { selected: 'codex', openDirection: 'up' },
    models: { selected: 'gpt', openDirection: 'down' },
    placeholder: 'Ask anything',
  } as unknown as PageComposerController

  assert.deepEqual(startComposerDropdownController(controller), {
    showBranchDropdown: false,
    providers: { selected: 'codex', openDirection: 'down' },
    models: { selected: 'gpt', openDirection: 'up' },
    placeholder: 'Ask anything',
  })
  assert.deepEqual(
    startComposerDropdownController({ placeholder: 'Ask anything' } as unknown as PageComposerController),
    { showBranchDropdown: false, providers: undefined, models: undefined, placeholder: 'Ask anything' },
  )
})
