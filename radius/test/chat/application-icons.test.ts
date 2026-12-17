import assert from 'node:assert/strict'
import test from 'node:test'

import type { ChatApplicationIconRequest } from '../../src/shared/chat/application-icons'
import { CHAT_RESOLVE_APPLICATION_ICON_CHANNEL } from '../../src/shared/chat/application-icons'
import * as applicationIconCache from '../../src/shared/chat/application-icon-cache'
import { invoke, resetElectron } from '../helpers/electron.ts'
import type { ChatApplicationIconDeps } from '../../src/main/lib/chat/application-icons.ts'

const { registerChatApplicationIconHandlers } = await import('../../src/main/lib/chat/application-icons.ts')

// Exercise the actual IPC handler while substituting OS/Electron dependencies.
// Native artwork is tested separately against real application bundles.
function harness(options: {
  platform?: string
  native?: ((path: string) => Promise<Buffer | null>) | null
  exists?: boolean | ((path: string) => boolean)
  spotlight?: () => Promise<{ stdout: string; stderr: string }>
} = {}) {
  let fileIconCalls = 0
  let nativeLoads = 0
  const paths: string[] = []
  const native = options.native === undefined ? async () => Buffer.from('app-png') : options.native
  const deps = {
    platform: options.platform ?? 'darwin',
    existsSync: (path: string) => typeof options.exists === 'function'
      ? options.exists(path)
      : options.exists !== false && path === '/Applications/Slashy.app',
    execFileAsync: async (file: string, args: string[]) => {
      assert.equal(file, '/usr/bin/mdfind')
      if (options.spotlight) return options.spotlight()
      assert.match(args[0], /com\.slashy\.email|Slashy/)
      return { stdout: '/Applications/Slashy.app\n', stderr: '' }
    },
    loadNativeModule: (dir: string, file: string) => {
      nativeLoads += 1
      assert.equal(dir, 'macos-application-icon')
      assert.equal(file, 'application_icon_bridge.node')
      return native ? { getApplicationIcon: async (path: string) => {
        paths.push(path)
        return native(path)
      } } : null
    },
    getFileIcon: async () => {
      fileIconCalls += 1
      return { isEmpty: () => false, toDataURL: () => 'other-platform-icon' }
    },
    iconCache: new applicationIconCache.ApplicationIconCache(),
  }
  resetElectron()
  registerChatApplicationIconHandlers(deps as unknown as ChatApplicationIconDeps)
  return {
    resolve: (request: ChatApplicationIconRequest) =>
      invoke(CHAT_RESOLVE_APPLICATION_ICON_CHANNEL, request) as Promise<string | null>,
    paths,
    fileIconCalls: () => fileIconCalls,
    nativeLoads: () => nativeLoads,
  }
}

test('macOS app names use per-bundle PNGs, never Electron content-type icons', async () => {
  const h = harness()
  assert.equal(await h.resolve({ applicationName: 'Slashy' }), `data:image/png;base64,${Buffer.from('app-png').toString('base64')}`)
  assert.deepEqual(h.paths, ['/Applications/Slashy.app'])
  assert.equal(h.fileIconCalls(), 0)
})

test('completed computer-use events resolve their bundle ID to the same application', async () => {
  const h = harness()
  assert.equal(await h.resolve({ applicationId: 'com.slashy.email' }), await h.resolve({ applicationName: 'Slashy' }))
  assert.deepEqual(h.paths, ['/Applications/Slashy.app', '/Applications/Slashy.app'])
  assert.equal(h.fileIconCalls(), 0)
})

test('concurrent and repeated requests share the in-flight icon lookup', async () => {
  const h = harness()
  const request = { applicationName: ' Slashy ' }
  const [first, second] = await Promise.all([h.resolve(request), h.resolve(request)])
  assert.equal(second, first)
  assert.equal(await h.resolve({ applicationName: 'Slashy' }), first)
  assert.equal(h.paths.length, 1)
})

