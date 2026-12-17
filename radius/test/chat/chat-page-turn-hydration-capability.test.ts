import assert from 'node:assert/strict'
import test from 'node:test'

import {
  CHAT_PAGE_SURFACE_OWNED_TURN_HYDRATION_VERSION,
  type ChatPageVisibilityStatePayload,
} from '../../src/shared/internal-pages/contracts/chat'
import { toChatPageCommand } from '../../src/renderer/features/tabs/hooks/chat-page-command'
import { isChatPageForegroundForTranscript } from '../../src/renderer/internal-pages/chat/chat-page-foreground'

const hostState = (state: Partial<ChatPageVisibilityStatePayload>): ChatPageVisibilityStatePayload => ({
  browserTabId: 1, active: false, pageVisible: false, source: 'tab-runtime', ...state,
})

test('visible chat pages start viewport hydration before host visibility replay', () => {
  // The document's own visibility is an immediate foreground signal, both
  // before the host replays its payload and on every later tab return, so
  // transcript work never waits on the shell's post-activation effect.
  assert.equal(isChatPageForegroundForTranscript(null, true), true)
  assert.equal(isChatPageForegroundForTranscript(hostState({}), true), true)
  assert.equal(isChatPageForegroundForTranscript(null, false), false)
})

test('a hidden document follows the host: the active or compositor-visible tab is foreground', () => {
  assert.equal(isChatPageForegroundForTranscript(hostState({ active: true }), false), true)
  assert.equal(isChatPageForegroundForTranscript(hostState({ pageVisible: true }), false), true)
  assert.equal(isChatPageForegroundForTranscript(hostState({}), false), false)
})

test('the host accepts message patches only from a ready page that declares surface-owned hydration', () => {
  const ready = (capabilities: Record<string, unknown>) => toChatPageCommand({ type: 'ready', chatId: 'chat', capabilities })
  const hydration = CHAT_PAGE_SURFACE_OWNED_TURN_HYDRATION_VERSION
  assert.deepEqual(ready({ surfaceOwnedTurnHydration: hydration, messageReferences: true }), {
    type: 'ready', chatId: 'chat', capabilities: { surfaceOwnedTurnHydration: hydration, messageReferences: true },
  })
  assert.deepEqual(ready({ surfaceOwnedTurnHydration: hydration, messageReferences: 'yes' }), {
    type: 'ready', chatId: 'chat', capabilities: { surfaceOwnedTurnHydration: hydration, messageReferences: false },
  })
  assert.deepEqual(ready({ messageReferences: true }), { type: 'ready', chatId: 'chat' })
})
