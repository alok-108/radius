import type { CdpTransport } from './cdp-transport.ts'
import {
  isStaleContextError,
  numberFrom,
  parseCdpResult,
  type RuntimeEvaluationResult,
} from './cdp-utils.ts'
import {
  HELPER_FACTORY_SOURCE,
  HELPER_INSTALL_SOURCE,
  RADIUS_HELPER_KEY,
  RADIUS_WORLD_NAME,
} from './helper-source.ts'
import { buildReadonlyPageEvalSource, PAGE_READS_KEY, type PageReadSummary } from './page-eval-facade.ts'

export type EvaluateWorld = 'main' | 'isolated'

/**
 * Options for `evaluatePageFunction`.
 *
 *  - `world`: defaults to `'isolated'` so user-supplied page evaluation runs in
 *    the RadiusBrowserHarness isolated world (separate JS heap, shared DOM).
 *    Pass `'main'` only when reading page-set JS globals (e.g.
 *    `window.__NEXT_DATA__`) is the explicit intent; cookies, storage, and
 *    arbitrary writes will still be blocked at the workbench layer.
 *  - `readonly`: defaults to `true`. Wraps the user source in a `with(scope)`
 *    proxy with a read-only `window`/`document`/`location` facade so the
 *    common write surfaces (`document.cookie`, `localStorage`, navigation,
 *    global writes) throw or no-op. Internal callers that build entirely
 *    DOM-read scripts can leave this alone; pass `false` only for scripts that
 *    need to mutate page state on purpose.
 */
export type EvaluatePageFunctionOptions = {
  world?: EvaluateWorld
  readonly?: boolean
  /**
   * Told which elements the script read (isolated, read-only evaluation
   * only). Reviewer context: the returned value is unaffected.
   */
  onReads?: (reads: PageReadSummary) => void
}

function serializeEvaluationArgs(args: unknown[], context: string): string {
  try {
    const serialized = JSON.stringify(args)
    if (serialized !== undefined) return serialized
  } catch (error) {
    throw new Error(
      `${context} arguments must be JSON-serializable: ${
        error instanceof Error ? error.message : String(error)
      }`,
    )
  }
  throw new Error(`${context} arguments must be JSON-serializable.`)
}

/**
 * Owns everything related to the RadiusBrowserHarness helper script: installing
 * the page-load hook, creating the isolated world, calling helper methods,
 * and recovering from stale execution contexts. It piggybacks on a
 * `CdpTransport` for raw protocol access.
 */
// A navigation the harness did not start destroys the cached isolated world.
// Retry a bounded number of times, each after the new document has (or has
// had a chance to) reach DOMContentLoaded, so the retry binds to the real
// document rather than the transient initial one.
const INPUT_HELPER_ACTIONS = new Set(['focusPrepared', 'clickPrepared', 'focus', 'blur', 'selectText', 'dispatchEvent', 'selectOption', 'dragAndDrop', 'fill', 'clear', 'replaceText', 'overlayRecovery'])
function helperInputLabel(method: string, args: unknown[]): string | undefined {
  if (method === 'performLocatorAction' && INPUT_HELPER_ACTIONS.has(String(args[1]))) return `locator.${String(args[1])}`
  if (method === 'selectModernControlOption') return method
  return undefined
}

const STALE_CONTEXT_RETRIES = 4
const STALE_CONTEXT_SETTLE_MS = 1500