test('missing native helper, empty artwork, and native errors preserve the null fallback', async () => {
  for (const native of [null, async () => null, async () => Buffer.alloc(0), async () => { throw new Error('unavailable') }]) {
    const h = harness({ native })
    assert.equal(await h.resolve({ applicationName: 'Slashy' }), null)
    assert.equal(h.fileIconCalls(), 0, 'must not disguise failure with the generic app icon')
  }
})

test('missing bundles and empty identity do not invoke native icon lookup', async () => {
  const h = harness({ exists: false })
  assert.equal(await h.resolve({ applicationName: 'Slashy' }), null)
  assert.equal(await h.resolve({}), null)
  assert.equal(await h.resolve({ applicationName: '  ' }), null)
  assert.equal(h.nativeLoads(), 0)
})

test('non-macOS keeps the existing Electron icon lookup', async () => {
  const h = harness({ platform: 'linux' })
  assert.equal(await h.resolve({ applicationName: 'Slashy' }), 'other-platform-icon')
  assert.equal(h.fileIconCalls(), 1)
  assert.equal(h.nativeLoads(), 0)
})

test('128 uncached IPC identities do not launch 128 concurrent Spotlight processes', async () => {
  let finish!: () => void
  const gate = new Promise<void>((resolve) => { finish = resolve })
  let started = 0
  let active = 0
  let peak = 0
  const h = harness({ exists: false, spotlight: async () => {
    started += 1
    peak = Math.max(peak, ++active)
    await gate
    active -= 1
    return { stdout: '', stderr: '' }
  } })
  const pending = Array.from({ length: 128 }, (_, i) => h.resolve({ applicationName: `Generated-${i}` }))
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(started, applicationIconCache.APPLICATION_ICON_CONCURRENCY)
  finish()
  assert.equal((await Promise.all(pending)).every((value) => value === null), true)
  assert.equal(started, 128)
  assert.equal(peak, applicationIconCache.APPLICATION_ICON_CONCURRENCY)
})

test('the IPC concurrency limit covers native artwork work too', async () => {
  let finish!: (value: Buffer) => void
  const gate = new Promise<Buffer>((resolve) => { finish = resolve })
  const h = harness({ exists: () => true, native: () => gate })
  const pending = Array.from({ length: 12 }, (_, i) => h.resolve({ applicationName: `Native-${i}` }))
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(h.nativeLoads(), applicationIconCache.APPLICATION_ICON_CONCURRENCY)
  finish(Buffer.from('icon'))
  await Promise.all(pending)
  assert.equal(h.nativeLoads(), 12)
})

test('IPC retries a previously missing bundle after negative-cache expiry', async (t) => {
  let now = 1_000
  let installed = false
  t.mock.method(Date, 'now', () => now)
  const h = harness({ exists: () => installed })
  const request = { applicationName: 'Slashy' }
  assert.equal(await h.resolve(request), null)
  installed = true
  assert.equal(await h.resolve(request), null)
  now += applicationIconCache.APPLICATION_ICON_FAILURE_TTL_MS
  assert.match((await h.resolve(request))!, /^data:image\/png;base64,/)
  assert.equal(h.nativeLoads(), 1)
})

test('IPC evicts old artwork while keeping recently requested identities cached', async () => {
  const h = harness({ exists: () => true })
  for (let i = 0; i < applicationIconCache.APPLICATION_ICON_CACHE_LIMIT; i++) {
    await h.resolve({ applicationName: `App-${i}` })
  }
  await h.resolve({ applicationName: 'App-0' })
  await h.resolve({ applicationName: 'Overflow' })
  const before = h.nativeLoads()
  await h.resolve({ applicationName: 'App-0' })
  assert.equal(h.nativeLoads(), before)
  await h.resolve({ applicationName: 'App-1' })
  assert.equal(h.nativeLoads(), before + 1)
})
