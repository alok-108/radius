import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'

import type { MacNativeSettingsBridge } from '../../src/main/features/settings/native-settings-bridge.ts'
import type { MacNativeSettingsPresenterCollaborators } from '../../src/main/features/settings/settings-presenter.ts'
import type { HarnessExtensionAuthDeps, NativeProfilesPaneDeps } from '../../src/main/features/settings/settings-snapshot-builder.ts'
import type { NativeSettingsAction, SettingsWindowShowOptions } from '../../src/shared/settings/contracts'
import { deferred, settingsRouterHarness, tick } from './fixtures/settings-router-harness.ts'

const { runSettingsBrowserImport } = await import('../../src/main/features/settings/import-data/browser-session.ts')
const { describeSettingsError, MacNativeSettingsPresenter } = await import('../../src/main/features/settings/settings-presenter.ts')
const { buildNativeProfilesPane, getHarnessExtensionAuthSnapshots } = await import('../../src/main/features/settings/settings-snapshot-builder.ts')

// Imports profiles through the real action dispatcher, refresh scheduler,
// presenter and import session. The snapshot builder is the harness's model
// of the real one; accounts, the registry and the import wizard are synthetic.

const initialOptions = { section: 'profiles', profileId: 'default', sourceWindowId: 42, workspacePath: '/synthetic/workspace' } as const
type Run = Awaited<ReturnType<typeof harness>>
const ids = (h: Run) => h.updates.at(-1)?.profiles as string[] | undefined
const selected = (h: Run, index: number) => h.updates[index].options.profileId

async function harness(t: TestContext, { count = 5, cancelled = false, focusedProfileId = 'default' as string | null } = {}) {
  let profiles = ['default']
  const importTrace: string[] = []
  const warnings: unknown[][] = []
  const signIns: string[] = []
  t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args) })
  let closeHost: (completed: boolean) => void = () => {}
  const importBridge = {
    showNuxInSettingsWindow: (_data: unknown, callbacks: { onClose: (completed: boolean) => void }) => {
      closeHost = callbacks.onClose; importTrace.push('import-open'); return true
    },
    closeBrowserImportDialog: () => { importTrace.push('import-dialog-closed'); return true },
    closeNuxWindow: () => { importTrace.push('import-host-closed'); closeHost(false); return true },
    focusNuxWindow: () => { importTrace.push('import-refocused'); return true },
  }
  const h = settingsRouterHarness(t, {
    // A provider sign-in that starts in the background asks for a full repaint.
    setNativeChatAgentConnectState: (provider: string) => { signIns.push(provider) },
    connectAgentAuth: () => new Promise(() => {}),
    updateNativeSettingsPreferences: () => {},
  })
  h.state.describe = () => ({ profiles: [...profiles] })
  h.state.probe = async () => 'signed-out'
  await h.open(initialOptions, {
    getFocusedProfileId: () => focusedProfileId,
    setDefaultProfile: async id => id,
    openUrlInProfile: () => {},
    importChromeProfile: async () => {
      // Publishing itself is covered by the import tests. Supply committed
      // synthetic records at the real session's wizard boundary.
      await runSettingsBrowserImport({
        bridge: importBridge as never,
        runWizard: async options => {
          assert.equal(options.isCurrent!(), true)
          if (cancelled) { closeHost(false); return { profiles: [], outcome: { status: 'cancelled' } } as never }
          const imported = Array.from({ length: count }, (_, i) => `import-${i + 1}`)
          profiles = ['default', ...imported]
          return { profiles: imported.map(id => ({ id, name: id })), outcome: { status: 'completed' } } as never
        },
        reportOutcome: async () => {},
      })
    },
  })
  assert.deepEqual(h.shows[0].profiles, ['default'])
  return {
    ...h, importTrace, warnings,
    importProfiles: () => h.act({ type: 'import-chrome-profile' }),
    /** A full repaint requested by something other than the user's last click. */
    requestFullRefresh() { void h.router.connectNativeSettingsAgent('openai-codex') },
    refreshDirect: (options?: SettingsWindowShowOptions) => { h.router.refreshSettingsWindow(options) },
    setFocusedProfile(id: string | null) { focusedProfileId = id },
  }
}
const imported = (count: number) => ['default', ...Array.from({ length: count }, (_, i) => `import-${i + 1}`)]

