import assert from 'node:assert/strict'
import test from 'node:test'
import { cacheProjectGitSurfaceStatus } from '../../src/renderer/features/tabs/internal-pages/project-git-surface-state.ts'
import { browserShellTabExtrasStore, hostWindow, installBridge, settle } from './chat-command-bridge-harness.ts'

const runtime = { provider: 'codex-bridge', model: 'codex-bridge/gpt-5.4', intelligenceLevel: 'xhigh', speed: 'fast', agentExecutionMode: 'project' }

test('a blank chat page that reports ready gets an idle snapshot and no conversation', async (t) => {
  const bridge = installBridge({ url: 'radius://chat/' })
  t.after(bridge.dispose)

  bridge.command({ type: 'ready', chatId: null })
  await settle()

  const [snapshot] = bridge.snapshots()
  assert.deepEqual(snapshot.route, { chatId: null, exists: true, label: 'New Chat' })
  assert.equal(snapshot.conversation, undefined)
  assert.equal(snapshot.session?.isStreaming, false)
  assert.equal(snapshot.session?.messageCount, 0)
  assert.deepEqual(bridge.selections, [], 'no conversation is selected or created for a blank page')
  assert.deepEqual(bridge.callsTo('openChatInCurrentTab'), [], 'the tab is not navigated to a conversation')
  assert.deepEqual(bridge.callsTo('beginConversationTurn'), [])
})

test('ready resolves the chat from the surface binding, then the page address, then the restored tab', async (t) => {
  const conversations = ['bound', 'from-page', 'restored'].map(id => ({ id, label: id }))

  const bound = installBridge({ url: 'radius://chat/?id=from-page', conversations, surfaceBinding: { conversationId: 'bound' } })
  browserShellTabExtrasStore.updateExtras(bound.tabId, { activeConversationId: 'restored' })
  t.after(bound.dispose)
  bound.command({ type: 'ready', chatId: 'from-page' })
  await settle()
  assert.equal(bound.selections[0], 'bound')
  assert.equal(bound.snapshots().at(-1)?.route.chatId, 'bound')

  const fromPage = installBridge({ url: 'radius://chat/?id=from-page', conversations })
  t.after(fromPage.dispose)
  browserShellTabExtrasStore.updateExtras(fromPage.tabId, { activeConversationId: 'restored' })
  fromPage.command({ type: 'ready', chatId: 'from-page' })
  await settle()
  assert.equal(fromPage.selections[0], 'from-page')
  assert.equal(fromPage.snapshots().at(-1)?.route.chatId, 'from-page')

  const restored = installBridge({ url: 'radius://chat/', conversations })
  t.after(restored.dispose)
  browserShellTabExtrasStore.updateExtras(restored.tabId, { activeConversationId: 'restored' })
  restored.command({ type: 'ready', chatId: null })
  await settle()
  assert.equal(restored.selections[0], 'restored')
  assert.equal(restored.snapshots().at(-1)?.route.chatId, 'restored')
  assert.equal(restored.snapshots().at(-1)?.conversation?.id, 'restored')
})

test('picking a start runtime persists it and republishes the blank composer, only for a blank chat tab', (t) => {
  const bridge = installBridge({ url: 'radius://chat/' })
  t.after(bridge.dispose)

  bridge.command({ type: 'select-start-runtime', runtime })

  const stored = browserShellTabExtrasStore.getExtras(bridge.tabId)?.startChatRuntime
  assert.equal(stored?.provider, runtime.provider)
  assert.equal(stored?.model, runtime.model)
  const [snapshot] = bridge.snapshots()
  assert.deepEqual(snapshot.route, { chatId: null, exists: true, label: 'New Chat' })
  assert.equal(snapshot.runtime?.model, runtime.model, 'the acknowledgment carries the runtime that was just stored')

  const otherRuntime = { ...runtime, model: 'codex-bridge/gpt-5.5' }
  bridge.setTab({ url: 'radius://chat/?id=existing' })
  bridge.command({ type: 'select-start-runtime', runtime: otherRuntime })
  bridge.setTab(null)
  bridge.command({ type: 'select-start-runtime', runtime: otherRuntime })

  assert.equal(browserShellTabExtrasStore.getExtras(bridge.tabId)?.startChatRuntime?.model, runtime.model,
    'a conversation tab or a missing tab keeps the stored runtime')
  assert.equal(bridge.snapshots().length, 1, 'a rejected command publishes nothing')
})

