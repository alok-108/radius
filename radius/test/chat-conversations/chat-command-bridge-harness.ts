// Runs the real chat command bridge the way a chat-hosting tab does: a fake
// page transport on one side, the preload API (`window.browserShell`) on the
// other, and the host dependencies the React hook would pass in. Everything
// between those three boundaries is product code.

import type { ChatPageSnapshot } from '../../src/shared/internal-pages/contracts/chat.ts'
import type { ChatMessage } from '@inspector/contracts'
import type {
  BrowserShellChatTurnStartRequest, BrowserShellChatTurnSteerRequest, BrowserShellChatTurnSteerResponse,
} from '../../src/shared/chat/contracts.ts'
import type { BrowserShellChatConversationIndexEntry } from '../../src/shared/chat/history-contracts.ts'
import type { ProjectGitStatusResponse } from '../../src/shared/project-git/contracts.ts'
import type { BrowserTab } from '../../src/renderer/features/tabs/runtime/browser-tab-model.ts'
import type {
  ChatBridgeWebContents,
  ChatCommandBridgeDeps,
  ChatCommandBridgeSurfaceBinding,
} from '../../src/renderer/features/tabs/hooks/chat-command-bridge.ts'

type TurnEnd = { ok: boolean; reason?: string; message?: string }
type SteerRequest = BrowserShellChatTurnSteerRequest
type SteerResponse = BrowserShellChatTurnSteerResponse

const storage = new Map<string, string>()
const liveConversationIds = new Set<string>()
const heldTurnStarts = new Map<string, Array<(accept: boolean) => void>>()
const endListenersByTurnId = new Map<string, (end: TurnEnd) => void>()
const turnIdsByConversationId = new Map<string, string[]>()
let nextTurn = 0
/** Every turn the bridge asked main to start, in order. */
export const turnStarts: BrowserShellChatTurnStartRequest[] = []
/** Every steer the bridge asked main to deliver, each with the reply main has yet to give. */
export const steers: Array<{ request: SteerRequest; reply: (response: SteerResponse) => void }> = []
/** Every durable-index lookup the bridge asked main for; held ones wait for `resolve` or `reject`. */
export const conversationLookups: Array<{
  conversationId: string
  resolve: (entry: BrowserShellChatConversationIndexEntry | null) => void
  reject: (error: Error) => void
}> = []
/** Every saved transcript the bridge asked main to read; held ones wait for `resolve`. */
export const historyLoads: Array<{ sessionId: string; resolve: (messages: ChatMessage[]) => void }> = []
const heldReads = { conversationLookups: false, historyLoads: false }
/** From now on main leaves durable lookups and transcript reads unanswered until the test answers them. */
export function holdMainReads(reads: Partial<typeof heldReads>): void {
  Object.assign(heldReads, reads)
}
/** What main answers when asked for a project's git status. */
export const gitStatusByProjectPath = new Map<string, ProjectGitStatusResponse>()

/** From now on main starts the turns of this conversation instead of refusing them. */
export function acceptTurnsFor(conversationId: string): void {
  liveConversationIds.add(conversationId)
}

/** From now on main leaves this conversation's turn starts unanswered until `answerTurnStart`. */
export function holdTurnStartsFor(conversationId: string): void {
  heldTurnStarts.set(conversationId, [])
}

/** Main answers the oldest held turn start: it starts the turn, or refuses it. */
export function answerTurnStart(conversationId: string, accept: boolean): void {
  const answer = heldTurnStarts.get(conversationId)?.shift()
  if (!answer) throw new Error(`No held turn start for ${conversationId}`)
  answer(accept)
}

/** Main reports that a running turn ended. */
export function endTurn(turnId: string, end: TurnEnd = { ok: true }): void {
  const listener = endListenersByTurnId.get(turnId)
  if (!listener) throw new Error(`No running turn ${turnId}`)
  listener(end)
}

