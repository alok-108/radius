import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import * as channels from '../../src/shared/tabs/group-metadata-contracts'
import { invokeFrom, resetElectron, sendFrom } from '../helpers/electron.ts'
import type { TabGroupMetadataDeps } from '../../src/main/lib/tabs/tab-group-metadata.ts'

// A development build trusts the host document served from this URL.
const HOST_DOCUMENT_URL = 'http://localhost:5180/index.html'
process.env.ELECTRON_RENDERER_URL = HOST_DOCUMENT_URL

// Runs the real tab-group metadata handlers against the Electron stand-in,
// with the profile, auth, network and clock they reach for passed in.
const { generateNativeTabGroupMetadata, inputTitle, registerTabGroupMetadataHandlers, safeBackendUrl } =
  await import('../../src/main/lib/tabs/tab-group-metadata.ts')

const empty = { title: null, emoji: null }
const request = { requestId: 'request-1', tabIds: [1, 2], nativeGroupId: 9 }
const flush = async () => { for (let i = 0; i < 32; i++) await Promise.resolve() }
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function harness(options: { token?: () => Promise<string | null>; fetch?: (url: string, init: RequestInit) => Promise<unknown> } = {}) {
  const profileSession = {}
  const frame = { url: HOST_DOCUMENT_URL }
  const sender = Object.assign(new EventEmitter(), { id: 40, mainFrame: frame, isDestroyed: () => false })
  const event = { sender, senderFrame: frame }
  const profile = { id: 'normal', partition: 'persist:normal', offTheRecord: false }
  const group = { id: 9, windowId: 700, tabIds: [1, 2] }
  const tabs = new Map([1, 2].map(id => [id, {
    id, groupId: 9, windowId: 700, loading: false, discarded: false, crashed: false,
    webContents: {
      session: profileSession, isDestroyed: () => false, isLoadingMainFrame: (): boolean => false,
      getURL: () => `https://username:password@site${id}.com/private-path?secret=yes#private`,
      getTitle: () => `Title ${id}`,
    },
  }]))
  const owner = Object.assign(new EventEmitter(), { id: 70, webContents: sender, isDestroyed: () => false,
    getBrowserTabGroups: () => [group], getBrowserTab: (id: number) => tabs.get(id) })
  const state = { privateWindow: false, privateProfile: false, missingProfile: false, authCalls: 0, allowed: true }
  const calls: Array<{ url: string; init: RequestInit }> = []
  const timers = new Map<number, () => void>()
  let nextTimer = 0
  const deps = {
    BrowserWindow: { fromWebContents: (value: unknown) => value === sender ? owner : null },
    backendBaseUrl: () => 'https://backend.example.com/configured-prefix',
    clearTimeout: (id: number) => { timers.delete(id) },
    getPrivateBrowsingProfileForWindow: () => state.privateWindow ? {} : null,
    getProfileRegistry: () => ({ getProfile: () => profile }),
    getProfileWindowManager: () => ({ getWindowProfileId: () => state.missingProfile ? null : profile.id }),
    getWorkOSAuthAccessToken: () => { state.authCalls++; return options.token?.() ?? Promise.resolve('workos-access-token') },
    isPrivateBrowsingProfileId: () => state.privateProfile,
    net: { fetch: async (url: string, init: RequestInit) => {
      calls.push({ url, init })
      const response = options.fetch ? await options.fetch(url, init)
        : { ok: true, json: async () => url.endsWith('-title') ? { title: 'Research' } : { emoji: '🔎' } }
      if (response instanceof Response) return response
      const fake = response as { ok: boolean; json: () => Promise<unknown> }
      return new Response(JSON.stringify(await fake.json()), { status: fake.ok ? 200 : 500 })
    } },
    session: { fromPartition: () => profileSession },
    setTimeout: (callback: () => void, ms: number) => {
      assert.equal(ms, 8_000)
      timers.set(++nextTimer, callback)
      return nextTimer
    },
  } as unknown as TabGroupMetadataDeps
  resetElectron()
  const dispose = registerTabGroupMetadataHandlers(deps)
  return { sender, event, owner, profile, group, tabs, state, calls, timers, dispose,
    invoke: (value: unknown = request, source: unknown = event) =>
      invokeFrom(source as typeof event, channels.TAB_GROUP_METADATA_GENERATE_CHANNEL, value) as Promise<channels.GenerateTabGroupMetadataResponse>,
    invokeNative: (value: unknown = request, signal = new AbortController().signal) => generateNativeTabGroupMetadata(
      owner as unknown as Parameters<typeof generateNativeTabGroupMetadata>[0],
      value as channels.GenerateTabGroupMetadataRequest, signal, () => state.allowed, deps),
    cancel: (id = request.requestId, source: unknown = event) =>
      sendFrom(source as typeof event, channels.TAB_GROUP_METADATA_CANCEL_CHANNEL, id),
    expire: () => { for (const expire of [...timers.values()]) expire() },
  }
}