test('actual import completion requests cached auth, preserves route/context and does not focus', async t => {
  for (const focusedProfileId of [null, 'import-1']) {
    const h = await harness(t, { focusedProfileId })
    await h.importProfiles()
    assert.deepEqual(h.builds, [], 'the repaint is coalesced, not immediate')
    await h.fire()
    assert.deepEqual(h.builds[0], { mode: 'cached', options: { ...initialOptions, profileId: focusedProfileId ?? 'default' } })
    assert.equal(h.state.focusCalls, 0)
  }
})

for (const count of [1, 5]) {
  test(`${count} imported profiles publish while unrelated status is pending, then auth reconciles`, async t => {
    const h = await harness(t, { count })
    const auth = deferred()
    h.state.probe = () => auth.promise
    await h.importProfiles(); await h.fire()
    // Event ordering, not a latency threshold: the auth promise is still held.
    assert.deepEqual(ids(h), imported(count))
    assert.equal(h.updates.length, 1); assert.equal(h.probes.length, 1)
    assert.deepEqual(h.trace, ['update', 'probe'])
    auth.resolve('signed-in'); await tick()
    assert.equal(h.updates.length, 2); assert.deepEqual(ids(h), imported(count))
    assert.equal(h.updates[1].auth, 'signed-in')
    assert.deepEqual(h.warnings, []); assert.equal(h.state.focusCalls, 0)
  })
}

test('rejected background status retains imported profiles and reconciles disconnected auth', async t => {
  const h = await harness(t)
  const auth = deferred()
  h.state.probe = () => auth.promise
  await h.importProfiles(); await h.fire()
  assert.deepEqual(ids(h), imported(5))
  auth.reject(new Error('Synthetic auth failure')); await tick()
  assert.equal(h.updates.length, 2); assert.deepEqual(ids(h), imported(5))
  assert.equal(h.updates[1].auth, 'signed-out')
  assert.deepEqual(h.warnings, []); assert.equal(h.state.focusCalls, 0)
})

test('full refresh coalesced after import does not remove the cached acknowledgement', async t => {
  const h = await harness(t)
  const auth = deferred()
  h.state.probe = () => auth.promise
  await h.importProfiles(); h.requestFullRefresh()
  await h.fire()
  assert.deepEqual(h.builds.map(build => build.mode), ['cached', 'refresh'], 'one repaint, published before the sign-in check')
  assert.equal(ids(h)!.length, 6)
  auth.resolve('signed-out'); await tick()
  assert.deepEqual(h.warnings, []); assert.equal(h.state.focusCalls, 0)
})

test('older in-flight full refresh cannot overwrite the newer import acknowledgement', async t => {
  const h = await harness(t)
  const older = deferred(), newer = deferred()
  let calls = 0
  h.state.probe = () => (++calls === 1 ? older.promise : newer.promise)
  h.requestFullRefresh(); await h.fire(); assert.equal(h.updates.length, 0)
  await h.importProfiles(); await h.fire()
  assert.equal(ids(h)!.length, 6); assert.equal(h.updates.length, 1); assert.equal(calls, 2)
  older.resolve('signed-out'); await tick(); assert.equal(h.updates.length, 1)
  newer.resolve('signed-in'); await tick(); assert.equal(h.updates.length, 2); assert.equal(ids(h)!.length, 6)
  assert.equal(h.state.focusCalls, 0)
})