export class HelperWorld {
  private helperRegistered = false
  private helperInstallPromise: Promise<void> | null = null
  private detachGeneration = 0
  private mainWorldGeneration = 0
  private mainWorldContextId: number | null = null
  private mainWorldContextPromise: Promise<number> | null = null
  // Per-OOPIF isolated-world contexts, keyed by `${sessionId}:${frameId}`.
  // A cross-origin iframe's DOM lives in a separate CDP session, so the locator
  // engine needs its own isolated world there. The value is the in-flight
  // creation promise (not just the resolved id) so two concurrent callers share
  // one world instead of each creating — and leaking — a duplicate.
  private readonly frameContexts = new Map<string, Promise<number>>()
  // Tracks which subordinate sessions already had the helper bootstrap script
  // registered, so repeated `ensureFrameContext` calls don't re-register it.
  private readonly sessionsWithHelper = new Set<string>()
  private readonly sessionHelperPromises = new Map<string, Promise<void>>()
  private readonly transport: CdpTransport

  constructor(transport: CdpTransport) {
    this.transport = transport
  }

  private invalidateMainWorldContext(): void {
    this.mainWorldGeneration += 1
    this.mainWorldContextId = null
    this.mainWorldContextPromise = null
  }

  /**
   * Hook signature for `CdpTransport.onMainFrameReset` and
   * `onMainExecutionContextDestroyed`. Clears the cached isolated-world id so
   * the next call re-creates it against the new document.
   */
  onMainFrameReset(): void {
    this.invalidateMainWorldContext()
  }

  onMainExecutionContextDestroyed(): void {
    this.invalidateMainWorldContext()
  }

  onDetach(): void {
    this.detachGeneration += 1
    this.helperRegistered = false
    this.helperInstallPromise = null
    this.invalidateMainWorldContext()
    this.frameContexts.clear()
    this.sessionsWithHelper.clear()
    this.sessionHelperPromises.clear()
  }

  /**
   * Installs the helper bootstrap script into every navigation of the target.
   * Some Electron/Chrome versions reject `runImmediately: true`; the retry
   * pattern is centralized here so callers don't repeat it.
   */
  async ensureHelperInstalled(sessionId?: string): Promise<void> {
    if (sessionId !== undefined) {
      await this.installHelperScript(sessionId, this.detachGeneration)
      return
    }
    if (this.helperRegistered) {
      await this.transport.attach()
      return
    }
    const detachGeneration = this.detachGeneration
    const install = (this.helperInstallPromise ??= this.installHelperScript(undefined, detachGeneration).finally(() => {
      if (this.detachGeneration === detachGeneration && this.helperInstallPromise === install) {
        this.helperInstallPromise = null
      }
    }))
    await install
  }

  private async installHelperScript(sessionId: string | undefined, detachGeneration: number): Promise<void> {
    await this.transport.attach()
    if (sessionId === undefined && (detachGeneration !== this.detachGeneration || this.helperRegistered)) return
    let result = await this.transport.sendBestEffort('Page.addScriptToEvaluateOnNewDocument', {
      source: HELPER_INSTALL_SOURCE,
      worldName: RADIUS_WORLD_NAME,
      runImmediately: true,
    }, sessionId)
    if (detachGeneration !== this.detachGeneration) return
    if (!Object.keys(result).length) {
      result = await this.transport.sendBestEffort('Page.addScriptToEvaluateOnNewDocument', {
        source: HELPER_INSTALL_SOURCE,
        worldName: RADIUS_WORLD_NAME,
      }, sessionId)
    }
    if (sessionId === undefined && detachGeneration === this.detachGeneration) {
      this.helperRegistered = true
    }
  }

  async ensureMainWorldContext(): Promise<number> {
    await this.ensureHelperInstalled()
    if (this.mainWorldContextId !== null) return this.mainWorldContextId
    const worldGeneration = this.mainWorldGeneration
    const detachGeneration = this.detachGeneration
    const creation = (this.mainWorldContextPromise ??= this.createMainWorldContext(worldGeneration, detachGeneration).finally(() => {
      if (this.mainWorldGeneration === worldGeneration && this.mainWorldContextPromise === creation) {
        this.mainWorldContextPromise = null
      }
    }))
    return creation
  }

