import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import { chatSteerAttachments, chatSteerFileAttachments } from '../../src/shared/chat/steer-attachments'
import { chatSteerBlockReason } from '../../src/renderer/features/chat/host/chat-steer-policy'
import { isChatPageUrl, parseChatPageUrl } from '../../src/shared/chat/chat-url'
import { computeChatSnapshotSignature } from '../../src/shared/internal-pages/chat-snapshot-signature'
import type { ChatPageSnapshot } from '../../src/shared/internal-pages/contracts/chat'
import type { BrowserShellChatTurnSteerRequest, BrowserShellChatTurnSteerResponse } from '../../src/shared/chat/contracts'
import type { ChatMessage } from '@inspector/contracts'
import { webMessageBuilder } from '../../src/renderer/features/chat/transport/web-message-builder'
import type { BrowserShellPendingSteersStore } from '../../src/renderer/features/chat/host/browser-shell-pending-steers-store'
import type { BrowserShellQueuedMessagesStore } from '../../src/renderer/features/chat/host/browser-shell-queued-messages-store'

function parse(relative: string) {
  return ts.createSourceFile(relative, readFileSync(new URL(relative, import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true)
}
const bridge = parse('../../src/renderer/features/tabs/hooks/chat-command-bridge.ts')
const install = bridge.statements.find((node): node is ts.FunctionDeclaration =>
  ts.isFunctionDeclaration(node) && node.name?.text === 'installChatCommandBridge')!
const handlers = install.body!.statements.filter(node => ts.isVariableStatement(node)
  && node.declarationList.declarations.some(declaration => ['handleSteerCommand', 'handleQueueSteerCommand'].includes(declaration.name.getText(bridge))))
const snapshotFlow = install.body!.statements.filter(node => ts.isVariableStatement(node)
  && node.declarationList.declarations.some(declaration => [
    'lastSnapshotSignatureByConversationId', 'sendChatSnapshot', 'handleReady',
    'runChatReadyForUrl', 'activeTabSnapshotRefreshTimer', 'scheduleActiveTabSnapshotRefresh',
    'pageReadyForDocument', 'hostReadySnapshotFallbackTimer', 'clearHostReadySnapshotFallback',
    'resetDocumentReadyState',
  ].includes(declaration.name.getText(bridge))))
const readyConstants = bridge.statements.filter(node => ts.isVariableStatement(node)
  && node.declarationList.declarations.some(declaration => ['HOST_READY_SNAPSHOT_FALLBACK_MS'].includes(declaration.name.getText(bridge))))
const queueSubscription = install.body!.statements.find(node => ts.isExpressionStatement(node)
  && node.getText(bridge).startsWith('commandCleanups.push(browserShellQueuedMessagesStore.subscribe('))!
const pendingSubscription = install.body!.statements.find(node => ts.isExpressionStatement(node)
  && node.getText(bridge).startsWith('commandCleanups.push(browserShellPendingSteersStore.subscribe('))!
const pendingSource = parse('../../src/renderer/features/chat/host/browser-shell-pending-steers-store.ts')
const pendingDeclarations = pendingSource.statements.filter(node => !ts.isImportDeclaration(node))
const toImage = bridge.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'toSteerImage')!
const store = parse('../../src/renderer/features/chat/host/browser-shell-queued-messages-store.ts')
const targetSource = parse('../../src/renderer/features/chat/host/browser-shell-steer-target.ts')
const target = targetSource.statements.find(node => ts.isFunctionDeclaration(node))!
const storeDeclarations = store.statements.filter(node =>
  ts.isClassDeclaration(node) && node.name?.text === 'BrowserShellQueuedMessagesStore'
  || ts.isFunctionDeclaration(node) && node.name?.text === 'queueKey'
  || ts.isVariableStatement(node) && node.declarationList.declarations.some(declaration => ['EMPTY_QUEUE', 'MAX_BACKGROUND_SEND_ATTEMPTS'].includes(declaration.name.getText(store))))
// Execute the production bridge handlers and queue, with only IPC/provider boundaries replaced.
const compiled = ts.transpileModule([
  ...storeDeclarations.map(node => node.getText(store)),
  ...pendingDeclarations.map(node => node.getText(pendingSource)),
  'const browserShellQueuedMessagesStore = new BrowserShellQueuedMessagesStore(probe)',
  'const handledClientMessageIds = new Set()',
  toImage.getText(bridge),
  target.getText(targetSource),
  ...handlers.map(node => node.getText(bridge)),
  ...readyConstants.map(node => node.getText(bridge)),
  ...snapshotFlow.map(node => node.getText(bridge)),
  `if (enableSnapshots) { const commandCleanups = []; ${queueSubscription.getText(bridge)} ${pendingSubscription.getText(bridge)} }`,
  'exports.store = browserShellQueuedMessagesStore; exports.steer = handleQueueSteerCommand; exports.pending = browserShellPendingSteersStore',
  // Queue refreshes target a document whose page already confirmed `ready`;
  // before that the bridge defers snapshots until the page can receive them.
  'exports.markPageReady = () => { pageReadyForDocument = true }',
].join('\n'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText

function fixture(enableSnapshots = false, starting = false) {
  const requests: BrowserShellChatTurnSteerRequest[] = []
  const injected: unknown[] = []
  const results: { queued?: boolean; error?: string }[] = []
  const snapshots: ChatPageSnapshot[] = []
  let reply!: (response: BrowserShellChatTurnSteerResponse) => void
  const exports = {} as { store: BrowserShellQueuedMessagesStore; pending: BrowserShellPendingSteersStore; steer: (command: unknown) => unknown; markPageReady: () => void }
  const context = { identity: { scopeId: 'scope', sessionId: 'session', conversationId: 'chat' }, runtime: { provider: 'codex-bridge', model: 'test' }, openBrowserTabs: [] }
  const selected = { scopeId: 'scope', browserTabId: 1, conversation: { id: 'chat', label: 'Test', inputState: { inputValue: '' } } }
  const messages: ChatMessage[] = [{ id: 'initial', role: 'user', parts: [{ type: 'text', text: 'Initial message' }] }]
  let streaming = true
  let turnSnapshot = { activeTurnId: starting ? null : 'turn', activeRequestId: starting ? null : 'request', isStreaming: !starting, agentRuns: [] }
  const turnListeners = new Set<() => void>()
  const sessionListeners = new Set<(state: { messages: ChatMessage[] }) => void>()
  vm.runInNewContext(compiled, {
    exports, Error, webMessageBuilder, chatSteerAttachments, chatSteerFileAttachments, chatSteerBlockReason,
    enableSnapshots, setTimeout, clearTimeout, computeChatSnapshotSignature, isChatPageUrl, parseChatPageUrl,
    disposed: false, turnHydrationMode: 'surface-owned', pendingHistoryLoads: new Set(), initializingHistorySessions: new Set(),
    historyBindingGeneration: 0, getRequest: () => ({ profileId: 'profile' }),
    probe: { isStreaming: () => true, subscribe: () => () => {}, send: () => assert.fail('Queue must not drain during the steer') },
    logChatSendDebug() {}, warnChatSendDebug() {}, debugChatSend() {}, warnChatSend() {},
    wc: { id: 1, internalPages: { postMessage: (channel: string, payload: ChatPageSnapshot) => {
      assert.equal(channel, 'chat:snapshot')
      snapshots.push(payload)
    } } },
    ensureCommandSession: () => ({ context, identity: { scopeId: 'scope', conversation: { id: 'chat' } } }),
    getDeps: () => ({ beginConversationTurn() {}, getBrowserTabExtras: () => null,
      conversationFaviconStatusById: { chat: 'streaming' }, setConversationHoverPreviewText() {},
    }),
    getTab: () => ({ tabId: 1, url: 'radius://chat/?id=chat' }),
    getSurfaceBinding: () => null,
    dispatchNewtabReady() {}, postAppearanceStateToInternalPage() {}, debugProjectGitBranchSync() {},
    selectConversationForSurface: () => selected, resolveSelectedChatContext: () => context,
    rendererChatConversationService: {
      // This fixture owns a selected, live runtime, not a restored model awaiting
      // persistence reconciliation. Queue refreshes must not recover it.
      shouldRestoreRuntime: (conversationId: string) => {
        assert.equal(conversationId, selected.conversation.id)
        return !context.runtime.model
      },
      recoverConversationForTab: () => assert.fail('The selected live conversation must not be recovered'),
    },
    getPendingSeedForBrowserTab: () => undefined, bindLiveSession() {}, refreshProjectGitSurfaceState() {},
    syncConversationFaviconStatus: () => 'streaming',
    buildProjectSnapshot: () => ({ projectPath: null }), bindProjectGitLiveStatus() {},
    buildGitSnapshot: () => ({ currentBranch: null, status: 'ready', branches: [] }),
    resolvePendingReplacementIndex: () => undefined, toConversationSnapshot: () => selected.conversation,
    queuedEditImageAttachments: () => [], setRadiusCoreSurfaceChatConversationScope() {},
    browserShellRadiusTurnStore: {
      getSnapshot: () => turnSnapshot,
      subscribe: (_scope: string, _session: string, listener: () => void) => {
        turnListeners.add(listener)
        return () => turnListeners.delete(listener)
      },
    },
    stripTransientAttachmentData: (files: unknown[]) => files,
    window: { browserShell: { chatTurnSteer: (request: BrowserShellChatTurnSteerRequest) => {
      requests.push(request)
      return new Promise<BrowserShellChatTurnSteerResponse>(resolve => { reply = resolve })
    } } },
    BrowserShellStreamingSessionService: {
      injectUserMessage: (scope: string, session: string, input: Parameters<typeof webMessageBuilder.createUserMessage>[0]) => {
        injected.push([scope, session, input])
        messages.push(webMessageBuilder.createUserMessage(input))
        for (const listener of sessionListeners) listener({ messages })
      }, getMessages: () => messages,
      // sendChatSnapshot consults the live session for streaming state (32de949d17).
      isStreaming: () => streaming,
      subscribe: (_scope: string, _session: string, listener: (state: { messages: ChatMessage[] }) => void) => {
        sessionListeners.add(listener)
        listener({ messages })
        return () => sessionListeners.delete(listener)
      },
    },
    fanOutInternalPageMessage: (_wc: unknown, _channel: unknown, result: { queued?: boolean; error?: string }) => results.push(result),
  })
  if (enableSnapshots) exports.markPageReady()
  const file = { id: 'movie', originalName: 'screen.mov', absolutePath: '/tmp/screen.mov', mimeType: 'video/quicktime' }
  const image = { id: 'image', originalName: 'screen.png', mimeType: 'image/png', dataUrl: 'data:image/png;base64,aW1hZ2U=' }
  const queued = exports.store.enqueue({
    scopeId: 'scope', sessionId: 'session', conversationId: 'chat', origin: 'page',
    text: 'Inspect the files', inputText: 'Inspect the files', html: '<p>Inspect the files</p>', quoteAttachments: [],
    prepared: { text: 'Inspect the files', displayText: 'Inspect the files', body: { attachments: [file, image] }, metadata: {} },
    chatContext: context,
  })
  return { ...exports, queued, file, requests, injected, results, snapshots,
    start: () => {
      turnSnapshot = { ...turnSnapshot, activeTurnId: 'turn', activeRequestId: 'request', isStreaming: true }
      for (const listener of turnListeners) listener()
    },
    stop: () => { streaming = false; for (const listener of sessionListeners) listener({ messages }) },
    listenerCount: () => turnListeners.size + sessionListeners.size,
    click: () => exports.steer({ type: 'queue-steer', chatId: 'chat', queuedMessageId: queued.id }),
    reply: (response: BrowserShellChatTurnSteerResponse) => reply(response),
  }
}

test('queued mixed files and images dispatch once across duplicate bridge events', async () => {
  const f = fixture()
  f.click(); f.click()
  await setImmediate()
  assert.equal(f.requests.length, 1)
  assert.equal(f.requests[0].attachments?.[0], f.file)
  assert.equal(f.requests[0].images?.[0].mimeType, 'image/png')
  assert.equal(f.store.getQueue('scope', 'chat').length, 0)
  assert.equal(f.injected.length, 0)
  f.reply({ ok: true })
  await setImmediate()
  assert.equal(f.injected.length, 1)
  assert.equal(f.store.beginSteerReservation('scope', 'chat'), true)
})

test('rejected file steering restores all queue metadata, reports the reason, and remains retryable', async () => {
  const f = fixture()
  f.click()
  await setImmediate()
  f.reply({ ok: false, error: 'Attachment is no longer readable: screen.mov' })
  await setImmediate()
  const restored = f.store.getQueue('scope', 'chat')[0]
  assert.equal(restored.prepared, f.queued.prepared)
  assert.equal(restored.html, f.queued.html)
  assert.equal(restored.quoteAttachments, f.queued.quoteAttachments)
  assert.equal(restored.steerError, 'Attachment is no longer readable: screen.mov')
  assert.equal(f.results[0].queued, true)
  assert.equal(f.injected.length, 0)
  f.click()
  await setImmediate()
  assert.equal(f.requests.length, 2)
  assert.equal(f.requests[1].clientMessageId, f.requests[0].clientMessageId)
  f.reply({ ok: true })
  await setImmediate()
  assert.equal(f.store.getQueue('scope', 'chat').length, 0)
  assert.equal(f.injected.length, 1)
})

for (const flushRemoval of [false, true]) {
  test(`failed steer reaches the chat page without a session update (${flushRemoval ? 'separate' : 'coalesced'} queue refreshes)`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const f = fixture(true)
    t.mock.timers.tick(1)
    const initial = f.snapshots.at(-1)!
    assert.equal(f.snapshots.length, 1)
    assert.equal(initial.composer?.queuedMessages?.[0].id, f.queued.id)
    assert.equal(initial.composer?.queuedMessages?.[0].steerError, undefined)

    f.click()
    await setImmediate()
    if (flushRemoval) {
      t.mock.timers.tick(1)
      assert.equal(f.snapshots.at(-1)?.composer?.queuedMessages?.length, 0)
    }
    f.reply({ ok: false, error: 'Attachment is no longer readable: screen.mov' })
    await setImmediate()
    // No provider, transcript, Git, runtime, or page-ready event is emitted.
    // Only the production queue subscription schedules the deferred refresh.
    t.mock.timers.tick(1)
    const restored = f.snapshots.at(-1)!
    assert.equal(f.snapshots.length, flushRemoval ? 3 : 2)
    assert.deepEqual(restored.session, initial.session)
    assert.equal(restored.composer?.queuedMessages?.[0].id, f.queued.id)
    assert.equal(restored.composer?.queuedMessages?.[0].steerError, 'Attachment is no longer readable: screen.mov')
    assert.equal(f.injected.length, 0)
  })
}

test('an immediate queued steer waits for the sent message to acquire turn IDs', async () => {
  const f = fixture(false, true)
  f.click(); f.click()
  await setImmediate()
  assert.equal(f.requests.length, 0)
  assert.equal(f.store.getQueue('scope', 'chat').length, 0)
  assert.equal(f.listenerCount(), 3)
  f.start()
  await setImmediate()
  assert.equal(f.requests.length, 1)
  assert.equal(f.requests[0].turnId, 'turn')
  assert.equal(f.requests[0].requestId, 'request')
  assert.equal(f.listenerCount(), 1)
  f.reply({ ok: true })
  await setImmediate()
  assert.equal(f.injected.length, 1)
})

test('failed startup restores an immediate queued steer and does not steer a later turn', async () => {
  const f = fixture(false, true)
  f.click()
  await setImmediate()
  f.stop()
  await setImmediate()
  assert.equal(f.listenerCount(), 0)
  assert.equal(f.store.getQueue('scope', 'chat')[0].prepared, f.queued.prepared)
  assert.equal(f.store.beginSteerReservation('scope', 'chat'), true)
  f.start()
  await setImmediate()
  assert.equal(f.requests.length, 0)
  assert.equal(f.injected.length, 0)
})


test('a queued steer stays visible across startup and acknowledgement with one stable identity', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture(true, true)
  t.mock.timers.tick(1)
  f.click()
  await setImmediate()
  t.mock.timers.tick(1)
  const pending = f.snapshots.at(-1)!.session!.messages.at(-1)!
  assert.equal(f.snapshots.at(-1)!.composer!.queuedMessages!.length, 0)
  assert.equal(pending.metadata?.delivery, 'steer')
  assert.equal(pending.metadata?.clientMessageId, `queue-steer-${f.queued.id}`)
  assert.equal(pending.metadata?.imageAttachments?.length, 2)
  assert.equal(f.requests.length, 0)
  assert.equal(f.injected.length, 0)
  f.start()
  await setImmediate()
  t.mock.timers.tick(1)
  assert.equal(f.snapshots.at(-1)!.session!.messages.length, 2)
  assert.equal(f.snapshots.at(-1)!.session!.messages.at(-1)!.metadata?.turnId, 'turn')
  assert.equal(f.injected.length, 0)
  f.reply({ ok: true })
  await setImmediate()
  t.mock.timers.tick(1)
  const confirmed = f.snapshots.at(-1)!.session!.messages
  assert.equal(confirmed.length, 2)
  assert.equal(confirmed.at(-1)!.metadata?.clientMessageId, pending.metadata?.clientMessageId)
  assert.equal(f.pending.getSnapshot('scope', 'session').length, 0)
  assert.equal(f.listenerCount(), 0)
})