for (const cancelled of [false, true]) {
  test(`${cancelled ? 'cancelled' : 'empty'} import preserves Default and releases the session without focus`, async t => {
    const h = await harness(t, { count: 0, cancelled })
    const auth = deferred()
    h.state.probe = () => auth.promise
    await h.importProfiles(); await h.fire()
    assert.deepEqual(ids(h), ['default'])
    assert.deepEqual(h.builds[0].options, initialOptions)
    if (!cancelled) assert.ok(h.importTrace.includes('import-host-closed'))
    auth.resolve('signed-out'); await tick(); assert.equal(h.state.focusCalls, 0)
    // The session is released: a second import opens its own host instead of refocusing the first.
    await h.importProfiles()
    assert.equal(h.importTrace.filter(step => step === 'import-open').length, 2)
    assert.equal(h.importTrace.includes('import-refocused'), false)
  })
}

test('other profile actions retain their existing full-refresh policy', async t => {
  const h = await harness(t)
  await h.act({ type: 'set-default-profile', profileId: 'default' })
  await h.fire()
  assert.equal(h.builds[0].mode, 'refresh')
})

for (const rejected of [false, true]) {
  test(`newer exported full refresh preserves pending import publication, then auth ${rejected ? 'rejects' : 'resolves'}`, async t => {
    const h = await harness(t)
    const credentials = deferred(), auth = deferred()
    h.state.credentials = () => credentials.promise; h.state.probe = () => auth.promise
    await h.importProfiles(); await h.fire()
    h.refreshDirect({ profileId: 'import-2', workspacePath: '/synthetic/newest' }); await tick()
    credentials.resolve(undefined); await tick()
    assert.equal(h.updates.length, 1, 'Newest cached-first generation must publish before status release')
    assert.equal(ids(h)!.length, 6)
    assert.equal(selected(h, 0), 'import-2')
    assert.equal(h.updates[0].options.workspacePath, '/synthetic/newest')
    assert.equal(h.probes.length, 1, 'Only the delivered generation starts background auth')
    assert.equal(h.state.focusCalls, 0)
    if (rejected) auth.reject(new Error('Synthetic status failure'))
    else auth.resolve('signed-in')
    await tick()
    assert.equal(h.updates.length, 2); assert.equal(ids(h)!.length, 6)
    assert.equal(h.updates[1].auth, rejected ? 'signed-out' : 'signed-in')
    assert.deepEqual(h.warnings, [])
  })
}

test('obsolete success cannot clear protection across multiple direct full and newly coalesced cached refreshes', async t => {
  const h = await harness(t)
  const gates = Array.from({ length: 4 }, () => deferred()), auth = deferred()
  let reads = 0
  h.state.credentials = () => gates[reads++]?.promise ?? Promise.resolve(); h.state.probe = () => auth.promise
  await h.importProfiles(); await h.fire() // gate 0
  h.refreshDirect({ profileId: 'import-1' }); await tick() // gate 1
  gates[0].resolve(undefined); await tick()
  h.refreshDirect({ profileId: 'import-2' }); await tick() // gate 2 must still be cached-first
  gates[1].resolve(undefined); await tick()
  gates[2].resolve(undefined); await tick()
  assert.equal(h.updates.length, 1); assert.equal(ids(h)!.length, 6)
  assert.equal(selected(h, 0), 'import-2')
  // Background auth now occupies gate 3. A fresh local request supersedes it.
  await h.act({ type: 'open-profile-url', profileId: 'import-4', url: 'https://example.test/' })
  await h.act({ type: 'update-preference', key: 'keepMacAwake', value: true } as NativeSettingsAction)
  const focusAfterClick = h.state.focusCalls
  h.requestFullRefresh()
  await h.fire()
  assert.equal(h.updates.length, 2)
  assert.equal(selected(h, 1), 'import-4')
  assert.equal(h.state.focusCalls, focusAfterClick + 1, 'Only the latest local request owns focus behavior')
  gates[3].resolve(undefined); await tick(); auth.resolve('signed-in'); await tick()
  assert.equal(h.updates.length, 3, 'Only the latest generation may reconcile')
  assert.equal(selected(h, 2), 'import-4')
  assert.deepEqual(h.warnings, [])
})

