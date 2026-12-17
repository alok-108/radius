import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import type { BrowserWindow, WebContents } from 'electron'
import '../helpers/electron.ts'
import type {
  RuntimeAgentTurnStartInput,
  RuntimeAgentTurnSteerInput,
  RuntimeManagedAgentExtension,
} from '../../src/main/lib/agent-runtime/extensions/types.ts'
import type { ChatTurnJournal } from '../../src/main/lib/chat/chat-turn-journal.ts'
import type { ChatTurnServiceDeps } from '../../src/main/lib/chat/chat-turn-service.ts'
import type { BrowserShellChatTurnStartRequest } from '../../src/shared/chat/contracts.ts'

// Loading the service builds its singleton, which opens the default chat
// journal under the Radius home. Point that at a throwaway directory first, so
// a test never opens the journal of the person running it.
const home = mkdtempSync(join(tmpdir(), 'radius-chat-turn-service-home-'))
process.env.RADIUS_HOME = home
process.on('exit', () => rmSync(home, { recursive: true, force: true }))

const { ChatTurnService } = await import('../../src/main/lib/chat/chat-turn-service.ts')
const { openChatTurnJournal } = await import('../../src/main/lib/chat/chat-turn-journal.ts')

type JournalCall = { method: string; args: unknown[]; result: unknown }

/** A harness extension the test drives: it records what the service asks of it. */
export function fakeHarness(provider: string) {
  const starts: RuntimeAgentTurnStartInput[] = []
  const steers: RuntimeAgentTurnSteerInput[] = []
  const aborts: string[] = []
  const awaitingStart: Array<(input: RuntimeAgentTurnStartInput) => void> = []
  const extension: RuntimeManagedAgentExtension = {
    id: provider,
    provider,
    rawAdapter: provider,
    turn: {
      async start(input) {
        starts.push(input)
        for (const resolve of awaitingStart.splice(0)) resolve(input)
      },
      steer(input) { steers.push(input) },
      abort({ requestId }) { aborts.push(requestId) },
    },
  }
  return {
    extension,
    starts,
    steers,
    aborts,
    /** Resolves with the next turn the service hands to this harness. */
    nextStart: () => new Promise<RuntimeAgentTurnStartInput>((resolve) => { awaitingStart.push(resolve) }),
  }
}

/** A page that keeps what the service sent it. */
export function fakeWebContents(id = 1) {
  const sent: Array<{ channel: string; payload: unknown }> = []
  const page = {
    id,
    isDestroyed: () => false,
    send: (channel: string, payload: unknown) => { sent.push({ channel, payload }) },
    on: () => page,
    once: () => page,
    removeListener: () => page,
  }
  return { webContents: page as unknown as WebContents, sent }
}

export function startRequest(input: {
  requestId: string
  conversationId?: string
  provider: string
  model: string
  cwd: string
  text?: string
  restartPolicy?: 'replace-active'
}): BrowserShellChatTurnStartRequest {
  const conversationId = input.conversationId ?? 'conversation-1'
  return {
    requestId: input.requestId,
    conversationId,
    sessionId: conversationId,
    context: {
      identity: {
        browserTabId: 1,
        conversationId,
        sessionId: conversationId,
        scopeId: 'scope-1',
        projectPath: input.cwd,
        persistenceRootPath: input.cwd,
      },
      runtime: {
        provider: input.provider,
        model: input.model,
        intelligenceLevel: 'medium',
        speed: 'standard',
        agentExecutionMode: 'project',
      },
      openBrowserTabs: [],
    },
    request: {
      model: input.model,
      messages: [{
        id: `user-${input.requestId}`,
        role: 'user',
        parts: [{ type: 'text', text: input.text ?? 'hello' }],
      }],
      ...(input.restartPolicy ? { restartPolicy: input.restartPolicy } : {}),
    },
  } as unknown as BrowserShellChatTurnStartRequest
}

/**
 * The real ChatTurnService over a real journal in a temporary directory. The
 * harness registry, runtime provisioning, the browser-harness RPC server, the
 * Pi runner and the window list are the test's.
 */
export function createChatTurnService(t: TestContext, harnesses: Array<ReturnType<typeof fakeHarness>> = []) {
  const cwd = mkdtempSync(join(tmpdir(), 'radius-chat-turn-service-'))
  const realJournal = openChatTurnJournal({ dbPath: join(cwd, 'journal', 'journal.sqlite') })
  const calls: JournalCall[] = []
  const watchers: Array<{ matches: (call: JournalCall) => boolean; resolve: (call: JournalCall) => void }> = []
  const journal = new Proxy(realJournal, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target)
      if (typeof value !== 'function') return value
      return (...args: unknown[]) => {
        const call = { method: String(key), args, result: value.apply(target, args) as unknown }
        calls.push(call)
        for (const watcher of watchers.filter(candidate => candidate.matches(call))) {
          watchers.splice(watchers.indexOf(watcher), 1)
          watcher.resolve(call)
        }
        return call.result
      }
    },
  }) as ChatTurnJournal

  const registered = new Map(harnesses.map(harness => [harness.extension.provider, harness.extension]))
  const piRuns: unknown[] = []
  const awaitingPiRun: Array<(input: unknown) => void> = []
  const windows: Array<{ isDestroyed(): boolean; webContents: WebContents }> = []
  const service = new ChatTurnService(journal, {
    BrowserWindow: { getAllWindows: () => windows, fromWebContents: () => null } as unknown as typeof BrowserWindow,
    getRuntimeManagedAgentExtensionForProvider: provider => registered.get(provider) ?? null,
    ensureAgentRuntimeReadyForProvider: async () => null,
    getRuntimeManagedAgentSecretValuesForTurn: async () => ({}),
    ensureBrowserHarnessRpcStarted: async () => ({ url: 'http://127.0.0.1:0', token: 'test-token' }),
    runPiChat: async (input) => {
      piRuns.push(input)
      for (const resolve of awaitingPiRun.splice(0)) resolve(input)
    },
  })
  t.after(() => { rmSync(cwd, { recursive: true, force: true }) })

  /** Resolves with the first journal call, past or future, that matches. */
  const journalCall = (method: keyof ChatTurnJournal, matches: (args: unknown[]) => boolean = () => true) => {
    const wanted = (call: JournalCall) => call.method === method && matches(call.args)
    const past = calls.find(wanted)
    if (past) return Promise.resolve(past)
    return new Promise<JournalCall>((resolve) => { watchers.push({ matches: wanted, resolve }) })
  }

  return {
    service,
    journal,
    /** Every call the service made on the journal, in order, with what it returned. */
    journalCalls: calls,
    journalCall,
    /** Resolves once the service has recorded the turn as finished. */
    turnCompleted: (turnId: string) => journalCall('completeTurn', args => args[0] === turnId),
    /** Harnesses the registry answers with; delete one to make it unavailable. */
    registered,
    piRuns,
    /** Resolves with the next turn the service hands to the Pi runner. */
    nextPiRun: () => new Promise<Parameters<ChatTurnServiceDeps['runPiChat']>[0]>((resolve) => {
      awaitingPiRun.push(resolve as (input: unknown) => void)
    }),
    windows,
    cwd,
  }
}