test('two distinct parallel authenticated POSTs use only canonical titles and hostnames', async () => {
  const title = deferred<unknown>()
  const emoji = deferred<unknown>()
  const h = harness({ fetch: url => url.endsWith('-title') ? title.promise : emoji.promise })
  h.tabs.get(1)!.webContents.getTitle = () => 'See https://user:pass@site1.com/secret?token=x#y'
  const pending = h.invoke({ ...request, tabs: [{ title: 'ATTACK', hostname: 'localhost' }], url: 'https://attacker.com' })
  await flush()
  assert.equal(h.calls.length, 2, 'both requests start before either response')
  assert.deepEqual(h.calls.map(call => call.url), ['https://backend.example.com/api/tab-group-title', 'https://backend.example.com/api/tab-group-emoji'])
  for (const { init } of h.calls) {
    assert.equal(init.method, 'POST')
    assert.equal(init.redirect, 'error')
    assert.equal(init.credentials, 'omit')
    assert.equal((init.headers as Record<string, string>).Authorization, 'Bearer workos-access-token')
    assert.deepEqual(JSON.parse(init.body as string), { tabs: [{ title: 'See site1.com', hostname: 'site1.com' }, { title: 'Title 2', hostname: 'site2.com' }] })
    assert.doesNotMatch(init.body as string, /secret|private|password|username|ATTACK|token/)
  }
  title.resolve({ ok: true, json: async () => ({ title: 'Research' }) })
  emoji.resolve({ ok: true, json: async () => ({ emoji: '👩🏽‍💻' }) })
  assert.deepEqual(await pending, { title: 'Research', emoji: '👩🏽‍💻' })
  assert.equal(h.timers.size, 0)
  assert.equal(h.sender.listenerCount('destroyed'), 0)
  h.dispose()
})

test('window-session inference needs no host document and uses canonical native metadata', async () => {
  const h = harness()
  h.sender.mainFrame.url = ''
  try {
    assert.deepEqual(await h.invokeNative(), { title: 'Research', emoji: '🔎' })
    assert.equal(h.calls.length, 2)
    assert.deepEqual(JSON.parse(h.calls[0].init.body as string), {
      tabs: [{ title: 'Title 1', hostname: 'site1.com' }, { title: 'Title 2', hostname: 'site2.com' }],
    })
    assert.equal(h.owner.listenerCount('closed'), 0)
    assert.equal(h.timers.size, 0)
  } finally { h.dispose() }
})

for (const reason of ['auth', 'private', 'membership', 'abort', 'closed'] as const) {
  test(`window-session inference revalidates after auth and cancels on ${reason}`, async () => {
    const token = deferred<string>(), h = harness({ token: () => token.promise }), controller = new AbortController()
    try {
      const pending = h.invokeNative(request, controller.signal)
      if (reason === 'auth') h.state.allowed = false
      if (reason === 'private') h.state.privateWindow = true
      if (reason === 'membership') h.group.tabIds = [1]
      if (reason === 'abort') controller.abort()
      if (reason === 'closed') h.owner.emit('closed')
      token.resolve('late')
      assert.deepEqual(await pending, empty)
      assert.equal(h.calls.length, 0)
      assert.equal(h.timers.size, 0)
      assert.equal(h.owner.listenerCount('closed'), 0)
    } finally { h.dispose() }
  })
}

test('missing or rejected auth sends no requests', async () => {
  for (const token of [async () => null, async () => { throw new Error('auth unavailable') }]) {
    const h = harness({ token })
    assert.deepEqual(await h.invoke(), empty)
    assert.equal(h.calls.length, 0)
    h.dispose()
  }
})

for (const failed of ['title', 'emoji']) test(`${failed} failure does not discard the other response`, async () => {
  const h = harness({ fetch: async url => {
    if (url.endsWith(`-${failed}`)) throw new Error('offline')
    return { ok: true, json: async () => ({ title: 'Research', emoji: '🔎' }) }
  } })
  assert.deepEqual(await h.invoke(), { title: failed === 'title' ? null : 'Research', emoji: failed === 'emoji' ? null : '🔎' })
  h.dispose()
})