test('obsolete credential rejection neither clears the newer pending marker nor reports bridge failure', async t => {
  const h = await harness(t)
  const gates = Array.from({ length: 3 }, () => deferred()), auth = deferred()
  let reads = 0
  h.state.credentials = () => gates[reads++]?.promise ?? Promise.resolve(); h.state.probe = () => auth.promise
  await h.importProfiles(); await h.fire()
  h.refreshDirect({ profileId: 'import-2' }); await tick()
  gates[0].reject(new Error('Obsolete credential read')); await tick()
  assert.deepEqual([h.warnings, h.effects], [[], []], 'Obsolete failure must not tear down the active presenter')
  h.refreshDirect({ profileId: 'import-3' }); await tick()
  gates[1].resolve(undefined); await tick(); assert.equal(h.updates.length, 0)
  gates[2].resolve(undefined); await tick(); assert.equal(h.updates.length, 1)
  assert.equal(ids(h)!.length, 6); assert.equal(h.probes.length, 1)
  auth.resolve('signed-in'); await tick(); assert.equal(h.updates.length, 2)
})

test('after cached publication, direct full refreshes retain full policy and latest-wins', async t => {
  const h = await harness(t)
  await h.importProfiles(); await h.fire()
  const published = h.updates.length, gates = [deferred(), deferred()]
  let reads = 0
  h.state.probe = () => gates[reads++].promise
  h.refreshDirect({ profileId: 'import-1' }); await tick()
  h.refreshDirect({ profileId: 'import-5' }); await tick()
  assert.equal(h.updates.length, published)
  gates[0].resolve('signed-out'); await tick(); assert.equal(h.updates.length, published)
  gates[1].resolve('signed-in'); await tick()
  assert.equal(h.updates.length, published + 1)
  assert.equal(h.updates.at(-1)!.options.profileId, 'import-5')
})

const closes = {
  close: (h: Run) => h.router.closeSettingsWindow(),
  nativeClose: (h: Run) => h.nativeClose(),
}
for (const [name, close] of Object.entries(closes)) {
  for (const rejected of [false, true]) {
    test(`${name} cancels cached publication before credential ${rejected ? 'rejection' : 'resolution'}`, async t => {
      const h = await harness(t)
      const credentials = deferred()
      h.state.credentials = () => credentials.promise
      await h.importProfiles(); await h.fire(); close(h)
      if (rejected) credentials.reject(new Error('Closed credential read'))
      else credentials.resolve(undefined)
      await tick()
      assert.equal(h.updates.length, 0); assert.equal(h.probes.length, 0)
      assert.deepEqual(h.warnings, [], 'Cancelled work is not an unavailable bridge')
      // Nothing is left waiting for a cached publication: once Settings is open again, a full refresh is a full refresh.
      h.state.credentials = async () => undefined
      await h.open(initialOptions)
      h.refreshDirect(); await tick()
      assert.deepEqual(h.builds.map(build => build.mode), [undefined])
    })
  }
  for (const reopenFirst of [false, true]) {
    test(`${name} prevents late auth delivery ${reopenFirst ? 'after reopening' : 'while closed'}`, async t => {
      const h = await harness(t)
      const old = deferred(), next = deferred()
      let reads = 0
      h.state.probe = () => (++reads === 1 ? old.promise : next.promise)
      await h.importProfiles(); await h.fire(); assert.equal(h.updates.length, 1)
      close(h)
      const reopen = async () => { h.router.openSettingsWindow({ section: 'profiles', profileId: 'import-3' }); await tick() }
      if (reopenFirst) await reopen()
      old.resolve('signed-in'); await tick(); assert.equal(h.updates.length, 1)
      if (!reopenFirst) await reopen()
      next.resolve('signed-out'); await tick(); assert.equal(h.updates.length, 2)
      assert.equal(selected(h, 1), 'import-3')
      assert.deepEqual(h.warnings, [])
    })
  }
}

