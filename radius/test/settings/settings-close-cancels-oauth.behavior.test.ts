import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'

import type { NativeSettingsAction } from '../../src/shared/settings/contracts'
import { deferred, settingsRouterHarness, tick } from './fixtures/settings-router-harness.ts'

// Starts sign-ins in the real settings router the way the native window does,
// then closes Settings every way it can close (the window, closeSettingsWindow,
// bridge loss, shutdown). The agent-auth service, WorkOS, harness actions and
// other-Mac sign-ins are fakes that never finish on their own.

type HarnessSignIn = { provider: string; setupLaneId?: string; signal: AbortSignal; finish: (result?: unknown) => void }

async function harness(t: TestContext, options: { releasedProviders?: string[] } = {}) {
  const laneStates: string[] = []
  const providerStates: string[] = []
  const cancelOwners: string[] = []
  const harnessSignIns: HarnessSignIn[] = []
  const workos: AbortSignal[] = []
  const agentSignIns: Array<{ provider: string; finish: (result: unknown) => void }> = []
  const preferences = { agentHarnessActiveSetupLanes: {} }
  const h = settingsRouterHarness(t, {
    setNativeHarnessSetupLaneConnectState: (harnessId: string, lane: string, state: string) => { laneStates.push(`${harnessId}/${lane}:${state}`) },
    setNativeChatAgentConnectState: (provider: string, state: string) => { providerStates.push(`${provider}:${state}`) },
    cancelAgentAuthForOwner: (owner: string) => { cancelOwners.push(owner); return options.releasedProviders ?? [] },
    signInToWorkOSAuth: (_request: unknown, { signal }: { signal: AbortSignal }) => { workos.push(signal); return new Promise(() => {}) },
    connectAgentAuth: (provider: string) => new Promise(finish => { agentSignIns.push({ provider, finish }) }),
    getProfileRegistry: () => ({ getDefaultProfileId: () => 'default' }),
    executeRuntimeManagedAgentSettingsAction: (provider: string, request: { setupLaneId?: string; signal: AbortSignal }) => {
      const pending = deferred()
      harnessSignIns.push({ provider, setupLaneId: request.setupLaneId, signal: request.signal, finish: pending.resolve })
      return pending.promise
    },
    cacheHarnessModelCatalog: () => {},
    emitAgentAuthChanged: () => {},
    getNativeSettingsPreferences: () => preferences,
    updateNativeSettingsPreferences: (updates: Partial<typeof preferences>) => { Object.assign(preferences, updates) },
    scheduleHarnessModelCatalogRefresh: () => {},
  })
  await h.open()
  const signInToHarness = async (harnessId: string, setupLaneId?: string) => {
    await h.act({
      type: 'execute-harness-settings-action', provider: harnessId, harnessId, setupLaneId, actionId: `${harnessId}.login`,
    } as NativeSettingsAction)
    return harnessSignIns.at(-1)!
  }
  return { ...h, laneStates, providerStates, cancelOwners, workos, agentSignIns, signInToHarness }
}

test('closing the native Settings window cancels every settings-owned sign-in flow', async t => {
  const h = await harness(t, { releasedProviders: ['openai-codex', 'anthropic'] })
  await h.act({ type: 'connect-workos-auth' } as NativeSettingsAction)
  const codexCli = await h.signInToHarness('codex', 'codex-cli')
  const claude = await h.signInToHarness('claude-code')
  await h.act({ type: 'connect-agent', agent: 'openai-codex' } as NativeSettingsAction)
  h.laneStates.length = 0; h.providerStates.length = 0
  const windowsBefore = h.shows.length

  // The native window reports it closed, with a repaint still pending.
  h.nativeClose()

  assert.equal(h.workos[0].aborted, true, 'WorkOS sign-in is aborted')
  assert.equal(codexCli.signal.aborted, true)
  assert.equal(claude.signal.aborted, true)
  assert.deepEqual(h.laneStates, ['codex/codex-cli:idle'], 'only flows with a setup lane reset a lane button')
  assert.deepEqual(h.cancelOwners, ['settings'], 'only the Settings-owned subscribers of shared provider OAuth are released')
  assert.deepEqual(h.providerStates, ['openai-codex:idle', 'anthropic:idle'])
  assert.ok(h.effects.includes('claude-other-macs.cancel'))
  assert.ok(h.effects.includes('codex-other-macs.cancel'))

  // A late completion of a cancelled flow is no longer current, so it cannot repaint Settings.
  h.laneStates.length = 0; h.providerStates.length = 0; h.builds.length = 0
  codexCli.finish({ modelCatalog: {} })
  h.agentSignIns[0].finish({ ok: true })
  await h.fire()
  assert.deepEqual(h.laneStates, [])
  assert.deepEqual(h.providerStates, [])
  assert.deepEqual(h.builds, [], 'a pending repaint is dropped')

  await h.open()
  assert.equal(h.shows.length, windowsBefore + 1, 'the next open builds a fresh window')
})