test('switching the tab to another worktree resends the snapshot with the new project', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const bridge = installBridge({ url: 'radius://chat/' })
  const other = installBridge({ url: 'radius://chat/' })
  t.after(bridge.dispose)
  t.after(other.dispose)
  browserShellTabExtrasStore.updateExtras(bridge.tabId, { projectPath: '/repo/main', projectLabel: 'main' })
  bridge.command({ type: 'ready', chatId: null })
  t.mock.timers.tick(0)
  assert.equal(bridge.snapshots().at(-1)?.surface?.project?.projectPath, '/repo/main')
  const before = bridge.snapshots().length

  browserShellTabExtrasStore.updateExtras(other.tabId, { projectPath: '/repo/elsewhere' })
  t.mock.timers.tick(0)
  assert.equal(bridge.snapshots().length, before, 'another tab changing worktree does not touch this page')

  browserShellTabExtrasStore.updateExtras(bridge.tabId, {
    projectPath: '/repo/feature', projectLabel: 'feature', workspaceKind: 'worktree', workspaceId: 'feature',
  })
  assert.equal(bridge.snapshots().length, before, 'the resend waits one tick for the host to commit')
  t.mock.timers.tick(0)

  assert.equal(bridge.snapshots().length, before + 1)
  const project = bridge.snapshots().at(-1)?.surface?.project
  assert.equal(project?.projectPath, '/repo/feature')
  assert.equal(project?.workspaceId, 'feature')
})

test('a project git change refreshes the snapshot through the tab bindings current at that moment', async (t) => {
  const bridge = installBridge({ url: 'radius://chat/?id=chat', conversations: [{ id: 'chat', label: 'Chat' }] })
  t.after(bridge.dispose)
  browserShellTabExtrasStore.updateExtras(bridge.tabId, { projectPath: '/repo/first' })
  bridge.command({ type: 'ready', chatId: 'chat' })
  await settle()
  assert.equal(bridge.snapshots().at(-1)?.surface?.project?.projectPath, '/repo/first')

  // The host re-rendered: the tab is now bound to another project.
  bridge.replaceDeps({ getBrowserTabExtras: () => ({ projectPath: '/repo/second' }) })
  const before = bridge.snapshots().length
  cacheProjectGitSurfaceStatus({
    success: true, isGitRepository: true, projectPath: '/repo/second', currentBranch: 'feature', defaultBranch: 'main',
    dirtyFileCount: 2, branches: [{ name: 'feature', isCurrent: true, uncommittedFileCount: 2 }],
  })

  assert.equal(bridge.snapshots().length, before + 1)
  const surface = bridge.snapshots().at(-1)?.surface
  assert.equal(surface?.project?.projectPath, '/repo/second')
  assert.equal(surface?.git?.currentBranch, 'feature')
  assert.equal(surface?.git?.status, 'ready')

  cacheProjectGitSurfaceStatus({
    success: true, isGitRepository: true, projectPath: '/repo/first', currentBranch: 'stale', defaultBranch: 'main',
    dirtyFileCount: 0, branches: [],
  })
  assert.equal(bridge.snapshots().length, before + 1, 'a change in the project the tab left sends nothing')
})

for (const transports of [
  ['sendToInternalPage', 'postMessage', 'send'],
  ['postMessage', 'send'],
  ['send'],
] as const) {
  test(`a terminal toggle reaches the page once, over ${transports[0]} when ${transports.join(', ')} exist`, (t) => {
    const bridge = installBridge({ transports: [...transports] })
    const other = installBridge({ transports: [...transports] })
    t.after(bridge.dispose)
    t.after(other.dispose)

    hostWindow.dispatchEvent(new CustomEvent('browser-shell:newtab-terminal-toggle', { detail: { browserTabId: bridge.tabId } }))

    assert.deepEqual(bridge.posted, [{ transport: transports[0], channel: 'newtab:toggle-terminal', payload: {} }])
    assert.deepEqual(other.posted, [], 'only the bridge whose tab was targeted posts')

    hostWindow.dispatchEvent(new CustomEvent('browser-shell:project-terminal-toggle', {
      detail: { browserTabId: bridge.tabId, focusIfOpen: true },
    }))
    assert.deepEqual(bridge.posted.at(-1), { transport: transports[0], channel: 'newtab:toggle-terminal', payload: { focusIfOpen: true } })
    assert.equal(bridge.posted.length, 2)
  })
}