test('late background auth from a prior generation cannot overwrite a newer cached-first publication', async t => {
  const h = await harness(t)
  const old = deferred(), next = deferred()
  let reads = 0
  h.state.probe = () => (++reads === 1 ? old.promise : next.promise)
  await h.importProfiles(); await h.fire()
  const credentials = deferred()
  h.state.credentials = () => credentials.promise
  h.router.refreshSettingsPreferences(); await h.fire()
  h.refreshDirect({ profileId: 'import-5' }); await tick()
  credentials.resolve(undefined); await tick(); assert.equal(h.updates.length, 2)
  old.resolve('signed-in'); await tick(); assert.equal(h.updates.length, 2)
  next.resolve('signed-out'); await tick(); assert.equal(h.updates.length, 3)
  assert.equal(selected(h, 2), 'import-5')
})

// The presenter on its own: what happens after a refresh fails is its caller's business.
function presenterHarness(t: TestContext) {
  const updates: unknown[] = [], reports: unknown[] = []
  const state = { credentials: async (): Promise<unknown> => undefined, probe: async (): Promise<unknown> => undefined, onUnavailable: () => {} }
  t.mock.method(console, 'warn', (...args: unknown[]) => { reports.push(args) })
  const presenter = new MacNativeSettingsPresenter({
    bridge: {
      showWindow: () => true, updateWindow: (snapshot: unknown) => { updates.push(snapshot); return true }, focusWindow: () => true, closeWindow: () => true,
    } as unknown as MacNativeSettingsBridge,
    onBridgeUnavailable: () => { reports.push('bridge-unavailable'); state.onUnavailable() },
  }, {
    buildNativeSettingsSnapshot: async (_options: unknown, behavior?: { harnessAuthMode?: string }) => {
      await state.credentials()
      if (behavior?.harnessAuthMode !== 'cached') await state.probe()
      return { panes: {} }
    },
    getBrowserShellUpdateState: () => ({}),
  } as unknown as MacNativeSettingsPresenterCollaborators)
  return {
    presenter, state, updates, reports,
    async start() { presenter.show(initialOptions); await tick(); updates.length = 0 },
  }
}
const credentialFailure = [['[settings] Failed to refresh the native settings window:', 'Error: Current credential read <path>'], 'bridge-unavailable']

test('current credential rejection clears cached protection and later direct refresh retains full policy', async t => {
  const h = presenterHarness(t)
  await h.start()
  const credentials = deferred(), auth = deferred()
  h.state.credentials = () => credentials.promise
  h.presenter.refresh(initialOptions, { harnessAuthMode: 'cached' }); await tick()
  credentials.reject(new Error('Current credential read /Users/synthetic/.radius/config.toml')); await tick()
  assert.deepEqual(h.reports, credentialFailure); assert.equal(h.updates.length, 0)
  h.state.credentials = async () => undefined; h.state.probe = () => auth.promise
  h.presenter.refresh(); await tick()
  assert.equal(h.updates.length, 0, 'No pending cached publication: full refresh still waits for auth')
  auth.resolve(undefined); await tick(); assert.equal(h.updates.length, 1)
})

test('failed owner releases protection before an unavailable callback can start another full refresh', async t => {
  const h = presenterHarness(t)
  await h.start()
  const credentials = deferred(), auth = deferred()
  h.state.credentials = () => credentials.promise; h.state.probe = () => auth.promise
  h.state.onUnavailable = () => { h.state.credentials = async () => undefined; h.presenter.refresh() }
  h.presenter.refresh(initialOptions, { harnessAuthMode: 'cached' }); await tick()
  credentials.reject(new Error('Current credential read /Users/synthetic/.radius/config.toml')); await tick()
  assert.deepEqual(h.reports, credentialFailure); assert.equal(h.updates.length, 0)
  auth.resolve(undefined); await tick(); assert.equal(h.updates.length, 1)
})