test('deadline bounds stalled auth and prevents late network calls', async () => {
  const auth = deferred<string>()
  const h = harness({ token: () => auth.promise })
  const pending = h.invoke()
  h.expire()
  assert.deepEqual(await pending, empty)
  auth.resolve('late-token')
  await flush()
  assert.equal(h.calls.length, 0)
  assert.equal(h.timers.size, 0)
  h.dispose()
})

test('deadline preserves a successful field when its peer never settles', async () => {
  const h = harness({ fetch: async url => url.endsWith('-title')
    ? { ok: true, json: async () => ({ title: 'Research' }) } : new Promise(() => {}) })
  const pending = h.invoke()
  await flush()
  h.expire()
  assert.deepEqual(await pending, { title: 'Research', emoji: null })
  assert.ok(h.calls.every(call => call.init.signal?.aborted))
  h.dispose()
})

for (const reason of ['cancel', 'destroyed', 'render-process-gone', 'dispose']) test(`${reason} aborts both calls and cleans up`, async () => {
  const h = harness({ fetch: () => new Promise(() => {}) })
  const pending = h.invoke()
  await flush()
  if (reason === 'cancel') h.cancel()
  else if (reason === 'dispose') h.dispose()
  else h.sender.emit(reason)
  assert.deepEqual(await pending, empty)
  assert.equal(h.calls.length, 2)
  assert.ok(h.calls.every(call => call.init.signal?.aborted))
  assert.equal(h.timers.size, 0)
  assert.equal(h.sender.listenerCount('destroyed'), 0)
  assert.equal(h.sender.listenerCount('render-process-gone'), 0)
  h.dispose()
})

test('cancellation is sender and main-frame bound, and admission is capped per renderer', async () => {
  const auth = deferred<string>()
  const h = harness({ token: () => auth.promise })
  const first = h.invoke()
  h.cancel(request.requestId, { ...h.event, sender: { ...h.sender, isDestroyed: () => false } })
  h.cancel(request.requestId, { ...h.event, senderFrame: { url: h.event.senderFrame.url } })
  const second = h.invoke({ ...request, requestId: 'second' })
  assert.deepEqual(await h.invoke({ ...request, requestId: 'third' }), empty)
  assert.deepEqual(await h.invoke(), empty, 'duplicate IDs cannot replace live work')
  assert.equal(h.state.authCalls, 2)
  assert.equal(h.timers.size, 2, 'foreign cancellations did not affect the owner')
  h.cancel()
  h.cancel('second')
  assert.deepEqual(await first, empty)
  assert.deepEqual(await second, empty)
  auth.resolve('late')
  await flush()
  assert.equal(h.calls.length, 0)
  h.dispose()
})

test('private, unknown-profile, non-host, navigated, and subframe senders fail before auth', async () => {
  const mutations: Array<(h: ReturnType<typeof harness>) => void> = [
    h => { h.state.privateWindow = true }, h => { h.state.privateProfile = true },
    h => { h.profile.offTheRecord = true }, h => { h.profile.partition = 'private-profile-a' },
    h => { h.state.missingProfile = true }, h => { h.owner.webContents = {} as typeof h.sender },
    h => { h.event.senderFrame.url = 'https://attacker.com/' },
    h => { h.event.senderFrame = { url: HOST_DOCUMENT_URL } },
  ]
  for (const mutate of mutations) {
    const h = harness(); mutate(h)
    assert.deepEqual(await h.invoke(), empty)
    assert.equal(h.state.authCalls, 0)
    assert.equal(h.calls.length, 0)
    h.dispose()
  }
})

test('all native members must be public, loaded, same profile and actual group members', async () => {
  const mutations: Array<(h: ReturnType<typeof harness>) => void> = [
    ...['radius://chat/a', 'file:///secret', 'http://localhost/a', 'http://x.local/a', 'http://intranet/a',
      'http://127.0.0.1/a', 'http://10.0.0.1/a', 'http://172.16.0.1/a', 'http://192.168.1.1/a',
      'http://169.254.169.254/a', 'http://[::1]/a', 'http://[fd00::1]/a', 'http://0x7f000001/a']
      .map(url => (h: ReturnType<typeof harness>) => { h.tabs.get(2)!.webContents.getURL = () => url }),
    h => { h.tabs.get(2)!.loading = true }, h => { h.tabs.get(2)!.discarded = true },
    h => { h.tabs.get(2)!.webContents.isLoadingMainFrame = () => true },
    h => { h.tabs.get(2)!.webContents.session = {} }, h => { h.tabs.get(2)!.groupId = 10 },
    h => { h.tabs.get(2)!.windowId = 999 }, h => { h.tabs.delete(2) },
  ]
  for (const mutate of mutations) {
    const h = harness(); mutate(h)
    assert.deepEqual(await h.invoke({ ...request, tabIds: [1] }), empty, 'unsampled member must still be validated')
    assert.equal(h.state.authCalls, 0)
    h.dispose()
  }
})

