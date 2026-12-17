import test from 'node:test'
import assert from 'node:assert/strict'
import type { WebContents } from 'electron'
import '../helpers/electron.ts'
import { parseBrowserClaimTabInput } from '../../src/main/features/browser-harness/operations/browser-harness-inputs.ts'
import { prepareBrowserClaimTabArguments } from '../../src/main/lib/browser-use/prepare-arguments.ts'
import { AgentTabsOwnershipStore } from '../../src/shared/tabs/agent-tabs-ownership-store.ts'
import {
  AGENT_TABS_ERROR_UNAVAILABLE,
  agentTabOwnerId,
  type AgentTabsCommand,
  type AgentTabsResponse,
  type AgentTabSnapshot,
} from '../../src/shared/tabs/agent-tabs.ts'
import { makeHarnessContext } from './helpers/session-fakes.ts'

const { AgentTabsController, agentTabsController } = await import('../../src/main/features/browser-harness/agent-tabs/agent-tabs-controller.ts')
const { registerBrowserHarnessTurn, unregisterBrowserHarnessTurn } = await import('../../src/main/features/browser-harness/rpc/browser-harness-turn-registry.ts')
const { claimTab } = await import('../../src/main/features/browser-harness/operations/claim-tab.ts')
const { agentTabsUnavailable } = await import('../../src/main/features/browser-harness/operations/shared.ts')

const CHAT_PAGE_URL = 'radius://chat/?id=chat%3Aabc'

function tabSnapshot(url: string): AgentTabSnapshot {
  const identity = { tabId: '42', browserTabId: '42', browserWindowId: '1', targetId: null, targetWebContentsId: null }
  return { identity, ...identity, title: 'Target', url, active: false,
    ownership: null, groupId: null, control: { status: 'unresolved', reason: 'fixture' } }
}

/** A turn in a window whose native service answers each command kind with the given tab URL. */
function windowWithTurn(
  controller: InstanceType<typeof AgentTabsController>,
  turnId: string,
  urlFor: (kind: AgentTabsCommand['kind']) => string,
) {
  const context = makeHarnessContext({ turnId, browserUrl: CHAT_PAGE_URL })
  const lease = context.controlLease!
  const host = { id: 1, isDestroyed: () => false, send: () => assert.fail('No renderer commands') } as unknown as WebContents
  const commands: AgentTabsCommand[] = []
  registerBrowserHarnessTurn(lease, host)
  const unregisterWindow = controller.registerWindow(host, {
    ownership: new AgentTabsOwnershipStore(),
    ownsOwner: () => false,
    handleCommand: async (command: AgentTabsCommand): Promise<AgentTabsResponse> => {
      commands.push(command)
      return { ok: true, requestId: command.requestId, tab: tabSnapshot(urlFor(command.kind)) }
    },
  }, () => true)
  return { context, commands, ownerId: agentTabOwnerId(lease),
    cleanup: () => { unregisterWindow(); unregisterBrowserHarnessTurn(lease) } }
}

test('agent tabs unavailable detection prefers the typed error sentinel', async () => {
  assert.equal(agentTabsUnavailable({ ok: false, requestId: 'r', code: AGENT_TABS_ERROR_UNAVAILABLE, error: 'reworded' }), true)
  assert.equal(agentTabsUnavailable({ ok: false, requestId: 'r', error: 'Agent Tabs requires an active browser harness turn in a renderer window.' }), true)
  assert.equal(agentTabsUnavailable({ ok: false, requestId: 'r', error: 'No tab matched.' }), false)

  const withoutTurn = await new AgentTabsController().list(makeHarnessContext({ turnId: 'no-such-turn' }))
  assert.equal(withoutTurn.ok, false)
  assert.equal(!withoutTurn.ok && withoutTurn.code, AGENT_TABS_ERROR_UNAVAILABLE)
})

test('a claim that starts from a chat context resolves the tab natively, then commits it for the turn owner', async t => {
  const controller = new AgentTabsController()
  const window = windowWithTurn(controller, 'claim-turn', () => 'https://target.test/')
  t.after(window.cleanup)

  const response = await controller.claim(window.context, { browserTabId: '42' })

  assert.equal(response.ok, true)
  assert.deepEqual(window.commands.map(command => command.kind), ['resolve', 'commitClaim'])
  const commit = window.commands[1]
  assert.equal(commit.ownerId, window.ownerId)
  assert.deepEqual(commit.controlLease, window.context.controlLease)
  assert.equal(commit.kind === 'commitClaim' && commit.tabId, '42')
})