  private async createMainWorldContext(worldGeneration: number, detachGeneration: number): Promise<number> {
    const frameId = await this.transport.getMainFrameId()
    const result = await this.transport.sendJson('Page.createIsolatedWorld', {
      frameId,
      worldName: RADIUS_WORLD_NAME,
    })
    const contextId = numberFrom(result.executionContextId)
    if (contextId === null) {
      throw new Error('BrowserPageSession could not create an isolated world.')
    }
    await this.evaluateInContext(HELPER_INSTALL_SOURCE, contextId)
    if (worldGeneration === this.mainWorldGeneration && detachGeneration === this.detachGeneration) {
      this.mainWorldContextId = contextId
    }
    return contextId
  }

  /**
   * Runs an expression in the requested world. Main-world evaluation does not
   * require the helper bootstrap; isolated-world evaluation does, and uses
   * the cached context id.
   */
  async evaluate(expression: string, { world }: { world: EvaluateWorld }): Promise<unknown> {
    const contextId = world === 'isolated' ? await this.ensureMainWorldContext() : undefined
    return this.evaluateInContext(expression, contextId)
  }

  /**
   * Low-level `Runtime.evaluate` against an explicit execution context (and
   * optionally an OOPIF session). Passing no `contextId` runs in the target's
   * default (main-world) context. Shared by main-world, main-isolated, and
   * per-frame OOPIF evaluation.
   */
  private async evaluateInContext(
    expression: string,
    contextId?: number,
    sessionId?: string,
    inputLabel?: string,
  ): Promise<unknown> {
    const params: Record<string, unknown> = {
      expression,
      returnByValue: true,
      awaitPromise: true,
    }
    if (contextId !== undefined) params.contextId = contextId
    const result = parseCdpResult(
      await this.transport.send('Runtime.evaluate', params, sessionId, inputLabel),
    ) as RuntimeEvaluationResult
    if (result.exceptionDetails) {
      throw new Error(`Runtime.evaluate failed: ${JSON.stringify(result.exceptionDetails)}`)
    }
    return result.result?.value
  }

  /**
   * Creates (and caches) a RadiusBrowserHarness isolated world inside a specific
   * frame owned by a subordinate CDP `sessionId` — used for cross-origin
   * (out-of-process) iframes whose DOM the main isolated world cannot reach.
   * The helper bootstrap is registered on the session and also evaluated
   * directly into the new world, in case the frame's document already loaded
   * before the world existed.
   */
  async ensureFrameContext(sessionId: string, frameId: string): Promise<number> {
    const key = `${sessionId}:${frameId}`
    const existing = this.frameContexts.get(key)
    if (existing) return existing
    // Cache the promise before awaiting so a concurrent caller with the same key
    // joins this creation instead of starting its own (which would leak a world).
    const detachGeneration = this.detachGeneration
    const creation = this.createFrameContext(sessionId, frameId, detachGeneration)
    this.frameContexts.set(key, creation)
    try {
      return await creation
    } catch (error) {
      // Never cache a failed creation; let the next call retry from scratch.
      if (this.detachGeneration === detachGeneration && this.frameContexts.get(key) === creation) {
        this.frameContexts.delete(key)
      }
      throw error
    }
  }

  private async ensureSessionHelperInstalled(sessionId: string, detachGeneration: number): Promise<void> {
    if (this.sessionsWithHelper.has(sessionId)) return
    let pending = this.sessionHelperPromises.get(sessionId)
    if (!pending) {
      pending = (async () => {
        await this.ensureHelperInstalled(sessionId)
        if (this.detachGeneration === detachGeneration) {
          this.sessionsWithHelper.add(sessionId)
        }
      })().finally(() => {
        if (this.detachGeneration === detachGeneration && this.sessionHelperPromises.get(sessionId) === pending) {
          this.sessionHelperPromises.delete(sessionId)
        }
      })
      this.sessionHelperPromises.set(sessionId, pending)
    }
    await pending
  }

