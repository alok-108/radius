import { mock, type TestContext } from 'node:test'

import '../../helpers/electron.ts'
import type { MacNativeSettingsBridge } from '../../../src/main/features/settings/native-settings-bridge.ts'
import type { MacNativeSettingsPresenterCollaborators } from '../../../src/main/features/settings/settings-presenter.ts'
import type { SettingsRouterDeps } from '../../../src/main/features/settings/settings-router.ts'
import type { ProfileSettingsActions } from '../../../src/main/features/settings/settings-runtime-core.ts'
import type {
  NativeSettingsAction,
  NativeSettingsSnapshot,
  SettingsWindowShowOptions,
} from '../../../src/shared/settings/contracts'

const { createSettingsRouter } = await import('../../../src/main/features/settings/settings-router.ts')
const { MacNativeSettingsPresenter } = await import('../../../src/main/features/settings/settings-presenter.ts')

export const tick = () => new Promise<void>(resolve => setImmediate(resolve))

export function deferred<T = unknown>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

type AuthMode = 'cached' | 'refresh' | undefined
type WindowCallbacks = Parameters<MacNativeSettingsBridge['showWindow']>[1]
/** What the fake snapshot builder returns: the request it was built for, the sign-in state it found, and whatever the test adds. */
export type FakeSnapshot = { options: SettingsWindowShowOptions; auth: unknown; panes: Record<string, never> } & Record<string, unknown>
export type FakeWatcher = {
  paths: string[]
  options: Record<string, unknown>
  handlers: Map<string, (path: string) => void>
  closed: boolean
}

let timersMocked = false

/**
 * The real settings router and the real native presenter, as on macOS, behind
 * a fake AppKit bridge. The snapshot builder is a model of the real one: every
 * build waits for `credentials`; a build that is not cached-auth then waits
 * for `probe`, the slow harness sign-in check, and a cached-auth build reports
 * what the last finished check found. `collaborators` are the router's other
 * dependencies; one the test did not provide throws when called.
 */