test('claimed tab indicator ids include all agent-controlled tabs', () => {
  const store = new AgentTabsOwnershipStore()

  store.set(10, { ownership: 'owned' })
  store.set(20, { ownership: 'borrowed' })

  assert.deepEqual([...store.ownedTabIds()], [10])
  assert.deepEqual([...store.claimedTabIds()], [10, 20])
})

test('workspace closure prunes native-absent agent claims in one publication', () => {
  const store = new AgentTabsOwnershipStore()
  store.set(10, { ownership: 'owned' })
  store.set(20, { ownership: 'borrowed' })
  store.set(30, { ownership: 'owned' })
  let publications = 0
  const unsubscribe = store.subscribe(() => { publications += 1 })
  store.prune(new Set([30]))
  assert.deepEqual([...store.claimedTabIds()], [30])
  assert.equal(publications, 1)
  store.prune(new Set([30]))
  assert.equal(publications, 1)
  unsubscribe()
})

test('owner-scoped stale state cannot clear another active agent owner', () => {
  const store = new AgentTabsOwnershipStore()

  store.set(10, { ownership: 'owned' }, 'owner-a')
  store.set(10, { ownership: 'borrowed' }, 'owner-b')
  store.setOwnerControlState('owner-a', 'stale')

  assert.deepEqual([...store.claimedTabIds()], [10])
  assert.deepEqual([...store.ownedTabIds()], [10])
  assert.equal(store.get(10, 'owner-a')?.controlState, 'stale')
  assert.equal(store.get(10, 'owner-b')?.controlState, 'active')

  store.setOwnerControlState('owner-b', 'stale')
  assert.deepEqual([...store.claimedTabIds()], [])
  assert.deepEqual([...store.ownedTabIds()], [10])
})

test('owner release and popup inheritance preserve unrelated ownership records', () => {
  const store = new AgentTabsOwnershipStore()

  store.set(10, { ownership: 'owned' }, 'owner-a')
  store.set(10, { ownership: 'borrowed' }, 'owner-b')
  store.copyOwners(10, 20)
  store.deleteOwner('owner-a')

  assert.equal(store.get(10, 'owner-a'), undefined)
  assert.equal(store.get(20, 'owner-a'), undefined)
  assert.equal(store.get(10, 'owner-b')?.ownership, 'borrowed')
  assert.equal(store.get(20, 'owner-b')?.ownership, 'borrowed')
  assert.deepEqual([...store.claimedTabIds()], [10, 20])
})

test('browser_claim_tab accepts browserTabId and numeric tab ids from tools', () => {
  assert.deepEqual(parseBrowserClaimTabInput({ tabId: 3 }), {
    tabId: '3',
    browserTabId: undefined,
    targetId: undefined,
    url: undefined,
  })
  assert.deepEqual(parseBrowserClaimTabInput({ browserTabId: 5 }), {
    tabId: undefined,
    browserTabId: '5',
    targetId: undefined,
    url: undefined,
  })
  assert.deepEqual(prepareBrowserClaimTabArguments({ browserTabId: 6, tabId: 3 }), {
    tabId: '3',
    browserTabId: '6',
  })
})

test('a chat page is refused before any ownership is committed', async t => {
  const controller = new AgentTabsController()
  const window = windowWithTurn(controller, 'chat-target-turn', () => CHAT_PAGE_URL)
  t.after(window.cleanup)

  const response = await controller.claim(window.context, { tabId: '42' })

  assert.equal(response.ok, false)
  assert.match(!response.ok ? response.error : '', /cannot claim the chat page target/)
  assert.deepEqual(window.commands.map(command => command.kind), ['resolve'])
})

test('browser_claim_tab releases and refuses a chat page that the window committed', async t => {
  const window = windowWithTurn(agentTabsController, 'committed-chat-turn',
    kind => kind === 'resolve' ? 'https://target.test/' : CHAT_PAGE_URL)
  t.after(window.cleanup)

  await assert.rejects(claimTab(window.context, { tabId: '42' }), /cannot claim the chat page target/)
  assert.deepEqual(window.commands.map(command => command.kind), ['resolve', 'commitClaim', 'release'])
})

test('without a turn, browser_claim_tab refuses a chat page from the context tab list', async () => {
  const context = makeHarnessContext({
    turnId: 'no-such-turn',
    currentBrowserTab: { tabId: '9', title: 'Chat', url: CHAT_PAGE_URL },
  })
  await assert.rejects(claimTab(context, { tabId: '9' }), /cannot claim the chat page target/)
  await assert.rejects(claimTab(context, { tabId: '10' }), /could not find a matching tab/)
})