test('closeSettingsWindow cancels sign-ins before closing the window, and is a no-op off macOS', async t => {
  const h = await harness(t)
  const flow = await h.signInToHarness('codex', 'codex-cli')
  h.router.closeSettingsWindow()
  assert.equal(flow.signal.aborted, true)
  assert.deepEqual(h.effects.filter(effect => effect === 'claude-other-macs.cancel' || effect === 'window.close'),
    ['claude-other-macs.cancel', 'window.close'])

  for (const unavailable of ['linux', 'no-bridge'] as const) {
    const idle = await harness(t)
    const untouched = await idle.signInToHarness('codex', 'codex-cli')
    if (unavailable === 'linux') idle.setPlatform('linux')
    else idle.state.bridgeAvailable = false
    idle.router.closeSettingsWindow()
    assert.equal(untouched.signal.aborted, false, unavailable)
    assert.deepEqual(idle.effects, [], unavailable)
    idle.setPlatform('darwin')
  }
})

test('losing the native bridge or shutting down also cancels settings sign-ins', async t => {
  const lost = await harness(t)
  const flow = await lost.signInToHarness('codex', 'codex-cli')
  const windowsBefore = lost.shows.length
  // AppKit no longer has the window: focusing it fails.
  lost.state.focusWindowResult = false
  lost.router.focusSettingsWindow()
  assert.equal(flow.signal.aborted, true)
  assert.ok(lost.effects.includes('saved-data.leave'))
  lost.state.focusWindowResult = true
  await lost.open()
  assert.equal(lost.shows.length, windowsBefore + 1, 'the next open builds a fresh window')

  const quitting = await harness(t)
  await quitting.act({ type: 'connect-workos-auth' } as NativeSettingsAction)
  await quitting.router.shutdownSettingsRouter()
  assert.equal(quitting.workos[0].aborted, true)
  assert.equal(quitting.state.closeCalls, 1)
})

test('switching a harness setup lane cancels only that harness’s other lane sign-ins', async t => {
  const h = await harness(t)
  const cli = await h.signInToHarness('codex', 'codex-cli')
  const apiKey = await h.signInToHarness('codex', 'codex-api-key')
  const other = await h.signInToHarness('claude-code', 'claude-cli')
  h.laneStates.length = 0
  await h.act({ type: 'set-harness-active-setup-lane', harnessId: 'codex', setupLaneId: 'codex-api-key' } as NativeSettingsAction)
  assert.equal(cli.signal.aborted, true)
  assert.equal(apiKey.signal.aborted, false, 'the newly active lane keeps its sign-in')
  assert.equal(other.signal.aborted, false, 'other harnesses are untouched')
  assert.deepEqual(h.laneStates, ['codex/codex-cli:idle'])

  // The two sign-ins that were left alone are still the current ones: closing Settings is what ends them.
  h.nativeClose()
  assert.equal(apiKey.signal.aborted, true)
  assert.equal(other.signal.aborted, true)
})

test('Pi auth and model file edits repaint open Settings once, and closing Settings stops watching', async t => {
  const h = await harness(t)
  h.router.openSettingsWindow()
  await tick()
  assert.equal(h.watchers.length, 1, 'one watcher per Settings session')
  const watcher = h.watchers[0]
  assert.deepEqual([...watcher.paths], ['/home/.pi/agent/auth.json', '/home/.pi/agent/models.json'])
  assert.equal(watcher.options.persistent, false, 'the watcher never keeps the app alive')
  h.builds.length = 0; h.effects.length = 0

  watcher.handlers.get('change')!('/home/.pi/agent/auth.json')
  watcher.handlers.get('add')!('/home/.pi/agent/models.json')
  watcher.handlers.get('change')!('/home/.pi/agent/notes.txt')
  await h.fire(149)
  assert.deepEqual([h.builds, h.effects], [[], []], 'refresh is debounced')
  await h.fire(1)
  await h.fire()
  assert.deepEqual(h.effects, ['broadcast-preferences'])
  assert.equal(h.builds.filter(build => build.mode === 'refresh').length, 1, 'a burst of edits repaints once; unrelated files are ignored')

  watcher.handlers.get('unlink')!('/home/.pi/agent/auth.json')
  h.nativeClose()
  await tick()
  assert.equal(watcher.closed, true)
  h.builds.length = 0; h.effects.length = 0
  await h.fire(150)
  assert.deepEqual([h.builds, h.effects], [[], []], 'a pending repaint is cancelled with the watcher')
})