export function settingsRouterHarness(
  t: TestContext,
  collaborators: Partial<Record<keyof SettingsRouterDeps, unknown>> = {},
) {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const setPlatform = (value: string) => Object.defineProperty(process, 'platform', { ...platform, value })
  setPlatform('darwin')
  t.after(() => Object.defineProperty(process, 'platform', platform))
  if (!timersMocked) {
    timersMocked = true
    mock.timers.enable({ apis: ['setTimeout'] })
    t.after(() => { mock.timers.reset(); timersMocked = false })
  }

  const effects: string[] = []
  const builds: Array<{ options: SettingsWindowShowOptions | undefined; mode: AuthMode }> = []
  const probes: Array<SettingsWindowShowOptions | undefined> = []
  const shows: FakeSnapshot[] = []
  const updates: FakeSnapshot[] = []
  const watchers: FakeWatcher[] = []
  /** 'probe' when a sign-in check starts and 'update' when the window is repainted, in order. */
  const trace: string[] = []
  let knownAuth: unknown = 'signed-out'
  const state = {
    bridgeAvailable: true,
    focusCalls: 0,
    closeCalls: 0,
    callbacks: undefined as WindowCallbacks,
    credentials: async (): Promise<unknown> => undefined,
    probe: async (): Promise<unknown> => undefined,
    describe: (): Record<string, unknown> => ({}),
    showWindowResult: true,
    updateWindowResult: true,
    focusWindowResult: true,
  }

  const bridge = {
    isAvailable: () => state.bridgeAvailable,
    showWindow: (snapshot: FakeSnapshot, callbacks: WindowCallbacks) => {
      state.callbacks = callbacks
      shows.push(snapshot)
      return state.showWindowResult
    },
    updateWindow: (snapshot: FakeSnapshot) => { updates.push(snapshot); trace.push('update'); return state.updateWindowResult },
    focusWindow: () => { state.focusCalls++; return state.focusWindowResult },
    closeWindow: () => { state.closeCalls++; effects.push('window.close'); return true },
    updateAppearance: () => true,
  } as unknown as MacNativeSettingsBridge

  const presenterCollaborators = {
    buildNativeSettingsSnapshot: async (options: SettingsWindowShowOptions | undefined, behavior?: { harnessAuthMode?: AuthMode }) => {
      const mode = behavior?.harnessAuthMode
      builds.push({ options: options && { ...options }, mode })
      await state.credentials()
      if (mode !== 'cached') {
        probes.push(options && { ...options })
        trace.push('probe')
        // Like the real builder, a check that fails is shown as signed out; it never fails the snapshot.
        knownAuth = await state.probe().catch(() => 'signed-out')
      }
      return { options: { ...options }, auth: knownAuth, panes: {}, ...state.describe() } as unknown as NativeSettingsSnapshot
    },
    getBrowserShellUpdateState: () => ({}),
  } as unknown as MacNativeSettingsPresenterCollaborators

  class Presenter extends MacNativeSettingsPresenter {
    constructor(deps: ConstructorParameters<typeof MacNativeSettingsPresenter>[0]) { super(deps, presenterCollaborators) }
  }

  const provided: Record<string, unknown> = {
    MacNativeSettingsPresenter: Presenter,
    createMacNativeSettingsBridge: () => bridge,
    onBrowserShellUpdateStateChanged: () => () => { effects.push('updates.unsubscribe') },
    leaveSavedDataLibrary: () => { effects.push('saved-data.leave') },
    cancelAgentAuthForOwner: () => [],
    claudeOtherMacsSignIn: () => ({ cancel: () => { effects.push('claude-other-macs.cancel') } }),
    codexOtherMacsSignIn: () => ({ cancel: () => { effects.push('codex-other-macs.cancel') } }),
    broadcastSettingsPreferences: () => { effects.push('broadcast-preferences') },
    getPiAuthPath: () => '/home/.pi/agent/auth.json',
    getPiModelsPath: () => '/home/.pi/agent/models.json',
    chokidar: {
      watch: (paths: string[], options: Record<string, unknown>) => {
        const watcher = {
          paths, options, handlers: new Map<string, (path: string) => void>(), closed: false,
          on(event: string, handler: (path: string) => void) { watcher.handlers.set(event, handler); return watcher },
          async close() { watcher.closed = true },
        }
        watchers.push(watcher)
        return watcher
      },
    },
    ...collaborators,
  }
  const deps = new Proxy(provided, {
    get: (target, key) => (key in target
      ? target[key as string]
      : () => { throw new Error(`The settings router called ${String(key)}, which this test did not provide`) }),
  }) as unknown as SettingsRouterDeps

  const router = createSettingsRouter(deps)

  /** Runs the timers due within `ms` (the router coalesces repaints on a zero-delay timer), then lets promises settle. */
  const fire = async (ms = 0) => { mock.timers.tick(ms); await tick() }

  return {
    router, state, effects, builds, probes, shows, updates, watchers, trace, setPlatform, fire,
    /** Opens Settings and waits for the window and its first background sign-in check, then forgets both. */
    async open(options?: SettingsWindowShowOptions, handlers: Partial<ProfileSettingsActions> = {}) {
      router.configureProfileSettingsActions({ getFocusedProfileId: () => null, ...handlers } as ProfileSettingsActions)
      router.openSettingsWindow(options)
      await tick()
      builds.length = 0; probes.length = 0; updates.length = 0; effects.length = 0; trace.length = 0
      state.focusCalls = 0
    },
    /** Delivers an action the way the native window does, and lets it run until its first real wait. */
    async act(action: NativeSettingsAction) {
      const reply = state.callbacks!.onAction!(action)
      await tick()
      return reply
    },
    /** The native window reports that the user closed it. */
    nativeClose() { state.callbacks!.onClose!() },
  }
}
