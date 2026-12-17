import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import type { Socket } from 'node:net'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'

import {
  RADIUS_AUTOMATION_RENDERER_EVENT_CHANNEL,
  RADIUS_AUTOMATION_RENDERER_RESPONSE_CHANNEL,
  type RadiusAutomationCommand,
} from '../../../packages/radius-cli/src/protocol'
import {
  callOutsideBrowserTool,
  closeAllOutsideBrowserSessions,
  closeOutsideBrowserSession,
  closeOutsideBrowserSessionsForSocket,
  openOutsideBrowserSession,
  setOutsideBrowserModulesLoaderForTests,
  type HarnessModules,
  type OutsideBrowserHost,
} from '../../src/main/features/automation/outside-browser-sessions.ts'

type FakeSocket = EventEmitter & Omit<Socket, 'destroyed' | 'writableEnded'> & {
  destroyed: boolean
  writableEnded: boolean
}

function makeFakeSocket(): FakeSocket {
  const sock = new EventEmitter() as unknown as FakeSocket
  sock.destroyed = false
  sock.writableEnded = false
  sock.destroy = (() => {
    sock.destroyed = true
    sock.emit('close')
    return sock
  }) as typeof sock.destroy
  sock.write = (() => true) as typeof sock.write
  return sock
}

function makeFakeModules(overrides: {
  onRegisterCursor?: () => void
  onUnregisterCursor?: () => void
  onReleaseLease?: () => void
  onDisposeConversation?: () => void
  onReleaseOwner?: () => void
  onClaimTab?: () => void
} = {}): HarnessModules {
  let active = true
  return {
    service: {
      browserHarnessService: {
        async handleRpc(req: { method: string }) {
          if (req.method === 'browser_claim_tab') overrides.onClaimTab?.()
          return { content: [{ type: 'text', text: 'ok' }], isError: false }
        },
      },
    },
    redaction: {
      browserHarnessToolResult: (res: unknown) => res,
    },
    factory: {
      createBrowserHarnessToolDefinitions: (execute: (method: string, params?: Record<string, unknown>) => Promise<unknown>) => [
        {
          name: 'browser_claim_tab',
          description: 'claim',
          parameters: {},
          prepareArguments: (args: Record<string, unknown>) => args,
          execute: (_id: string, args: Record<string, unknown>) => execute('browser_claim_tab', args),
        },
      ],
      createFigmaBrowserToolDefinitions: () => [],
    },
    lease: {
      createBrowserHarnessControlLease: () => ({ id: 'lease-1' }),
      refreshBrowserHarnessControlLease: () => {},
      releaseBrowserHarnessControlLease: () => {
        active = false
        overrides.onReleaseLease?.()
      },
      assertBrowserHarnessControlLeaseActive: () => {
        if (!active) throw new Error('Control lease ended')
      },
    },
    cursor: {
      registerBrowserHarnessCursorTurn: () => overrides.onRegisterCursor?.(),
      unregisterBrowserHarnessCursorTurn: () => overrides.onUnregisterCursor?.(),
    },
    browserSessions: {
      browserSessions: {
        async disposeByConversation() {
          overrides.onDisposeConversation?.()
        },
      },
    },
    agentTabs: {
      agentTabsController: {
        async releaseOwner() {
          overrides.onReleaseOwner?.()
        },
      },
    },
  } as unknown as HarnessModules
}

test('openOutsideBrowserSession aborts cleanly without leaking cursor turn or lease on disconnect, disable, or destroyed window', async (t) => {
  t.after(() => setOutsideBrowserModulesLoaderForTests(null))

  let registeredCursors = 0
  let releasedLeases = 0

  // 1. Socket closes while modules are loading.
  let resolveLoader1!: (m: HarnessModules) => void
  setOutsideBrowserModulesLoaderForTests(() => new Promise((resolve) => { resolveLoader1 = resolve }))
  const sock1 = makeFakeSocket()
  const host1: OutsideBrowserHost = {
    hostWindow: () => ({ windowId: 'window_1', webContents: { isDestroyed: () => false } as never }),
    runCommand: async () => ({}),
  }
  const open1 = openOutsideBrowserSession(sock1, host1)
  await closeOutsideBrowserSessionsForSocket(sock1)
  resolveLoader1(makeFakeModules({
    onRegisterCursor: () => { registeredCursors += 1 },
    onReleaseLease: () => { releasedLeases += 1 },
  }))
  await assert.rejects(() => open1, /connection closed/)
  assert.equal(registeredCursors, 0)
  assert.equal(releasedLeases, 0)

  // 2. closeAllOutsideBrowserSessions() (e.g., disable / stopServer) while modules load aborts open.
  let resolveLoader2!: (m: HarnessModules) => void
  setOutsideBrowserModulesLoaderForTests(() => new Promise((resolve) => { resolveLoader2 = resolve }))
  const sock2 = makeFakeSocket()
  const open2 = openOutsideBrowserSession(sock2, host1)
  await closeAllOutsideBrowserSessions()
  resolveLoader2(makeFakeModules({
    onRegisterCursor: () => { registeredCursors += 1 },
  }))
  await assert.rejects(() => open2, /connection closed/)
  assert.equal(registeredCursors, 0)

  // 3. Target webContents destroyed while modules load rejects with WINDOW_NOT_READY and leaks nothing.
  let webContentsDestroyed = false
  let resolveLoader3!: (m: HarnessModules) => void
  setOutsideBrowserModulesLoaderForTests(() => new Promise((resolve) => { resolveLoader3 = resolve }))
  const sock3 = makeFakeSocket()
  const open3 = openOutsideBrowserSession(sock3, {
    hostWindow: () => ({ windowId: 'window_3', webContents: { isDestroyed: () => webContentsDestroyed } as never }),
    runCommand: async () => ({}),
  })
  webContentsDestroyed = true
  resolveLoader3(makeFakeModules({
    onRegisterCursor: () => { registeredCursors += 1 },
  }))
  await assert.rejects(() => open3, { code: 'WINDOW_NOT_READY' })
  assert.equal(registeredCursors, 0)
})

