import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import * as seeds from '../../src/shared/chat/chat-creation-seed'
import '../helpers/electron.ts'
import type { ChatCreationPresentationDeps } from '../../src/main/features/native-shell/chat-creation-presentation.ts'
import type { ChatCreationMonitoringDeps } from '../../src/renderer/internal-pages/chat/creation-monitoring.ts'

const { prepareChatCreationDocument } = await import('../../src/main/features/native-shell/chat-creation-presentation.ts')
const { recordChatCreationSeedCheck } = await import('../../src/renderer/internal-pages/chat/creation-monitoring.ts')

const seed: seeds.ChatCreationSeed = { version: 1, generation: 'birth-1', project: null, branch: null, defaultBrowserPrompt: 'dismissed' }
function setup() {
  const timers = new Set<() => void>(), warnings: unknown[] = [], metrics: unknown[] = []
  let finish!: (value: boolean) => void
  let destroyed = false
  let calls = 0
  const contents = Object.assign(new EventEmitter(), {
    id: 7, isDestroyed: () => destroyed,
    executeJavaScript: (code: string) => { calls++; assert.ok(code.includes('birth-1')); return new Promise<boolean>(resolve => { finish = resolve }) },
  })
  const deps = {
    setTimeout: (callback: () => void) => { timers.add(callback); return callback },
    clearTimeout: (callback: () => void) => timers.delete(callback),
    withSentryMain: (callback: (sentry: unknown) => void) => callback({
      captureMessage: (...args: unknown[]) => warnings.push(args), metrics: { distribution: (...args: unknown[]) => metrics.push(args) },
    }),
  } as unknown as ChatCreationPresentationDeps
  return { warnings, metrics, timers, contents, calls: () => calls,
    ready: () => finish(true), destroy: () => { destroyed = true; contents.emit('destroyed') },
    prepare: (birth: seeds.ChatCreationSeed | null = seed) => prepareChatCreationDocument(contents as unknown as Electron.WebContents, birth, deps) }
}

test('deduplicates birth preparation and keeps waiting after boot strips its URL', async () => {
  const h = setup(), promise = h.prepare()
  assert.equal(h.prepare(null), promise); assert.equal(h.prepare(), promise); assert.equal(h.calls(), 1)
  h.ready(); await promise
  assert.equal(h.prepare(null), null); assert.equal(h.prepare(), null)
  assert.equal(h.timers.size, 0); assert.equal(h.warnings.length, 0)
  assert.equal(h.contents.listenerCount('did-start-navigation'), 0)
})

test('timeout releases once, reports bounded monitoring, and ignores late ready', async () => {
  const h = setup(), promise = h.prepare()
  for (const timer of h.timers) timer()
  await promise; h.ready(); await Promise.resolve()
  assert.equal(h.warnings.length, 1); assert.equal(h.metrics.length, 1); assert.equal(h.prepare(), null)
  assert.ok(!JSON.stringify(h.warnings).includes(seed.generation))
})

test('closure and replacement navigation cancel without failure alerts', async () => {
  for (const action of ['close', 'navigate']) {
    const h = setup(), promise = h.prepare()
    if (action === 'close') h.destroy()
    else h.contents.emit('did-start-navigation', {}, 'https://example.test/', false, true)
    await promise
    assert.equal(h.timers.size, 0); assert.equal(h.warnings.length, 0)
  }
})

test('same-document seed stripping does not cancel the birth hold', async () => {
  const h = setup(), promise = h.prepare()
  h.contents.emit('did-start-navigation', {}, 'radius://chat/', true, true)
  assert.equal(h.prepare(null), promise); assert.equal(h.metrics.length, 0)
  h.ready(); await promise
})

test('a seed check reports each birth field once, and warns only when the runtime changed', () => {
  const cases = [
    { field: 'runtime', first: false, result: 'changed' },
    { field: 'scope', first: true, result: 'matched' },
    { field: 'branch', first: false, result: 'changed' },
    { field: 'default-browser', first: null, result: 'unseeded' },
  ] as const
  for (const { field, first, result } of cases) {
    const warnings: unknown[] = [], metrics: unknown[] = []
    const deps = { withSentryRenderer: (callback: (sentry: unknown) => void) => callback({
      captureMessage: (...args: unknown[]) => warnings.push(args),
      metrics: { count: (...args: unknown[]) => metrics.push(args) },
    }) } as unknown as ChatCreationMonitoringDeps
    recordChatCreationSeedCheck(field, first, deps)
    recordChatCreationSeedCheck(field, false, deps)
    recordChatCreationSeedCheck(field, true, deps)
    assert.deepEqual(metrics, [['chat.creation.seed_check', 1, { attributes: { field, result } }]])
    assert.deepEqual(warnings, field === 'runtime' ? [[
      'Chat creation runtime differs from its birth seed', {
        level: 'warning', tags: { component: 'chat-creation', field: 'runtime' },
        fingerprint: ['chat-creation', 'runtime-seed-mismatch'],
      },
    ]] : [], 'telemetry carries no model, effort, speed, workspace, or conversation values')
  }
})
