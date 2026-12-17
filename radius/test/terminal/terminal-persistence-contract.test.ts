import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import {
  evictTerminalDockState,
  getTerminalDockUi,
  resetTerminalDockTabs,
  updateTerminalDockTabs,
  updateTerminalDockUi,
  type TerminalDockTabsEntry,
} from '../../src/renderer/features/terminal/terminal-dock-store'
import {
  killTerminalSession,
  registerTerminalSessionOwner,
  setTerminalSessionTerminalId,
} from '../../src/renderer/features/terminal/terminal-session-lifecycle'
import { buildTerminalDockTabsKey, buildTerminalDockUiKey } from '../../src/renderer/features/terminal/terminal-session-keys'

function installTerminalHost(t: TestContext) {
  const destroyedListeners = new Map<number, Set<() => void>>()
  const stops: unknown[] = []
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      webContents: {
        fromId(tabId: number) {
          const listeners = destroyedListeners.get(tabId) ?? new Set<() => void>()
          destroyedListeners.set(tabId, listeners)
          return {
            isDestroyed: false,
            addEventListener: (_type: string, listener: () => void) => { listeners.add(listener) },
            removeEventListener: (_type: string, listener: () => void) => { listeners.delete(listener) },
          }
        },
      },
      browserShell: {
        terminal: {
          stop: async (request: unknown) => { stops.push({ stop: request }) },
          stopSession: async (request: unknown) => { stops.push({ stopSession: request }) },
        },
      },
    },
  })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'window', original)
    else Reflect.deleteProperty(globalThis, 'window')
  })
  return {
    stops,
    destroyTab(tabId: number) {
      for (const listener of [...(destroyedListeners.get(tabId) ?? [])]) listener()
    },
  }
}

function sessionRequest(ownerId: string) {
  return { scopeId: 'scope', conversationId: 'conversation', projectPath: '/repo', terminalInstanceId: 'term', ownerId }
}

function readDockTabs(tabsKey: string): TerminalDockTabsEntry {
  let current: TerminalDockTabsEntry | null = null
  updateTerminalDockTabs(tabsKey, (entry) => {
    current = entry
    return entry
  })
  assert.ok(current)
  return current
}

test('a terminal view shown in two browser tabs releases its lease only when the last tab is destroyed', (t) => {
  const host = installTerminalHost(t)
  const request = sessionRequest('owner-shared')
  registerTerminalSessionOwner('session-shared', 11, request, 'retain-shared')
  registerTerminalSessionOwner('session-shared', 12, request, 'retain-shared')
  assert.equal(setTerminalSessionTerminalId('session-shared', 'pty-1', 'owner-shared'), true)

  host.destroyTab(11)
  assert.deepEqual(host.stops, [], 'the other tab still shows the terminal')

  host.destroyTab(12)
  assert.deepEqual(host.stops, [{ stop: { terminalId: 'pty-1', ownerId: 'owner-shared' } }])

  host.destroyTab(12)
  killTerminalSession('session-shared', 'owner-shared')
  assert.equal(host.stops.length, 1, 'a released lease is released once')
})

test('a view released before its PTY started stops the session by key and refuses the late terminal id', (t) => {
  const host = installTerminalHost(t)
  const request = sessionRequest('owner-early')
  registerTerminalSessionOwner('session-early', 21, request, 'retain-early')

  host.destroyTab(21)

  assert.deepEqual(host.stops, [{ stopSession: request }])
  assert.equal(setTerminalSessionTerminalId('session-early', 'pty-late', 'owner-early'), false,
    'the caller must stop a PTY that started after its view was released')
})

test('releasing a view requires the session key it was registered for', (t) => {
  const host = installTerminalHost(t)
  registerTerminalSessionOwner('session-current', 31, sessionRequest('owner-keyed'), 'retain-keyed')

  killTerminalSession('session-stale', 'owner-keyed')
  assert.equal(setTerminalSessionTerminalId('session-stale', 'pty-2', 'owner-keyed'), false)
  assert.deepEqual(host.stops, [])

  killTerminalSession('session-current', 'owner-keyed')
  assert.equal(host.stops.length, 1)
  host.destroyTab(31)
  assert.equal(host.stops.length, 1, 'the destroyed-tab hook is removed with the lease')
})

test('dock open state, height and tabs outlive the dock and are evicted with their conversation', () => {
  const conversation = { scopeId: 'scope', conversationId: 'persisted' }
  const uiKey = buildTerminalDockUiKey(conversation)
  const tabsKey = buildTerminalDockTabsKey({ ...conversation, projectPath: '/repo' })
  const neighbourUiKey = buildTerminalDockUiKey({ scopeId: 'scope', conversationId: 'persisted-neighbour' })
  const neighbourTabsKey = buildTerminalDockTabsKey({ scopeId: 'scope', conversationId: 'persisted-neighbour', projectPath: '/repo' })

  assert.deepEqual(getTerminalDockUi(uiKey, 240), { isOpen: false, heightPx: 240 })
  updateTerminalDockUi(uiKey, (entry) => ({ ...entry, isOpen: true, heightPx: 410 }), 240)
  updateTerminalDockUi(neighbourUiKey, (entry) => ({ ...entry, isOpen: true }), 240)
  resetTerminalDockTabs(tabsKey, 'kept')
  resetTerminalDockTabs(neighbourTabsKey, 'neighbour')
  assert.deepEqual(getTerminalDockUi(uiKey, 240), { isOpen: true, heightPx: 410 })
  assert.equal(readDockTabs(tabsKey).activeInstanceId, 'kept')

  evictTerminalDockState(uiKey)

  assert.deepEqual(getTerminalDockUi(uiKey, 240), { isOpen: false, heightPx: 240 })
  assert.notEqual(readDockTabs(tabsKey).activeInstanceId, 'kept')
  assert.equal(getTerminalDockUi(neighbourUiKey, 240).isOpen, true)
  assert.equal(readDockTabs(neighbourTabsKey).activeInstanceId, 'neighbour')
})