test('outside browser_open_tab stops cleanly if session closes while tab.open is in flight', async (t) => {
  t.after(() => setOutsideBrowserModulesLoaderForTests(null))

  let claimedTabs = 0
  const commands: RadiusAutomationCommand[] = []
  setOutsideBrowserModulesLoaderForTests(async () => makeFakeModules({
    onClaimTab: () => { claimedTabs += 1 },
  }))

  let resolveTabOpen!: (val: unknown) => void
  const sock = makeFakeSocket()
  const host: OutsideBrowserHost = {
    hostWindow: () => ({ windowId: 'window_1', webContents: { isDestroyed: () => false } as never }),
    runCommand: (cmd) => {
      commands.push(cmd)
      if (cmd.resource === 'tab' && cmd.verb === 'open') {
        return new Promise((resolve) => { resolveTabOpen = resolve })
      }
      return Promise.resolve({ id: 'group_1' })
    },
  }

  const opened = await openOutsideBrowserSession(sock, host)
  const callPromise = callOutsideBrowserTool(sock, host, {
    sessionId: opened.sessionId,
    name: 'browser_open_tab',
    arguments: { url: 'https://example.com' },
  })
  await new Promise((r) => setTimeout(r, 10))
  await closeOutsideBrowserSession(opened.sessionId)
  resolveTabOpen({ id: 'tab_42' })

  const res = await callPromise
  assert.equal(res.isError, true)
  const firstContent = res.content[0]
  const text = firstContent && 'text' in firstContent ? firstContent.text : ''
  assert.match(text, /Browser session closed/)
  assert.equal(claimedTabs, 0)
  assert.equal(commands.some((c) => c.resource === 'group'), false)
})