test('settings error descriptions redact POSIX, home and Windows paths', () => {
  const describe = (message: string) => describeSettingsError(new TypeError(message))
  assert.equal(describe('bad /Users/a/.radius/config.toml line 3'), 'TypeError: bad <path> line 3')
  assert.equal(describe('see ~/x/y.toml'), 'TypeError: see <path>')
  assert.equal(describe("open 'C:\\Users\\a\\config.toml'"), "TypeError: open '<path>'")
  assert.equal(describe('and/or 1/2'), 'TypeError: and/or 1/2')
  assert.equal(describeSettingsError('plain'), 'string: plain')
})

test('harness sign-in status is checked on a full refresh and only remembered on a cached one', async () => {
  const lanes = [{ runtimeProvider: 'synthetic-harness', setupLanes: [{ id: 'native', primaryActionId: 'authenticate', credentialType: 'oauth' }] }] as never
  const checked: unknown[][] = []
  let status: () => Promise<unknown> = async () => ({ connected: true, credentialSource: 'synthetic', credentialType: 'oauth' })
  const deps = {
    getRuntimeManagedAgentSettingsStatus: (provider: string, input: unknown) => { checked.push([provider, input]); return status() },
  } as unknown as HarnessExtensionAuthDeps
  const key = 'synthetic-harness:native'

  assert.equal((await getHarnessExtensionAuthSnapshots(lanes, 'refresh', deps))[key].connected, true)
  assert.deepEqual(checked, [['synthetic-harness', { setupLaneId: 'native' }]])
  assert.equal((await getHarnessExtensionAuthSnapshots(lanes, 'cached', deps))[key].connected, true)
  assert.equal(checked.length, 1, 'a cached snapshot never starts a sign-in check')

  // A check that fails is shown as signed out, with the reason; it does not fail the snapshot.
  status = async () => { throw new Error('Synthetic auth failure') }
  const failed = (await getHarnessExtensionAuthSnapshots(lanes, 'refresh', deps))[key]
  assert.deepEqual([failed.connected, failed.credentialType, failed.description], [false, 'oauth', 'Synthetic auth failure'])
  assert.equal((await getHarnessExtensionAuthSnapshots(lanes, 'cached', deps))[key].connected, false, 'the cache follows the latest check')
})

test('the profiles pane lists the registry as it is when the pane is built, so imported profiles appear on the next repaint', () => {
  let profiles = [{ id: 'default', name: 'Default' }]
  const deps = {
    getProfileRegistry: () => ({ listProfiles: () => profiles, getDefaultProfileId: () => 'default' }),
    getSpaceRegistry: () => ({ list: () => profiles.map(profile => ({ profileId: profile.id, name: `${profile.name} space` })) }),
  } as unknown as NativeProfilesPaneDeps
  const listed = (selectedProfileId?: string) => buildNativeProfilesPane(selectedProfileId, deps).items
    .map(item => [item.id, item.isDefault, item.isSelected, item.spaceNames])

  assert.deepEqual(listed(), [['default', true, true, ['Default space']]])
  profiles = [...profiles, { id: 'import-1', name: 'Synthetic 1' }, { id: 'import-2', name: 'Synthetic 2' }]
  assert.deepEqual(listed('import-2'), [
    ['default', true, false, ['Default space']],
    ['import-1', false, false, ['Synthetic 1 space']],
    ['import-2', false, true, ['Synthetic 2 space']],
  ])
  assert.equal(listed('deleted-profile')[0][2], true, 'a profile that no longer exists falls back to the default')
})