// The preload API, answering as the main process would.
const browserShell = {
  loadChatHistory: (request: { sessionId: string }) => new Promise<{ messages: ChatMessage[] }>((resolve) => {
    historyLoads.push({ sessionId: request.sessionId, resolve: messages => resolve({ messages }) })
    if (!heldReads.historyLoads) resolve({ messages: [] })
  }),
  saveChatHistory: async () => {},
  lookupChatConversation: (request: { conversationId: string }) =>
    new Promise<BrowserShellChatConversationIndexEntry | null>((resolve, reject) => {
      conversationLookups.push({ conversationId: request.conversationId, resolve, reject })
      if (!heldReads.conversationLookups) resolve(null)
    }),
  // Unless a test accepts the conversation, main refuses the turn, so a send
  // settles without a live stream to tear down.
  chatTurnStart: async (request: BrowserShellChatTurnStartRequest) => {
    turnStarts.push(structuredClone(request))
    const started = () => {
      const turnId = `turn-${nextTurn += 1}`
      turnIdsByConversationId.set(request.conversationId, [...(turnIdsByConversationId.get(request.conversationId) ?? []), turnId])
      return { ok: true, turnId, requestId: request.requestId, events: [] }
    }
    const refused = { ok: false, error: 'The test host starts no turns.' }
    const held = heldTurnStarts.get(request.conversationId)
    if (held) {
      return new Promise<typeof refused | ReturnType<typeof started>>((resolve) => {
        held.push(accept => resolve(accept ? started() : refused))
      })
    }
    return liveConversationIds.has(request.conversationId) ? started() : refused
  },
  chatTurnContinue: async () => ({ ok: true }),
  chatTurnResume: async () => ({ ok: true, events: [] }),
  chatTurnSubscribe: async () => ({ ok: true, active: false }),
  chatTurnUnsubscribe: () => {},
  onChatTurnEvents: () => () => {},
  onChatTurnEnd: (turnId: string, listener: (end: TurnEnd) => void) => {
    endListenersByTurnId.set(turnId, listener)
    return () => { endListenersByTurnId.delete(turnId) }
  },
  chatTurnSteer: (request: SteerRequest) => new Promise<SteerResponse>((resolve) => {
    steers.push({ request: structuredClone(request), reply: resolve })
  }),
  chatTurnCancel: () => {},
  chatConversationCancel: () => {},
  projectGit: {
    status: async ({ projectPath }: { projectPath: string }) => gitStatusByProjectPath.get(projectPath)
      ?? { success: false, projectPath, error: 'No git status for this project.' },
    watchChanges: async () => ({ success: false }),
    unwatchChanges: () => {},
    onChanged: () => () => {},
  },
}

const hostWindow = Object.assign(new EventTarget(), {
  browserShell,
  localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value) },
    removeItem: (key: string) => { storage.delete(key) },
  },
  setTimeout: (callback: () => void, delayMs?: number) => setTimeout(callback, delayMs),
  clearTimeout: (timer: ReturnType<typeof setTimeout>) => clearTimeout(timer),
})
Reflect.set(globalThis, 'window', hostWindow)

// Dynamic, so the host window is in place before the bridge's services load.
const { installChatCommandBridge } = await import('../../src/renderer/features/tabs/hooks/chat-command-bridge.ts')
const { browserShellTabExtrasStore } = await import('../../src/renderer/features/tabs/state/tab-extras-store.ts')
const { BrowserShellStreamingSessionService } = await import('../../src/renderer/features/chat/host/browser-shell-streaming-session.ts')
const { rendererChatRuntimeService } = await import('../../src/renderer/features/chat/host/renderer-chat-runtime-service.ts')
const { browserShellRadiusTurnStore } = await import('../../src/renderer/features/chat/host/browser-shell-radius-turn-store.ts')
const { browserShellQueuedMessagesStore } = await import('../../src/renderer/features/chat/host/browser-shell-queued-messages-store.ts')
const { browserShellPendingSteersStore } = await import('../../src/renderer/features/chat/host/browser-shell-pending-steers-store.ts')
const { getBrowserShellChatContext } = await import('../../src/renderer/features/chat/host/browser-shell-chat-context-registry.ts')
const { rendererChatConversationService } = await import('../../src/renderer/features/chat/host/renderer-chat-conversation-service.ts')
const { capabilitiesForRuntimeProvider } = await import('../../src/renderer/features/chat/runtime/browser-shell-runtime-provider-data.ts')