test('automation-server cleans up pending renderer requests on window close/send error and detaches ipcMain listeners on stop', async () => {
  const source = readFileSync(new URL('../../src/main/features/automation/automation-server.ts', import.meta.url), 'utf8')
  const startFn = source.indexOf('function routeToRenderer(')
  const endFn = source.indexOf('function acceptConnection(', startFn)
  assert(startFn >= 0 && endFn > startFn)

  const ipcStart = source.indexOf('function handleRendererResponse(')
  const ipcEnd = source.indexOf('export function radiusAutomationEnvironment(', ipcStart)
  assert(ipcStart >= 0 && ipcEnd > ipcStart)

  const pendingRendererRequests = new Map<string, { reject: (err: Error) => void; resolve: (val: unknown) => void; windowId: number }>()
  const ipcMainEmitter = new EventEmitter()
  const activeSockets = new Set<Socket>()
  const destroyedSockets: Socket[] = []

  class FakeWindow extends EventEmitter {
    id = 7
    destroyed = false
    sendError: Error | null = null
    webContents = {
      id: 70,
      isDestroyed: () => this.destroyed,
      send: () => {
        if (this.sendError) throw this.sendError
      },
    }
    isDestroyed() { return this.destroyed }
  }

  const fakeWin = new FakeWindow()
  const fakeSock = makeFakeSocket()
  fakeSock.destroy = (() => {
    destroyedSockets.push(fakeSock)
    fakeSock.destroyed = true
    return fakeSock
  }) as typeof fakeSock.destroy
  activeSockets.add(fakeSock)

  const fakeServer = new EventEmitter() as EventEmitter & { listen: (ep: string, cb: () => void) => void; close: () => void }
  fakeServer.listen = (_ep, cb) => cb()
  fakeServer.close = () => {}

  const ipcMainMock = {
    on: (ch: string, fn: (...a: unknown[]) => void) => ipcMainEmitter.on(ch, fn),
    off: (ch: string, fn: (...a: unknown[]) => void) => ipcMainEmitter.off(ch, fn),
  }

  const context = vm.createContext({
    exports: {},
    JSON,
    join,
    Map,
    Set,
    Promise,
    Error,
    Object,
    Math,
    String,
    Number,
    console,
    setTimeout,
    clearTimeout,
    randomUUID: (() => { let n = 0; return () => `req-${++n}` })(),
    randomBytes: () => Buffer.alloc(16, 1),
    process: { platform: 'win32', pid: 100 },
    existsSync: () => false,
    rmSync: () => {},
    mkdirSync: () => {},
    writeFileSync: () => {},
    chmodSync: () => {},
    pendingRendererRequests,
    activeSockets,
    spaces: null,
    server: null,
    eventBroker: null,
    endpoint: '',
    token: '',
    agentToken: '',
    instanceId: '',
    registryFile: '',
    app: { getVersion: () => '1.0.0', isPackaged: false, getPath: () => '/tmp' },
    BrowserWindow: {
      fromId: (id: number) => (id === fakeWin.id ? fakeWin : null),
      fromWebContents: () => fakeWin,
      getAllWindows: () => [fakeWin],
    },
    isBrowserShellWindow: () => true,
    browserWindows: () => [fakeWin],
    ipcMain: ipcMainMock,
    AutomationSpaces: class {},
    RadiusAutomationEventBroker: class { clear() {} publish() { return null } publishRendererEvent() {} },
    acceptConnection: () => {},
    createServer: () => fakeServer,
    socketEndpoint: () => '\\\\.\\pipe\\test',
    registryDirectory: () => '/tmp/reg',
    appChannel: () => 'development',
    encodeWindowId: (id: number) => `window_${id}`,
    encodeTabId: (id: number) => `tab_${id}`,
    decodeWindowId: () => 7,
    validateMoveCommand: () => null,
    isMainChatCommand: () => false,
    executeChatCommand: async () => ({}),
    appMachines: async () => ([]),
    automationCapabilitiesForAccess: (c: unknown) => c,
    RADIUS_AUTOMATION_CAPABILITIES: {},
    RADIUS_AUTOMATION_PROTOCOL_MIN: 1,
    RADIUS_AUTOMATION_PROTOCOL_MAX: 1,
    RADIUS_AUTOMATION_RENDERER_REQUEST_CHANNEL: 'req',
    RADIUS_AUTOMATION_RENDERER_RESPONSE_CHANNEL: RADIUS_AUTOMATION_RENDERER_RESPONSE_CHANNEL,
    RADIUS_AUTOMATION_RENDERER_EVENT_CHANNEL: RADIUS_AUTOMATION_RENDERER_EVENT_CHANNEL,
    closeAllOutsideBrowserSessions: async () => {},
  })

  const snippet = [
    ts.transpileModule(source.slice(startFn, source.indexOf('async function executeCommand(', startFn)), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText,
    ts.transpileModule(source.slice(ipcStart, ipcEnd), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText,
  ].join('\n')
  vm.runInContext(snippet, context)

  const routeToRenderer = vm.runInContext('routeToRenderer', context) as (w: unknown, cmd: unknown, timeoutMs?: number) => Promise<unknown>
  const startServer = vm.runInContext('startRadiusAutomationServer', context) as (host: unknown) => Promise<unknown>
  const stopServer = vm.runInContext('stopRadiusAutomationServer', context) as () => void

  // 1. Window closed mid-request settles immediately instead of waiting 10s.
  const startedAt = Date.now()
  const pClose = routeToRenderer(fakeWin, { resource: 'tab', verb: 'list' }, 10_000)
  fakeWin.emit('closed')
  await assert.rejects(() => pClose, { code: 'WINDOW_NOT_READY' })
  assert.ok(Date.now() - startedAt < 500)
  assert.equal(pendingRendererRequests.size, 0)
  assert.equal(fakeWin.listenerCount('closed'), 0)

  // 2. Synchronous webContents.send error rejects immediately without leaking pending request.
  fakeWin.sendError = new Error('render frame disposed')
  await assert.rejects(() => routeToRenderer(fakeWin, { resource: 'tab', verb: 'list' }, 10_000), { code: 'WINDOW_NOT_READY' })
  assert.equal(pendingRendererRequests.size, 0)
  assert.equal(fakeWin.listenerCount('closed'), 0)
  fakeWin.sendError = null

  // 3. start/stop registers & detaches ipcMain listeners cleanly without leaks and destroys active sockets.
  await startServer({})
  assert.equal(ipcMainEmitter.listenerCount(RADIUS_AUTOMATION_RENDERER_RESPONSE_CHANNEL), 1)
  assert.equal(ipcMainEmitter.listenerCount(RADIUS_AUTOMATION_RENDERER_EVENT_CHANNEL), 1)

  const pendingOnStop = routeToRenderer(fakeWin, { resource: 'tab', verb: 'list' }, 10_000)
  stopServer()
  await assert.rejects(() => pendingOnStop, /automation server stopped/)
  assert.equal(ipcMainEmitter.listenerCount(RADIUS_AUTOMATION_RENDERER_RESPONSE_CHANNEL), 0)
  assert.equal(ipcMainEmitter.listenerCount(RADIUS_AUTOMATION_RENDERER_EVENT_CHANNEL), 0)
  assert.equal(destroyedSockets.includes(fakeSock), true)
  assert.equal(activeSockets.size, 0)
})
