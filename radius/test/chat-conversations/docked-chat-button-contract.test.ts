import assert from 'node:assert/strict'
import test from 'node:test'

import { isNewtabUrl } from '../../src/shared/internal-pages/urls.ts'
import { postTerminalToggleToWebContents } from '../../src/renderer/features/shell/components/terminal-toggle-message.ts'
import { chatHostReducer } from '../../src/renderer/features/chat/host/browser-shell-chat-host-reducer.ts'
import { conversationHasMessageActivity } from '../../src/renderer/features/chat/host/browser-shell-chat-host-selectors.ts'
import {
  CHAT_HOST_REDUCER_DEPS,
  createInitialBrowserShellChatHostState,
  type BrowserShellChatHostState,
} from '../../src/renderer/features/chat/host/browser-shell-chat-host-state.ts'
import { RendererChatConversationService } from '../../src/renderer/features/chat/host/renderer-chat-conversation-service.ts'
import type { WebContentsHandle } from '../../src/renderer/features/tabs/runtime/tab-manager.ts'

type Transport = 'sendToInternalPage' | 'internalPages.postMessage' | 'internalPages.send'

function pageWith(transports: Transport[]) {
  const posted: unknown[][] = []
  const record = (transport: Transport) => (...args: unknown[]) => { posted.push([transport, ...args]) }
  const has = (transport: Transport) => transports.includes(transport)
  const webContents = {
    ...(has('sendToInternalPage') ? { sendToInternalPage: record('sendToInternalPage') } : {}),
    internalPages: {
      ...(has('internalPages.postMessage') ? { postMessage: record('internalPages.postMessage') } : {}),
      ...(has('internalPages.send') ? { send: record('internalPages.send') } : {}),
    },
  } as unknown as WebContentsHandle
  return { webContents, posted }
}

function stateWithBlankChat(): BrowserShellChatHostState {
  const conversation = { id: 'chat-1', label: 'Chat', labelSource: 'default' as const, createdAt: 1, lastUsedAt: 1 }
  return {
    ...createInitialBrowserShellChatHostState(),
    conversationsByScopeId: { scope: [conversation] },
    conversationHistoryByScopeId: { scope: [conversation] },
  }
}

test('the chrome terminal button sends one toggle over the first available page transport', () => {
  const all = pageWith(['sendToInternalPage', 'internalPages.postMessage', 'internalPages.send'])
  assert.equal(postTerminalToggleToWebContents(all.webContents), true)
  assert.deepEqual(all.posted, [['sendToInternalPage', 'newtab:toggle-terminal', {}]],
    'a second toggle on another transport would close the dock the first one opened')

  const legacy = pageWith(['internalPages.postMessage', 'internalPages.send'])
  assert.equal(postTerminalToggleToWebContents(legacy.webContents, { focusIfOpen: true }), true)
  assert.deepEqual(legacy.posted, [['internalPages.postMessage', 'newtab:toggle-terminal', { focusIfOpen: true }]])

  const oldest = pageWith(['internalPages.send'])
  assert.equal(postTerminalToggleToWebContents(oldest.webContents, { focusIfOpen: false }), true)
  assert.deepEqual(oldest.posted, [['internalPages.send', 'newtab:toggle-terminal', {}]])

  assert.equal(postTerminalToggleToWebContents(pageWith([]).webContents), false)
  assert.equal(postTerminalToggleToWebContents(null), false)
})

test('a chat counts as having messages once a turn begins or restored history marks it', () => {
  const blank = stateWithBlankChat()
  assert.equal(conversationHasMessageActivity(blank, 'chat-1'), false)
  assert.equal(conversationHasMessageActivity(blank, null), false)

  const sent = chatHostReducer(blank, {
    kind: 'beginConversationTurn',
    scopeId: 'scope',
    conversationId: 'chat-1',
    selection: {
      provider: 'pi', model: 'pi-default', intelligenceLevel: 'xhigh', speed: 'standard',
      agentExecutionMode: 'no-project-browsing', permissionMode: 'ask', chatMode: 'agent',
    },
    timestamp: 10,
  }, CHAT_HOST_REDUCER_DEPS)
  assert.equal(conversationHasMessageActivity(sent, 'chat-1'), true)

  let restored = stateWithBlankChat()
  const service = new RendererChatConversationService({
    getSnapshot: () => restored,
    setState: (update) => {
      const next = typeof update === 'function' ? update(restored) : update
      const changed = next !== restored
      restored = next
      return changed
    },
  })
  assert.equal(service.markConversationMessageActivity('scope', 'chat-1', 20), true)
  assert.equal(conversationHasMessageActivity(restored, 'chat-1'), true)
  assert.equal(conversationHasMessageActivity(restored, 'another-chat'), false)
})

test('newtab URL helper still identifies stateful newtab routes', () => {
  assert.equal(isNewtabUrl('radius://chat/'), true)
  assert.equal(isNewtabUrl('radius://chat/?projectAttached=1#ready'), true)
  assert.equal(isNewtabUrl('radius://newtab/'), true)
  assert.equal(isNewtabUrl('radius://newtab'), true)
  assert.equal(isNewtabUrl('radius://newtab/?projectAttached=1#ready'), true)
  assert.equal(isNewtabUrl('radius://newtab/start-chat?prompt=hello'), false)
  assert.equal(isNewtabUrl('radius://chat/?id=abc'), false)
  assert.equal(isNewtabUrl('https://example.com'), false)
})