  private async createFrameContext(sessionId: string, frameId: string, detachGeneration: number): Promise<number> {
    await this.ensureSessionHelperInstalled(sessionId, detachGeneration)
    const result = await this.transport.sendJson('Page.createIsolatedWorld', {
      frameId,
      worldName: RADIUS_WORLD_NAME,
    }, sessionId)
    const contextId = numberFrom(result.executionContextId)
    if (contextId === null) {
      throw new Error('BrowserPageSession could not create an isolated world for an OOPIF frame.')
    }
    await this.evaluateInContext(HELPER_INSTALL_SOURCE, contextId, sessionId)
    return contextId
  }

  /**
   * Like `callHelper`, but routes into a cross-origin iframe's isolated world.
   * Retries once against a freshly-created world if the cached context went
   * stale (e.g. the iframe navigated between calls).
   */
  async callHelperInFrame(
    sessionId: string,
    frameId: string,
    method: string,
    args: unknown[],
  ): Promise<unknown> {
    const serializedArgs = serializeEvaluationArgs(args, `Helper ${method}`)
    const inputLabel = helperInputLabel(method, args)
    const key = `${sessionId}:${frameId}`
    let contextEntry: Promise<number> | undefined
    const callInFrame = async (): Promise<unknown> => {
      const pending = this.ensureFrameContext(sessionId, frameId)
      contextEntry = this.frameContexts.get(key)
      const contextId = await pending
      const result = await this.evaluateInContext(helperCallExpression(method, serializedArgs, false), contextId, sessionId, inputLabel)
      if (!isHelperMissingSentinel(result)) return result
      return await this.evaluateInContext(helperCallExpression(method, serializedArgs, true), contextId, sessionId, inputLabel)
    }
    try {
      return await callInFrame()
    } catch (error) {
      if (inputLabel || !isStaleContextError(error)) throw error
      if (contextEntry !== undefined && this.frameContexts.get(key) === contextEntry) {
        this.frameContexts.delete(key)
      }
      return await callInFrame()
    }
  }

  /**
   * Convenience for "run this function in the page" similar to
   * Playwright's `page.evaluate`. The function is stringified and called with
   * the provided positional arguments.
   *
   * Defaults to the RadiusBrowserHarness isolated world wrapped in the
   * read-only page facade so user code may freely reference `document`,
   * `window`, `location`, etc. without being able to mutate page state
   * (cookies, storage, navigation, globals). See `EvaluatePageFunctionOptions`
   * for the opt-out flags reserved for internal callers and the rare
   * page-JS-heap escape hatch.
   */
  async evaluatePageFunction(
    source: string | ((...args: never[]) => unknown),
    args: unknown[] = [],
    options: EvaluatePageFunctionOptions = {},
  ): Promise<unknown> {
    const serializedArgs = serializeEvaluationArgs(args, 'Page evaluate')
    const sourceKind = typeof source === 'function' ? 'function' : 'expression'
    const sourceText = typeof source === 'function' ? source.toString() : String(source)
    const world: EvaluateWorld = options.world ?? 'isolated'
    const useReadonly = options.readonly ?? true
    const traceReads = Boolean(options.onReads) && useReadonly && world === 'isolated'
    const expression = useReadonly
      ? buildReadonlyPageEvalSource({ source: sourceText, sourceKind, serializedArgs, traceReads })
      : sourceKind === 'function'
        ? `(${sourceText})(...${serializedArgs})`
        : sourceText
    if (world !== 'isolated') return this.evaluate(expression, { world })
    const result = await this.evaluateIsolatedAcrossNavigation(expression)
    if (!traceReads || !result || typeof result !== 'object' || !(PAGE_READS_KEY in result)) return result
    const traced = result as { [PAGE_READS_KEY]?: PageReadSummary | null; value?: unknown }
    const reads = traced[PAGE_READS_KEY]
    if (reads) {
      try {
        options.onReads?.(reads)
      } catch {
        // Reviewer context only: never fail the script it describes.
      }
    }
    return traced.value
  }

