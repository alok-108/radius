import assert from 'node:assert/strict'
import type { Socket } from 'node:net'
import test from 'node:test'

import type { WebContents } from 'electron'

import {
  callOutsideBrowserTool,
  closeOutsideBrowserSession,
  openOutsideBrowserSession,
  type OutsideBrowserHost,
} from '../../src/main/features/automation/outside-browser-sessions.ts'
import { OUTSIDE_BROWSER_OPEN_TAB_TOOL } from '../../src/main/features/automation/outside-browser-tools.ts'

type LoadModules = NonNullable<NonNullable<Parameters<typeof openOutsideBrowserSession>[2]>['loadModules']>

function fakeSocket(destroyed = false): Socket {
  return { destroyed } as unknown as Socket
}

function fakeWebContents(destroyed = false): WebContents {
  return { isDestroyed: () => destroyed } as unknown as WebContents
}

function createFakeModules(options: { delayMs?: number } = {}) {
  const leaseEvents: string[] = []
  let leaseReleased = false

  const loadModules: LoadModules = (async () => {
    if (options.delayMs) {
      await new Promise((resolve) => setTimeout(resolve, options.delayMs))
    }
    return {
      service: {
        browserHarnessService: {
          handleRpc: async ({ method, params }: { method: string; params?: { input?: Record<string, unknown> } }) => ({
            claimed: method === 'tab.claim' ? params?.input?.tabId : undefined,
          }),
        },
      },
      redaction: {
        browserHarnessToolResult: (value: unknown) => ({
          content: [{ type: 'text', text: JSON.stringify(value) }],
        }),
      },
      factory: {
        createBrowserHarnessToolDefinitions: () => [
          {
            name: 'browser_claim_tab',
            description: 'claim',
            parameters: { type: 'object', properties: {} },
            prepareArguments: (args: Record<string, unknown>) => args,
            execute: async () => ({ content: [{ type: 'text', text: 'claimed' }] }),
          },
        ],
        createFigmaBrowserToolDefinitions: () => [],
      },
      lease: {
        createBrowserHarnessControlLease: ({ requestId }: { requestId: string }) => {
          leaseEvents.push(`create:${requestId}`)
          return { requestId, turnId: `turn-${requestId}`, token: 'token' }
        },
        refreshBrowserHarnessControlLease: () => true,
        assertBrowserHarnessControlLeaseActive: () => {
          if (leaseReleased) throw new Error('lease revoked')
        },
        releaseBrowserHarnessControlLease: () => {
          leaseReleased = true
          leaseEvents.push('release')
        },
      },
      cursor: {
        registerBrowserHarnessCursorTurn: () => {
          leaseEvents.push('cursor:register')
        },
        unregisterBrowserHarnessCursorTurn: () => {
          leaseEvents.push('cursor:unregister')
        },
      },
      browserSessions: {
        browserSessions: {
          disposeByConversation: async () => {},
        },
      },
      agentTabs: {
        agentTabsController: {
          releaseOwner: async () => [],
        },
      },
    } as unknown as Awaited<ReturnType<LoadModules>>
  })

  return { loadModules, leaseEvents }
}

test('aborts openOutsideBrowserSession without leaking leases when socket closes mid-load', async () => {
  const socket = fakeSocket(false)
  const { loadModules, leaseEvents } = createFakeModules({ delayMs: 15 })
  const host: OutsideBrowserHost = {
    hostWindow: () => ({ windowId: 'window_1', webContents: fakeWebContents(false) }),
    runCommand: async () => ({}),
  }

  const opening = openOutsideBrowserSession(socket, host, { loadModules })
  ;(socket as { destroyed: boolean }).destroyed = true

  await assert.rejects(opening, /Socket closed/)
  assert.deepEqual(leaseEvents, [])
})

test('serializes group creation across parallel browser_open_tab calls', async () => {
  const socket = fakeSocket(false)
  const { loadModules } = createFakeModules()
  const commands: Array<{ resource: string; verb: string; subject?: string; options?: Record<string, unknown> }> = []
  let tabCounter = 0
  let groupCounter = 0

  const host: OutsideBrowserHost = {
    hostWindow: () => ({ windowId: 'window_1', webContents: fakeWebContents(false) }),
    runCommand: async (command) => {
      commands.push(command)
      if (command.resource === 'tab' && command.verb === 'open') {
        await new Promise((resolve) => setTimeout(resolve, 10))
        tabCounter += 1
        return { id: `tab_${tabCounter}` }
      }
      if (command.resource === 'group' && command.verb === 'create') {
        await new Promise((resolve) => setTimeout(resolve, 10))
        groupCounter += 1
        return { id: `group_${groupCounter}` }
      }
      return {}
    },
  }

  const { sessionId } = await openOutsideBrowserSession(socket, host, { loadModules })
  try {
    await Promise.all([
      callOutsideBrowserTool(socket, host, {
        sessionId,
        name: OUTSIDE_BROWSER_OPEN_TAB_TOOL,
        arguments: { url: 'https://example.com/1' },
      }),
      callOutsideBrowserTool(socket, host, {
        sessionId,
        name: OUTSIDE_BROWSER_OPEN_TAB_TOOL,
        arguments: { url: 'https://example.com/2' },
      }),
    ])

    const creates = commands.filter((cmd) => cmd.resource === 'group' && cmd.verb === 'create')
    const opens = commands.filter((cmd) => cmd.resource === 'tab' && cmd.verb === 'open')
    assert.equal(creates.length, 1)
    assert.equal(opens.length, 2)
    assert.equal(opens[0].options?.groupId, undefined)
    assert.equal(opens[1].options?.groupId, 'group_1')
  } finally {
    await closeOutsideBrowserSession(sessionId)
  }
})

test('closeOutsideBrowserSession synchronously revokes lease and rejects subsequent calls', async () => {
  const socket = fakeSocket(false)
  const { loadModules, leaseEvents } = createFakeModules()
  const host: OutsideBrowserHost = {
    hostWindow: () => ({ windowId: 'window_1', webContents: fakeWebContents(false) }),
    runCommand: async () => ({ id: 'tab_1' }),
  }

  const { sessionId } = await openOutsideBrowserSession(socket, host, { loadModules })
  const closing = closeOutsideBrowserSession(sessionId)

  // Lease release happens before any async disposal resolves.
  assert.ok(leaseEvents.includes('release'))
  assert.ok(leaseEvents.includes('cursor:unregister'))

  await assert.rejects(
    callOutsideBrowserTool(socket, host, { sessionId, name: OUTSIDE_BROWSER_OPEN_TAB_TOOL, arguments: { url: 'https://example.com' } }),
    /Unknown browser session/,
  )
  await closing
})