export {
  browserShellPendingSteersStore, browserShellQueuedMessagesStore, browserShellRadiusTurnStore, browserShellTabExtrasStore,
  BrowserShellStreamingSessionService, getBrowserShellChatContext, hostWindow,
}

type Conversation = { id: string; label: string; projectPath?: string }
type Posted = { transport: 'sendToInternalPage' | 'postMessage' | 'send'; channel: string; payload: unknown }

let nextId = 100

/** Lets promise chains started by the bridge run to completion. */
export async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve()
}

export function installBridge(options: {
  url?: string
  conversations?: Conversation[]
  surfaceBinding?: Partial<ChatCommandBridgeSurfaceBinding>
  transports?: Array<Posted['transport']>
  /** Whether focusing a tab's page succeeds; it fails unless a test says otherwise. */
  focusGuest?: (browserTabId: number) => boolean
} = {}) {
  const tabId = nextId += 1
  const scopeId = `scope-${tabId}`
  let tab: BrowserTab | null = { tabId, url: options.url ?? 'radius://chat/', title: 'New Chat' } as BrowserTab
  const posted: Posted[] = []
  const calls: Array<{ name: string; args: unknown[] }> = []
  const selections: string[] = []
  const conversations = new Map((options.conversations ?? []).map(conversation => [conversation.id, conversation]))
  const transports = options.transports ?? ['postMessage']
  const post = (transport: Posted['transport']) => (channel: string, payload?: unknown) => {
    posted.push({ transport, channel, payload: structuredClone(payload) })
  }
  let onCommand: ((payload: unknown) => void) | null = null
  const documentEvents = new EventTarget()
  let onNativeState: ((state: { ready: boolean; url?: string }) => void) | null = null
  const wc = {
    id: tabId,
    observeState: (listener: (state: { ready: boolean; url?: string }) => void) => {
      onNativeState = listener
      return () => { onNativeState = null }
    },
    addEventListener: documentEvents.addEventListener.bind(documentEvents),
    removeEventListener: documentEvents.removeEventListener.bind(documentEvents),
    ...(transports.includes('sendToInternalPage') ? { sendToInternalPage: post('sendToInternalPage') } : {}),
    internalPages: {
      onMessage: (channel: string, handler: (payload: unknown) => void) => {
        if (channel === 'chat:command') onCommand = handler
        return () => { onCommand = null }
      },
      ...(transports.includes('postMessage') ? { postMessage: post('postMessage') } : {}),
      ...(transports.includes('send') ? { send: post('send') } : {}),
    },
  } as unknown as ChatBridgeWebContents

  const record = (name: string) => (...args: unknown[]) => { calls.push({ name, args }) }
  const createDeps = (): ChatCommandBridgeDeps => ({
    openChatInCurrentTab: async (...args) => { record('openChatInCurrentTab')(...args); return null },
    openChatSplit: async (...args) => { record('openChatSplit')(...args); return null },
    activeBrowserViewContext: null,
    openChatLink: async (...args) => { record('openChatLink')(...args); return null },
    getWebContentsById: () => null,
    focusContentViewGuestForTab: (browserTabId) => {
      record('focusContentViewGuestForTab')(browserTabId)
      return options.focusGuest?.(browserTabId) ?? false
    },
    selectConversationForTab: (request) => {
      const conversationId = request.conversationId ?? ''
      selections.push(conversationId)
      const conversation = conversations.get(conversationId)
      // A conversation the test did not declare is known only once the host recovered it from main's index.
      if (!conversation) return rendererChatConversationService.selectConversationForTab({ ...request, conversationId })
      return {
        browserTabId: tabId, scopeId,
        conversation: { id: conversation.id, label: conversation.label, createdAt: 1, lastUsedAt: 1 },
      }
    },
    resolveChatContext: (selected) => {
      if (!selected) return null
      const conversation = conversations.get(selected.conversation.id)
      const runtime = rendererChatRuntimeService.getRuntimeSelection(selected.conversation.id)
      return {
        identity: {
          browserTabId: tabId, scopeId: selected.scopeId, sessionId: selected.conversation.id, conversationId: selected.conversation.id,
          persistenceRootPath: '/saved-chats',
          ...(conversation?.projectPath ? { projectPath: conversation.projectPath, cwdPath: conversation.projectPath } : {}),
        },
        runtime,
        openBrowserTabs: [],
        capabilities: capabilitiesForRuntimeProvider(runtime.provider),
      }
    },
    getBrowserTabExtras: (browserTabId) => browserShellTabExtrasStore.getExtras(browserTabId),
    setRuntimeSelection: record('setRuntimeSelection'),
    beginConversationTurn: record('beginConversationTurn'),
    setConversationFaviconStatus: record('setConversationFaviconStatus'),
    setConversationHoverPreviewText: record('setConversationHoverPreviewText'),
    markConversationMessageActivity: record('markConversationMessageActivity'),
    updateConversationLabel: record('updateConversationLabel'),
    updateConversationInputState: record('updateConversationInputState'),
    setPopoverPreviewTabId: record('setPopoverPreviewTabId'),
    setDefaultChatEffort: async () => {},
    setDefaultChatPermissions: async () => {},
    clearPendingSeedForBrowserTab: record('clearPendingSeedForBrowserTab'),
    pendingSeedByBrowserTabId: {},
    pendingSeedHtmlContentByBrowserTabId: {},
    pendingSeedImageAttachmentsByBrowserTabId: {},
    pendingSeedMentionContextsByBrowserTabId: {},
    conversationFaviconStatusById: {},
    appearanceSnapshot: {} as ChatCommandBridgeDeps['appearanceSnapshot'],
    profilePayload: {} as ChatCommandBridgeDeps['profilePayload'],
    currentProfileId: 'profile',
    browserTabs: [],
  })
  let deps = createDeps()
  const surfaceBinding = options.surfaceBinding
    ? { surfaceId: 'surface', surfaceKind: 'chat-page' as const, conversationId: null, browserTabId: tabId, ...options.surfaceBinding }
    : null
  const dispose = installChatCommandBridge(wc, () => tab, () => deps, { getSurfaceBinding: () => surfaceBinding })

  return {
    tabId, scopeId, posted, calls, selections,
    /** Stops main from starting turns for this bridge, ends the one still running, then removes the bridge. */
    dispose(): void {
      for (const start of turnStarts) {
        if (start.context.identity.scopeId !== scopeId) continue
        liveConversationIds.delete(start.conversationId)
        for (const answer of heldTurnStarts.get(start.conversationId)?.splice(0) ?? []) answer(false)
        heldTurnStarts.delete(start.conversationId)
        for (const turnId of turnIdsByConversationId.get(start.conversationId) ?? []) {
          if (endListenersByTurnId.has(turnId)) endTurn(turnId, { ok: false, reason: 'aborted' })
        }
      }
      dispose()
    },
    /** The turn main is running for a conversation of this bridge. */
    activeTurn: (conversationId: string) => browserShellRadiusTurnStore.getSnapshot(scopeId, conversationId),
    /** Delivers a page command over the internal-page bridge, as the chat document does. */
    command(payload: Record<string, unknown>): void {
      if (!onCommand) throw new Error('The bridge is not listening for chat:command')
      onCommand(payload)
    },
    snapshots: () => posted.filter(entry => entry.channel === 'chat:snapshot').map(entry => entry.payload as ChatPageSnapshot),
    callsTo: (name: string) => calls.filter(call => call.name === name).map(call => call.args),
    /** The page's document was replaced (a reload or a navigation commit). */
    documentChanged(): void {
      documentEvents.dispatchEvent(new Event('internal-page-document-changed'))
    },
    /** The native side reports the page's document ready. */
    documentReady(): void {
      documentEvents.dispatchEvent(new Event('internal-page-ready'))
    },
    /** The native page handle reports whether its page is ready. */
    nativeReady(ready: boolean): void {
      onNativeState?.({ ready, url: tab?.url })
    },
    setTab(next: { url: string } | null): void {
      tab = next ? { tabId, title: 'New Chat', ...next } as BrowserTab : null
    },
    /** Replaces the dependency object, as a host re-render does through its latest-ref. */
    replaceDeps(patch: Partial<ChatCommandBridgeDeps>): void {
      deps = { ...createDeps(), ...patch }
    },
  }
}