  /**
   * Isolated-world evaluation that survives a navigation the harness did not
   * initiate (page JS setting `location`, meta refresh, a form submit). A
   * destroyed context is not an error to surface: the document moved on. Wait
   * for the new document to reach DOMContentLoaded (bounded) so the retry does
   * not bind to the transient initial document, rebuild the isolated world,
   * and try again — a few times, not once.
   */
  private async evaluateIsolatedAcrossNavigation(expression: string): Promise<unknown> {
    let lastError: unknown
    for (let attempt = 0; attempt < STALE_CONTEXT_RETRIES; attempt += 1) {
      const generation = this.mainWorldGeneration
      try {
        return await this.evaluate(expression, { world: 'isolated' })
      } catch (error) {
        if (!isStaleContextError(error)) throw error
        lastError = error
        if (generation === this.mainWorldGeneration) {
          this.transport.invalidateMainFrameId()
          this.invalidateMainWorldContext()
        }
        if (attempt + 1 < STALE_CONTEXT_RETRIES) {
          await this.transport.waitForLifecycleOrDelay('domcontentloaded', STALE_CONTEXT_SETTLE_MS)
        }
      }
    }
    throw lastError
  }

  /**
   * Invokes one of the helper methods registered by `helper-source.ts` in the
   * isolated world, retrying once if the previous context was destroyed
   * (typically after a navigation that races with the call).
   */
  async callHelper(method: string, args: unknown[]): Promise<unknown> {
    const serializedArgs = serializeEvaluationArgs(args, `Helper ${method}`)
    const inputLabel = helperInputLabel(method, args)
    if (inputLabel) {
      // A destroyed context can mean the action navigated. Never replay a
      // mutation on the new document because its acknowledgement was lost.
      const contextId = await this.ensureMainWorldContext()
      const result = await this.evaluateInContext(helperCallExpression(method, serializedArgs, false), contextId, undefined, inputLabel)
      if (!isHelperMissingSentinel(result)) return result
      return this.evaluateInContext(helperCallExpression(method, serializedArgs, true), contextId, undefined, inputLabel)
    }
    const result = await this.evaluateIsolatedAcrossNavigation(helperCallExpression(method, serializedArgs, false))
    if (!isHelperMissingSentinel(result)) return result
    return this.evaluateIsolatedAcrossNavigation(helperCallExpression(method, serializedArgs, true))
  }
}

const HELPER_MISSING_SENTINEL_KEY = '__radiusHelperMissing__'

/**
 * The helper is installed once per document (addScriptToEvaluateOnNewDocument
 * plus the isolated-world install hook) and then lives on the world's global.
 * Every call used to embed the whole ~106 KB factory source "just in case",
 * which crossed CDP and was parsed by V8 on each of the dozens of helper calls
 * a single locator action makes. Call the installed helper first with a short
 * expression; only when the world reports it missing (a document the install
 * hook did not reach) send the factory and install it.
 */
function helperCallExpression(method: string, serializedArgs: string, install: boolean): string {
  const resolveHelper = install
    ? `root.${RADIUS_HELPER_KEY} || (root.${RADIUS_HELPER_KEY} = (${HELPER_FACTORY_SOURCE})())`
    : `root.${RADIUS_HELPER_KEY}`
  return `
      (async () => {
        const root = globalThis;
        const helper = ${resolveHelper};
        if (!helper) return { ${HELPER_MISSING_SENTINEL_KEY}: true };
        return await helper[${JSON.stringify(method)}](...${serializedArgs});
      })()
    `
}

function isHelperMissingSentinel(value: unknown): boolean {
  return typeof value === 'object'
    && value !== null
    && (value as Record<string, unknown>)[HELPER_MISSING_SENTINEL_KEY] === true
}

export type { LifecycleState } from './cdp-transport.ts'