test('auth wait cannot retain stale membership, privacy or metadata', async () => {
  for (const change of ['membership', 'private', 'title']) {
    const auth = deferred<string>()
    const h = harness({ token: () => auth.promise })
    const pending = h.invoke()
    if (change === 'membership') h.group.tabIds = [1]
    if (change === 'private') h.profile.offTheRecord = true
    if (change === 'title') h.tabs.get(1)!.webContents.getTitle = () => 'Current title'
    auth.resolve('token')
    await pending
    if (change === 'title') assert.match(h.calls[0].init.body as string, /Current title/)
    else assert.equal(h.calls.length, 0)
    h.dispose()
  }
})

test('malformed requests and selections larger than eight never reach auth', async () => {
  const h = harness()
  for (const value of [null, {}, { ...request, nativeGroupId: 0 }, { ...request, tabIds: [1, 1] },
    { ...request, tabIds: [] }, { ...request, tabIds: [99] }, { ...request, tabIds: ['1'] },
    { ...request, tabIds: Array.from({ length: 9 }, (_, i) => i + 1) }, { ...request, requestId: 'a'.repeat(129) }]) {
    assert.deepEqual(await h.invoke(value), empty)
  }
  assert.equal(h.state.authCalls, 0)
  h.dispose()
})

test('input titles obey UTF-16 bounds without breaking graphemes and drop Unicode controls', () => {
  assert.equal(inputTitle('👩🏽‍💻'.repeat(30)), '👩🏽‍💻'.repeat(17))
  assert.ok(inputTitle('👩🏽‍💻'.repeat(30)).length <= 120)
  assert.equal(inputTitle('a'.repeat(119) + 'e\u0301'), 'a'.repeat(119))
  assert.equal(inputTitle('\u0085a\u009fb\ud800 c'), 'a b c')
})

test('backend token transport requires HTTPS except loopback development', () => {
  for (const url of ['http://example.com', 'http://192.168.1.1', 'ftp://example.com',
    'https://user:pass@example.com', 'not-a-url']) assert.equal(safeBackendUrl(url, false), null)
  assert.equal(safeBackendUrl('https://backend.example.com', true), 'https://backend.example.com/')
  for (const url of ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://[::1]:3000']) {
    assert.ok(safeBackendUrl(url, false))
    assert.equal(safeBackendUrl(url, true), null)
  }
})

test('oversized, invalid JSON, non-object and HTTP-error responses preserve the other result', async () => {
  for (const response of [
    new Response(JSON.stringify({ title: 'x'.repeat(8_192) })),
    new Response('{}', { headers: { 'content-length': '8193' } }),
    new Response('invalid json'), new Response('null'), new Response('{}', { status: 503 }),
  ]) {
    const h = harness({ fetch: async url => url.endsWith('-title') ? response : new Response('{"emoji":"🔎"}') })
    assert.deepEqual(await h.invoke(), { title: null, emoji: '🔎' })
    h.dispose()
  }
})

test('body-stream reads are aborted at the overall deadline', async () => {
  let bodyCancelled = false
  const body = new ReadableStream<Uint8Array>({ cancel: () => { bodyCancelled = true } })
  const h = harness({ fetch: async url => url.endsWith('-title') ? new Response(body) : new Response('{"emoji":"🔎"}') })
  const pending = h.invoke()
  await flush()
  h.expire()
  assert.deepEqual(await pending, { title: null, emoji: '🔎' })
  assert.equal(bodyCancelled, true)
  h.dispose()
})

test('a private ninth member cannot be hidden by selecting eight public members or claiming another profile', async () => {
  const h = harness()
  const template = h.tabs.get(1)!
  for (let id = 3; id <= 9; id++) h.tabs.set(id, { ...template, id, webContents: { ...template.webContents } })
  h.group.tabIds = Array.from({ length: 9 }, (_, i) => i + 1)
  h.tabs.get(9)!.webContents.session = {}
  assert.deepEqual(await h.invoke({ ...request, tabIds: h.group.tabIds.slice(0, 8), windowId: 700, profileId: 'normal' }), empty)
  assert.equal(h.state.authCalls, 0)
  h.dispose()
})
