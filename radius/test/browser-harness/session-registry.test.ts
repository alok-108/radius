import test from 'node:test'
import assert from 'node:assert/strict'
import type { WebContents } from 'electron'

import type { AgentBrowserSessionDeps } from '../../src/main/features/browser-harness/session/agent-browser-session.ts'
import { AgentPage } from '../../src/main/features/browser-harness/session/agent-page.ts'
import { AgentBrowserSessionRegistry } from '../../src/main/features/browser-harness/session/session-registry.ts'
import { FakeCdp, FakeWebContents, makeHarnessContext } from './helpers/session-fakes.ts'

function makeRegistry(options: { idleTtlMs?: number } = {}) {
  let nextId = 500
  const releases: Array<{ wcId: number; closeOwned: boolean }> = []
  const deps: AgentBrowserSessionDeps = {
    noteShell: () => undefined,
    createOwnedPage: async () => {
      const wc = new FakeWebContents(nextId++)
      const page = new AgentPage({
        wc: wc.asWebContents(),
        kind: 'owned',
        presentation: 'projected',
        cdp: new FakeCdp(),
        rendererManaged: true,
      })
      page.markReady()
      return page
    },
    wrapBorrowedPage: (wc: WebContents) => {
      const page = new AgentPage({ wc, kind: 'borrowed', presentation: 'projected', cdp: new FakeCdp() })
      page.markReady()
      return page
    },
    findWebContentsById: () => null,
    findWebContentsByBrowserTabId: () => null,
    releaseRendererPage: async (page, opts) => {
      releases.push({ wcId: page.wc.id, closeOwned: opts.closeOwned })
    },
  }
  return { registry: new AgentBrowserSessionRegistry(() => deps, options), releases }
}

test('registry keys sessions by scope + conversation', () => {
  const { registry } = makeRegistry()
  const a1 = registry.for(makeHarnessContext({ scopeId: 'scope-a', conversationId: 'conv-1' }))
  const a1Again = registry.for(makeHarnessContext({ scopeId: 'scope-a', conversationId: 'conv-1', turnId: 'turn-9' }))
  const a2 = registry.for(makeHarnessContext({ scopeId: 'scope-a', conversationId: 'conv-2' }))
  const b1 = registry.for(makeHarnessContext({ scopeId: 'scope-b', conversationId: 'conv-1' }))

  assert.equal(a1Again, a1)
  assert.notEqual(a2, a1)
  assert.notEqual(b1, a1)
  assert.equal(registry.sessionCount(), 3)
})

test('identity-less contexts never share one scope-wide session', () => {
  const { registry } = makeRegistry()
  const tabOnlyContext = (browserTabId: number) =>
    ({ identity: { browserTabId } }) as unknown as Parameters<typeof registry.for>[0]

  // No conversationId, sessionId, or lease: the hosting tab keys the session,
  // so two unrelated identity-less conversations cannot drive each other's
  // pages for the whole idle TTL.
  const tab7 = registry.for(tabOnlyContext(7))
  const tab8 = registry.for(tabOnlyContext(8))
  assert.equal(registry.for(tabOnlyContext(7)), tab7)
  assert.notEqual(tab8, tab7)
})

test('peek never creates a session', () => {
  const { registry } = makeRegistry()
  const context = makeHarnessContext({ conversationId: 'conv-peek' })
  assert.equal(registry.peek(context), null)
  const created = registry.for(context)
  assert.equal(registry.peek(context), created)
})

test('disposeByConversation disposes matching sessions and respects scope', async () => {
  const { registry } = makeRegistry()
  const target = registry.for(makeHarnessContext({ scopeId: 'scope-a', conversationId: 'conv-1' }))
  const otherScope = registry.for(makeHarnessContext({ scopeId: 'scope-b', conversationId: 'conv-1' }))

  await registry.disposeByConversation('scope-a', 'conv-1', 'conversation-deleted')
  assert.equal(target.isDisposed(), true)
  assert.equal(otherScope.isDisposed(), false)
  assert.equal(registry.sessionCount(), 1)

  // Without a scope, every session for the conversation goes.
  await registry.disposeByConversation(undefined, 'conv-1', 'conversation-closed')
  assert.equal(otherScope.isDisposed(), true)
  assert.equal(registry.sessionCount(), 0)
})

test('idle sweep disposes only sessions past the TTL', async () => {
  const { registry } = makeRegistry({ idleTtlMs: 1_000 })
  const stale = registry.for(makeHarnessContext({ conversationId: 'conv-stale' }))
  const fresh = registry.for(makeHarnessContext({ conversationId: 'conv-fresh' }))
  stale.lastUsedAt = Date.now() - 5_000

  const swept = await registry.sweepIdle()
  assert.equal(swept, 1)
  assert.equal(stale.isDisposed(), true)
  assert.equal(fresh.isDisposed(), false)
  assert.equal(registry.sessionCount(), 1)
})

test('for() touches an existing session, deferring the idle sweep', async () => {
  const { registry } = makeRegistry({ idleTtlMs: 1_000 })
  const context = makeHarnessContext({ conversationId: 'conv-touch' })
  const session = registry.for(context)
  session.lastUsedAt = Date.now() - 5_000
  registry.for(context)

  const swept = await registry.sweepIdle()
  assert.equal(swept, 0)
  assert.equal(session.isDisposed(), false)
})

test('disposeAll empties the registry', async () => {
  const { registry } = makeRegistry()
  const a = registry.for(makeHarnessContext({ conversationId: 'conv-a' }))
  const b = registry.for(makeHarnessContext({ conversationId: 'conv-b' }))
  await registry.disposeAll('quit')
  assert.equal(a.isDisposed(), true)
  assert.equal(b.isDisposed(), true)
  assert.equal(registry.sessionCount(), 0)
})

test('disposeByConversation stops the idle sweep timer once no sessions remain', async () => {
  const { registry } = makeRegistry()
  registry.for(makeHarnessContext({ scopeId: 's', conversationId: 'c1' }))
  assert.notEqual((registry as unknown as { sweepTimer: unknown }).sweepTimer, null)

  await registry.disposeByConversation('s', 'c1', 'conversation-closed')
  assert.equal(registry.sessionCount(), 0)
  assert.equal((registry as unknown as { sweepTimer: unknown }).sweepTimer, null)
})
