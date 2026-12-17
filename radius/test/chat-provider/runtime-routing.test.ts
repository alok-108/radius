import { toChatPageCommand } from '../../src/renderer/features/tabs/hooks/chat-page-command.ts'
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  CODEX_BRIDGE_DEFAULT_RUNTIME_MODEL_ID,
  CODEX_BRIDGE_PROVIDER_ID,
} from '../../src/shared/codex/codex-bridge-runtime.ts'
import {
  CURSOR_AGENT_DEFAULT_RUNTIME_MODEL_ID,
  CURSOR_AGENT_PROVIDER_ID,
} from '../../src/shared/cursor/cursor-agent-runtime.ts'
import {
  clearBrowserShellChatContext,
  getBrowserShellChatContext,
  setBrowserShellChatContext,
} from '../../src/renderer/features/chat/host/browser-shell-chat-context-registry.ts'
import type {
  BrowserShellChatContext,
} from '../../src/renderer/features/chat/host/browser-shell-chat-host.tsx'
import {
  resolveBrowserShellRuntimeSelection,
  resolveBrowserShellRuntimeSelectionForModelSelection,
} from '../../src/renderer/features/chat/runtime/browser-shell-runtime-selection.ts'

function testChatContext({
  scopeId,
  sessionId,
  provider,
  model,
  revision,
  url,
}: {
  scopeId: string
  sessionId: string
  provider: string
  model: string
  revision: number
  url: string
}): BrowserShellChatContext {
  const runtime = resolveBrowserShellRuntimeSelection({
    patch: {
      provider,
      model,
      revision,
      agentExecutionMode: 'project',
    },
  })
  const browserTab = {
    tabId: '1',
    title: 'Test Tab',
    url,
  }
  return {
    identity: {
      browserTabId: 1,
      conversationId: 'test-conversation',
      sessionId,
      scopeId,
      persistenceRootPath: `test:${scopeId}:${sessionId}`,
      cwdPath: '/tmp/test-project',
    },
    runtime,
    currentBrowserTab: browserTab,
    visibleBrowserTabs: [browserTab],
    openBrowserTabs: [browserTab],
    browserUrl: url,
    capabilities: {
      images: provider !== CURSOR_AGENT_PROVIDER_ID,
      attachments: provider !== CURSOR_AGENT_PROVIDER_ID,
      pdfs: provider !== CURSOR_AGENT_PROVIDER_ID,
      mcp: false,
      skills: provider !== CURSOR_AGENT_PROVIDER_ID,
      checkpoints: false,
    },
  }
}

test('runtime model-selection helper switches to the explicit harness provider', () => {
  const runtime = resolveBrowserShellRuntimeSelection({
    patch: {
      provider: CODEX_BRIDGE_PROVIDER_ID,
      model: CODEX_BRIDGE_DEFAULT_RUNTIME_MODEL_ID,
    },
  })
  const nextRuntime = resolveBrowserShellRuntimeSelectionForModelSelection({
    runtime,
    selection: {
      provider: CURSOR_AGENT_PROVIDER_ID,
      model: CURSOR_AGENT_DEFAULT_RUNTIME_MODEL_ID,
    },
  })

  assert.equal(nextRuntime.provider, CURSOR_AGENT_PROVIDER_ID)
  assert.equal(nextRuntime.model, CURSOR_AGENT_DEFAULT_RUNTIME_MODEL_ID)
})

test('chat context registry preserves fresher runtime revisions while accepting context updates', () => {
  const scopeId = 'test-runtime-revision-scope'
  const sessionId = 'test-runtime-revision-session'
  clearBrowserShellChatContext(scopeId, sessionId)

  setBrowserShellChatContext(
    scopeId,
    sessionId,
    testChatContext({
      scopeId,
      sessionId,
      provider: CURSOR_AGENT_PROVIDER_ID,
      model: CURSOR_AGENT_DEFAULT_RUNTIME_MODEL_ID,
      revision: 3,
      url: 'https://old.example/',
    }),
  )
  setBrowserShellChatContext(
    scopeId,
    sessionId,
    testChatContext({
      scopeId,
      sessionId,
      provider: CODEX_BRIDGE_PROVIDER_ID,
      model: CODEX_BRIDGE_DEFAULT_RUNTIME_MODEL_ID,
      revision: 2,
      url: 'https://new.example/',
    }),
  )

  const preserved = getBrowserShellChatContext(scopeId, sessionId)
  assert.equal(preserved?.runtime.provider, CURSOR_AGENT_PROVIDER_ID)
  assert.equal(preserved?.runtime.model, CURSOR_AGENT_DEFAULT_RUNTIME_MODEL_ID)
  assert.equal(preserved?.runtime.revision, 3)
  assert.equal(preserved?.currentBrowserTab?.url, 'https://new.example/')
  assert.equal(preserved?.browserUrl, 'https://new.example/')

  setBrowserShellChatContext(
    scopeId,
    sessionId,
    testChatContext({
      scopeId,
      sessionId,
      provider: CODEX_BRIDGE_PROVIDER_ID,
      model: CODEX_BRIDGE_DEFAULT_RUNTIME_MODEL_ID,
      revision: 4,
      url: 'https://latest.example/',
    }),
  )

  const advanced = getBrowserShellChatContext(scopeId, sessionId)
  assert.equal(advanced?.runtime.provider, CODEX_BRIDGE_PROVIDER_ID)
  assert.equal(advanced?.runtime.revision, 4)
  assert.equal(advanced?.currentBrowserTab?.url, 'https://latest.example/')

  clearBrowserShellChatContext(scopeId, sessionId)
})

test('send and steer page commands keep their selected runtime through parsing', () => {
  for (const type of ['send', 'steer'] as const) {
    const runtime = { provider: 'codex-bridge', model: 'gpt-5', revision: 7 }
    const parsed = toChatPageCommand({ type, chatId: 'chat', text: 'hello', runtime })
    assert.ok(parsed?.type === type)
    assert.deepEqual(parsed.runtime, runtime)
  }
})
