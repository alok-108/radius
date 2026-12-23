import { radiusCliEnvironment } from '@main/features/cli/radius-cli-paths'
import { runtimeHost } from '../../runtime-host'
import { firstTurnPhaseTimer } from '@main/lib/agent-runtime/first-turn-timing.ts'
import { parseHarnessDiagnosticLine } from '@main/lib/agent-runtime/harness-diagnostics.ts'
import { reportHarnessEvent } from '../harness-events'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { resolveAgentRuntimeRoot } from '@main/lib/agent-runtime/binary-installer.ts'
import { MAX_HARNESS_STDERR_LINE_BYTES, readHarnessStderrLines } from './harness-stderr-lines.ts'

import type {
  AgentHarnessProcessInitializeResult,
  AgentHarnessProcessMessage,
  AgentHarnessProcessModelsListResult,
  AgentHarnessProcessNotification,
  AgentHarnessProcessPermissionRespondResult,
  AgentHarnessProcessPlanRespondResult,
  AgentHarnessProcessRequest,
  AgentHarnessProcessRequestMethod,
  AgentHarnessProcessRequestParamsByMethod,
  AgentHarnessProcessResponse,
  AgentHarnessProcessSettingsExecuteResult,
  AgentHarnessProcessSettingsStatusResult,
  AgentHarnessProcessSettingsSubmitResult,
  AgentHarnessProcessTurnStartParams,
} from '@shared/agent-runtime/agent-harness-process-protocol'
import type { BrowserShellChatEndPayload } from '@shared/chat/contracts'
import type { AgentEvent } from '@inspector/chat-core'
import type {
  AgentHarnessExtensionDescriptor,
  AgentHarnessExternalProcessActivation,
} from './plugin-types.ts'
import type {
  RuntimeAgentCanonicalEventInput,
  RuntimeAgentConversationTitleUpdate,
  RuntimeAgentSettingsExecuteInput,
  RuntimeAgentTurnSink,
} from './types.ts'
import { writeJsonLineToWritable } from '@main/lib/encoding/safe-utf8'
import {
  debugHarnessRuntime,
  redactHarnessLogText,
  redactHarnessLogValue,
  warnHarnessRuntime,
} from '@main/lib/agent-runtime/harness-debug-log.ts'

/** A worker that does not answer a shutdown in this time is killed. */
const SHUTDOWN_REPLY_TIMEOUT_MS = 2_000
/**
 * Wait briefly after unexpected process exit so buffered stdout JSONL frames
 * and stderr diagnostics finish draining before failing pending work.
 */
const STDOUT_CLOSE_GRACE_MS = 100

type PendingRpcRequest = {
  method: string
  resolve: (result: unknown) => void
  reject: (error: Error) => void
}

type PendingTurn = {
  sink: RuntimeAgentTurnSink
  resolve: () => void
  reject: (error: Error) => void
}

type ExternalAgentHarnessProcessManagerOptions = {
  descriptor: AgentHarnessExtensionDescriptor
  onProcessError?: (message: string) => void
  initializeTimeoutMs?: number
}

type NodeRuntimeCommand = {
  command: string
  env: NodeJS.ProcessEnv
}

type RadiusHarnessHostEnv = {
  cliEnvironment?: NodeJS.ProcessEnv
  userDataPath?: string
}

export function createRadiusHarnessWorkerEnv(
  runtimeEnv: NodeJS.ProcessEnv,
  hostEnv: RadiusHarnessHostEnv = {},
  overrides: NodeJS.ProcessEnv = {},
  parentEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return {
    ...parentEnv,
    ...runtimeEnv,
    ...overrides,
    ...hostEnv.cliEnvironment,
    ...(hostEnv.userDataPath ? { RADIUS_USER_DATA_PATH: hostEnv.userDataPath } : {}),
    // Startup provisioning runs in the parent. The worker's profile directory
    // may differ, so carry the parent's absolute runtime root independently.
    RADIUS_AGENT_RUNTIME_ROOT: resolveAgentRuntimeRoot(parentEnv),
  }
}

const READY_TIMEOUT_MS = 10_000
const RESTART_BACKOFF_MS = 750

/**
 * The worker entry is emitted next to the main bundle (`out/main`). When this
 * module itself is code-split (dev serves it from `out/main/chunks/`),
 * `__dirname` points one level too deep, so probe the parent directory too —
 * otherwise every external-process harness spawn crash-loops on
 * MODULE_NOT_FOUND.
 */
function resolveRadiusHarnessWorkerEntry(): string {
  const candidates = [
    path.join(__dirname, 'agent-harness-worker.js'),
    path.join(__dirname, '..', 'agent-harness-worker.js'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return candidates[0]
}

function rpcError(message: string, code = -32000, data?: unknown): Error {
  const error = new Error(redactHarnessLogText(message))
  Reflect.set(error, 'code', code)
  if (data !== undefined) Reflect.set(error, 'data', redactHarnessLogValue(data))
  return error
}

function settingsActionAbortError(): Error {
  const error = new Error('Harness settings action canceled.')
  error.name = 'AbortError'
  return error
}

async function awaitWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onAbort?: () => void,
): Promise<T> {
  if (!signal) return await promise
  if (signal.aborted) {
    onAbort?.()
    throw settingsActionAbortError()
  }

  return await new Promise<T>((resolve, reject) => {
    let settled = false
    const finish = (callback: () => void) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', handleAbort)
      callback()
    }
    const handleAbort = () => {
      onAbort?.()
      finish(() => reject(settingsActionAbortError()))
    }
    signal.addEventListener('abort', handleAbort, { once: true })
    promise.then(
      (result) => finish(() => resolve(result)),
      (error) => finish(() => reject(error)),
    )
    if (signal.aborted) handleAbort()
  })
}

function logHarnessTitleDebug(stage: string, detail: Record<string, unknown> = {}): void {
  debugHarnessRuntime(`title:${stage}`, {
    atMs: Date.now(),
    ...detail,
  })
}

function substituteProcessToken(value: string, descriptor: AgentHarnessExtensionDescriptor): string {
  const extensionRoot = descriptor.extensionRoot ?? ''
  return value
    .replaceAll('${platform}', process.platform)
    .replaceAll('${arch}', process.arch)
    .replaceAll('${extensionRoot}', extensionRoot)
}

function platformActivation(
  descriptor: AgentHarnessExtensionDescriptor,
): { command?: string; args?: readonly string[] } {
  const entry = descriptor.manifest.platforms?.find((candidate) =>
    candidate.platform === process.platform && candidate.arch === process.arch
  )
  if (!entry) return {}
  return {
    command: entry.command,
    args: entry.args,
  }
}

function defaultRadiusHarnessWorkerArgs(descriptor: AgentHarnessExtensionDescriptor): string[] {
  return [
    '--provider',
    descriptor.manifest.runtime.provider,
    '--extension-id',
    descriptor.manifest.id,
  ]
}

function resolveExternalProcessCommand(
  descriptor: AgentHarnessExtensionDescriptor,
  activation: AgentHarnessExternalProcessActivation,
  runtime?: NodeRuntimeCommand,
  hostEnv: RadiusHarnessHostEnv = {},
): { command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv } {
  const platform = platformActivation(descriptor)
  const rawCommand = platform.command ?? activation.command
  const rawArgs = platform.args ?? activation.args ?? []
  const extensionRoot = descriptor.extensionRoot
  const cwd = activation.cwd
    ? substituteProcessToken(activation.cwd, descriptor)
    : extensionRoot ?? process.cwd()
  const baseEnv: NodeJS.ProcessEnv = {
    FORCE_COLOR: '0',
    NO_COLOR: '1',
  }
  for (const name of activation.envAllowlist ?? []) {
    if (process.env[name] !== undefined) baseEnv[name] = process.env[name]
  }

  if (rawCommand === 'radius-agent-harness-worker') {
    if (!runtime) {
      throw new Error('Radius bundled harness worker requires a Node runtime command.')
    }
    const workerArgs = rawArgs.length > 0
      ? rawArgs.map((arg) => substituteProcessToken(arg, descriptor))
      : defaultRadiusHarnessWorkerArgs(descriptor)
    return {
      command: runtime.command,
      args: [
        resolveRadiusHarnessWorkerEntry(),
        ...workerArgs,
      ],
      cwd,
      env: createRadiusHarnessWorkerEnv(runtime.env, hostEnv, baseEnv),
    }
  }

  const command = substituteProcessToken(rawCommand, descriptor)
  const resolvedCommand = extensionRoot && !path.isAbsolute(command)
    ? path.join(extensionRoot, command)
    : command
  return {
    command: resolvedCommand,
    args: rawArgs.map((arg) => substituteProcessToken(arg, descriptor)),
    cwd,
    env: {
      ...baseEnv,
    },
  }
}

export class ExternalAgentHarnessProcessManager {
  private readonly descriptor: AgentHarnessExtensionDescriptor
  private readonly onProcessError?: (message: string) => void
  private readonly initializeTimeoutMs: number
  private child: ChildProcessWithoutNullStreams | null = null
  private stdoutBuffer = ''
  private nextRpcId = 1
  private nextSettingsOperationId = 1
  private initializePromise: Promise<void> | null = null
  private shutdownPromise: Promise<void> | null = null
  private drainPromise: Promise<void> | null = null
  private cancelExitDrain: (() => void) | null = null
  private restartAfter = 0
  private generation = 0
  private readonly pendingRpc = new Map<string | number, PendingRpcRequest>()
  private readonly pendingTurns = new Map<string, PendingTurn>()

  constructor(options: ExternalAgentHarnessProcessManagerOptions) {
    this.descriptor = options.descriptor
    this.onProcessError = options.onProcessError
    this.initializeTimeoutMs = options.initializeTimeoutMs ?? READY_TIMEOUT_MS
  }

  private isChildAlive(child: ChildProcessWithoutNullStreams | null): child is ChildProcessWithoutNullStreams {
    return Boolean(child && !child.killed && child.exitCode === null && child.signalCode === null)
  }

  private terminateChild(child: ChildProcessWithoutNullStreams | null): void {
    if (!child) return
    try {
      child.stdin.destroy()
    } catch {
      // Ignore stdin teardown errors for an exiting child.
    }
    if (this.isChildAlive(child)) {
      try {
        child.kill()
      } catch {
        // Ignore kill failures if the child exited concurrently.
      }
    }
  }

  async initialize(): Promise<void> {
    while (this.shutdownPromise || this.drainPromise) {
      await (this.shutdownPromise ?? this.drainPromise)
    }
    if (this.isChildAlive(this.child) && !this.initializePromise) return
    if (this.initializePromise) return this.initializePromise
    const startGeneration = this.generation
    const init = this.startAndInitialize(startGeneration).finally(() => {
      if (this.initializePromise === init) this.initializePromise = null
    })
    this.initializePromise = init
    return init
  }

  async listModels(
    input: AgentHarnessProcessRequestParamsByMethod['models/list'] = {},
  ): Promise<AgentHarnessProcessModelsListResult> {
    await this.initialize()
    return await this.request<AgentHarnessProcessModelsListResult>('models/list', input)
  }

  async getSettingsStatus(
    input: AgentHarnessProcessRequestParamsByMethod['settings/status'] = {},
  ): Promise<AgentHarnessProcessSettingsStatusResult> {
    await this.initialize()
    return await this.request<AgentHarnessProcessSettingsStatusResult>('settings/status', input)
  }

  async submitSettings(
    input: AgentHarnessProcessRequestParamsByMethod['settings/submit'],
  ): Promise<AgentHarnessProcessSettingsSubmitResult> {
    await this.initialize()
    return await this.request<AgentHarnessProcessSettingsSubmitResult>('settings/submit', input)
  }

  async clearSettings(
    input: AgentHarnessProcessRequestParamsByMethod['settings/clear'],
  ): Promise<void> {
    await this.initialize()
    await this.request('settings/clear', input)
  }

  async executeSettingsAction(
    input: RuntimeAgentSettingsExecuteInput,
  ): Promise<AgentHarnessProcessSettingsExecuteResult> {
    const { signal, actionId, setupLaneId } = input
    await awaitWithAbort(this.initialize(), signal)
    if (signal?.aborted) throw settingsActionAbortError()

    const operationId = `settings-${this.nextSettingsOperationId++}`
    const execute = this.request<AgentHarnessProcessSettingsExecuteResult>('settings/execute', {
      operationId,
      actionId,
      setupLaneId,
    })
    return await awaitWithAbort(execute, signal, () => {
      void this.request('settings/cancel', { operationId }).catch(() => {})
    })
  }

  async startTurn(
    params: AgentHarnessProcessTurnStartParams,
    sink: RuntimeAgentTurnSink,
  ): Promise<void> {
    await this.initialize()
    return await new Promise<void>((resolve, reject) => {
      this.pendingTurns.set(params.requestId, { sink, resolve, reject })
      this.request('turn/start', params)
        .catch((error) => {
          this.pendingTurns.delete(params.requestId)
          reject(error instanceof Error ? error : new Error(String(error)))
        })
    })
  }

  async steerTurn(params: AgentHarnessProcessRequestParamsByMethod['turn/steer']): Promise<void> {
    await this.initialize()
    await this.request('turn/steer', params)
  }

  async abortTurn(params: AgentHarnessProcessRequestParamsByMethod['turn/abort']): Promise<void> {
    if (!this.isChildAlive(this.child)) return
    await this.request('turn/abort', params).catch(() => {})
  }

  async respondToPlan(
    params: AgentHarnessProcessRequestParamsByMethod['plan/respond'],
  ): Promise<AgentHarnessProcessPlanRespondResult> {
    await this.initialize()
    return await this.request<AgentHarnessProcessPlanRespondResult>('plan/respond', params)
  }

  async respondToPermission(
    params: AgentHarnessProcessRequestParamsByMethod['permission/respond'],
  ): Promise<boolean> {
    await this.initialize()
    const result = await this.request<AgentHarnessProcessPermissionRespondResult>(
      'permission/respond',
      params,
    )
    return result.handled === true
  }

  async shutdown(): Promise<void> {
    this.generation += 1
    if (this.shutdownPromise) {
      await this.shutdownPromise
      return
    }
    const run = (async () => {
      const activeInit = this.initializePromise
      const child = this.child
      if (!this.isChildAlive(child)) {
        this.kill()
        if (activeInit) await activeInit.catch(() => {})
        return
      }
      if (!activeInit) {
        let timer: NodeJS.Timeout | undefined
        await Promise.race([
          this.request('shutdown', undefined).catch(() => {}),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, SHUTDOWN_REPLY_TIMEOUT_MS)
            timer.unref?.()
          }),
        ])
        clearTimeout(timer)
      }
      this.kill()
      if (activeInit) await activeInit.catch(() => {})
    })().finally(() => {
      if (this.shutdownPromise === run) this.shutdownPromise = null
    })
    this.shutdownPromise = run
    await run
  }

  kill(): void {
    this.generation += 1
    this.cancelExitDrain?.()
    this.cancelExitDrain = null
    this.drainPromise = null
    const child = this.child
    this.child = null
    this.terminateChild(child)
    const error = new Error(`External agent harness ${this.descriptor.manifest.id} was stopped.`)
    this.rejectPending(error, error.message)
  }

  private async startAndInitialize(startGeneration: number): Promise<void> {
    const activation = this.descriptor.manifest.activation
    if (activation?.type !== 'external-process') {
      throw new Error(`Harness ${this.descriptor.manifest.id} does not declare external-process activation.`)
    }
    const assertActiveGeneration = () => {
      if (this.generation !== startGeneration) {
        throw new Error(`External agent harness ${this.descriptor.manifest.id} was shut down before initialization completed.`)
      }
    }
    const now = Date.now()
    if (now < this.restartAfter) {
      await new Promise((resolve) => setTimeout(resolve, this.restartAfter - now))
    }
    assertActiveGeneration()
    const mark = firstTurnPhaseTimer('external-harness', { extensionId: this.descriptor.manifest.id })
    const platform = platformActivation(this.descriptor)
    const rawCommand = platform.command ?? activation.command
    let runtime: NodeRuntimeCommand | undefined
    let hostEnv: RadiusHarnessHostEnv = {}
    if (rawCommand === 'radius-agent-harness-worker') {
      const host = runtimeHost()
      runtime = { command: host.nodeExecutable, env: { ELECTRON_RUN_AS_NODE: '1' } }
      hostEnv = { cliEnvironment: radiusCliEnvironment(), userDataPath: host.userDataPath }
    }
    assertActiveGeneration()
    const command = resolveExternalProcessCommand(this.descriptor, activation, runtime, hostEnv)
    mark('command-resolved')
    debugHarnessRuntime('external-harness:spawn', {
      extensionId: this.descriptor.manifest.id,
      provider: this.descriptor.manifest.runtime.provider,
      command: command.command,
      args: command.args,
      cwd: command.cwd,
      packageSource: this.descriptor.packageSource ?? this.descriptor.trustLevel,
    })

    const child = spawn(command.command, command.args, {
      cwd: command.cwd,
      env: command.env,
      stdio: 'pipe',
      windowsHide: true,
    })
    if (this.generation !== startGeneration) {
      this.terminateChild(child)
      assertActiveGeneration()
    }
    this.child = child
    this.stdoutBuffer = ''
    mark('spawned', { childPid: child.pid ?? null })

    // Preserve multi-byte UTF-8 sequences split across pipe read chunks.
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (this.child === child) this.handleStdout(chunk)
    })
    const onStreamError = (error: unknown) => {
      this.handleTerminated(error instanceof Error ? error : new Error(String(error)), child)
    }
    child.stdin.on('error', onStreamError)
    child.stdout.on('error', onStreamError)
    child.stderr.on('error', onStreamError)
    // Buffer complete UTF-8 lines before redaction, dropping oversized lines
    // without ever logging their potentially sensitive prefixes or suffixes.
    readHarnessStderrLines(child.stderr, (line) => {
      if (!line.trim()) return
      // Structured diagnostics (provider stream health, bridge phases) become
      // Sentry breadcrumbs so a stalled-turn event carries them; everything
      // else is logged as before.
      const diagnostic = parseHarnessDiagnosticLine(line)
      if (!diagnostic) {
        console.warn(`[agent-harness:${this.descriptor.manifest.id}] stderr:`, redactHarnessLogText(line))
        return
      }
      // Debug-level diagnostics (one per SSE event) are breadcrumbs only.
      if (diagnostic.level !== 'debug') console.info(`[agent-harness:${this.descriptor.manifest.id}] diagnostic`, diagnostic.category, redactHarnessLogText(diagnostic.message))
      reportHarnessEvent({ type: 'diagnostic', diagnostic, extensionId: this.descriptor.manifest.id })
    }, () => {
      console.warn(`[agent-harness:${this.descriptor.manifest.id}] stderr:`, `Discarded stderr line exceeding ${MAX_HARNESS_STDERR_LINE_BYTES} bytes.`)
    })
    let exitError: Error | null = null
    let exitDrainTimer: NodeJS.Timeout | undefined
    let resolveDrain: (() => void) | null = null
    const cancelDrain = () => {
      if (exitDrainTimer) {
        clearTimeout(exitDrainTimer)
        exitDrainTimer = undefined
      }
      const done = resolveDrain
      resolveDrain = null
      done?.()
    }
    const finishExit = (error: Error) => {
      if (this.cancelExitDrain === cancelDrain) this.cancelExitDrain = null
      cancelDrain()
      this.handleTerminated(error, child)
    }
    child.once('error', (error) => {
      finishExit(error instanceof Error ? error : new Error(String(error)))
    })
    child.once('exit', (code, signal) => {
      const exitDescription = signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`
      if (!this.shutdownPromise && this.child === child && (signal !== null || (code !== null && code !== 0))) {
        reportHarnessEvent({
          type: 'exit', extensionId: this.descriptor.manifest.id,
          provider: this.descriptor.manifest.runtime.provider, code, signal,
        })
      }
      exitError = new Error(`External agent harness ${this.descriptor.manifest.id} exited with ${exitDescription}.`)
      if (this.child !== child) return
      // Exit can precede buffered stdout JSONL frames or stderr diagnostics; wait
      // briefly for stdio close so final replies and turn/end are not dropped.
      const draining = new Promise<void>((resolve) => {
        resolveDrain = resolve
      }).finally(() => {
        if (this.drainPromise === draining) this.drainPromise = null
        if (this.cancelExitDrain === cancelDrain) this.cancelExitDrain = null
      })
      this.cancelExitDrain = cancelDrain
      this.drainPromise = draining
      exitDrainTimer = setTimeout(() => {
        if (exitError) finishExit(exitError)
      }, STDOUT_CLOSE_GRACE_MS)
      exitDrainTimer.unref?.()
    })
    child.once('close', (code, signal) => {
      const exitDescription = signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`
      finishExit(exitError ?? new Error(`External agent harness ${this.descriptor.manifest.id} exited with ${exitDescription}.`))
    })

    const timeout = setTimeout(() => {
      this.handleTerminated(new Error(`Timed out waiting for harness ${this.descriptor.manifest.id} to initialize.`), child)
    }, this.initializeTimeoutMs)
    try {
      await this.request<AgentHarnessProcessInitializeResult>('initialize', {
        extensionId: this.descriptor.manifest.id,
        provider: this.descriptor.manifest.runtime.provider,
        clientInfo: {
          name: 'radius-browser',
          version: '1',
        },
      })
      assertActiveGeneration()
      mark('initialized')
    } finally {
      clearTimeout(timeout)
    }
  }

  private request<Result, Method extends AgentHarnessProcessRequestMethod = AgentHarnessProcessRequestMethod>(
    method: Method,
    params: AgentHarnessProcessRequestParamsByMethod[Method],
  ): Promise<Result> {
    const child = this.child
    if (!this.isChildAlive(child) || !child.stdin.writable) {
      return Promise.reject(new Error(`External agent harness ${this.descriptor.manifest.id} is not running.`))
    }
    const id = this.nextRpcId++
    const message: AgentHarnessProcessRequest<Method> = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params === undefined ? {} : { params }),
    }
    return new Promise<Result>((resolve, reject) => {
      this.pendingRpc.set(id, {
        method,
        resolve: (result) => resolve(result as Result),
        reject,
      })
      try {
        writeJsonLineToWritable(child.stdin, message)
      } catch (error) {
        this.pendingRpc.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private handleStdout(text: string): void {
    this.stdoutBuffer += text
    let newlineIndex = this.stdoutBuffer.indexOf('\n')
    while (newlineIndex >= 0) {
      const line = this.stdoutBuffer.slice(0, newlineIndex).trim()
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1)
      if (line) this.handleLine(line)
      newlineIndex = this.stdoutBuffer.indexOf('\n')
    }
  }

  private handleLine(line: string): void {
    let message: AgentHarnessProcessMessage
    try {
      message = JSON.parse(line) as AgentHarnessProcessMessage
    } catch {
      console.warn(`[agent-harness:${this.descriptor.manifest.id}] stdout:`, redactHarnessLogText(line))
      return
    }

    if ('id' in message && ('result' in message || 'error' in message || !('method' in message))) {
      this.handleResponse(message)
      return
    }
    if ('method' in message && !('id' in message)) {
      this.handleNotification(message)
    }
  }

  private handleResponse(message: AgentHarnessProcessResponse): void {
    const pending = this.pendingRpc.get(message.id)
    if (!pending) return
    this.pendingRpc.delete(message.id)
    if (message.error) {
      pending.reject(rpcError(message.error.message, message.error.code, message.error.data))
      return
    }
    pending.resolve(message.result)
  }

  private handleNotification(message: AgentHarnessProcessNotification): void {
    switch (message.method) {
      case 'turn/steer-ready': {
        this.pendingTurns.get(message.params.requestId)?.sink.readyForSteer?.()
        return
      }
      case 'events/legacy': {
        const pending = this.pendingTurns.get(message.params.requestId)
        pending?.sink.emitEvent(message.params.event as AgentEvent, message.params.modelId)
        return
      }
      case 'events/canonical': {
        const pending = this.pendingTurns.get(message.params.requestId)
        pending?.sink.emitCanonicalEvents?.(
          message.params.events as RuntimeAgentCanonicalEventInput[],
          message.params.modelId,
        )
        return
      }
      case 'conversation/title': {
        const pending = this.pendingTurns.get(message.params.requestId)
        const { requestId: _requestId, ...update } = message.params
        logHarnessTitleDebug('external-manager:title-notification-received', {
          extensionId: this.descriptor.manifest.id,
          provider: this.descriptor.manifest.runtime.provider,
          requestId: message.params.requestId,
          hasPendingTurn: Boolean(pending),
          source: update.source ?? null,
          replacePolicy: update.replacePolicy ?? null,
          titleLength: update.title.length,
          titlePreview: update.title.slice(0, 80),
        })
        pending?.sink.updateConversationTitle?.(update as RuntimeAgentConversationTitleUpdate)
        return
      }
      case 'auth/fallback': {
        const pending = this.pendingTurns.get(message.params.requestId)
        pending?.sink.authFallback(message.params.message)
        return
      }
      case 'turn/end': {
        const pending = this.pendingTurns.get(message.params.requestId)
        if (!pending) return
        this.pendingTurns.delete(message.params.requestId)
        pending.sink.end(message.params.payload as BrowserShellChatEndPayload)
        pending.resolve()
        return
      }
      case 'log': {
        const details = message.params.details ?? {}
        if (message.params.level === 'error') {
          warnHarnessRuntime(`external-harness:${this.descriptor.manifest.id}:${message.params.message}`, details)
        } else {
          debugHarnessRuntime(`external-harness:${this.descriptor.manifest.id}:${message.params.message}`, details)
        }
        return
      }
      case 'health':
        debugHarnessRuntime('external-harness:health', {
          extensionId: this.descriptor.manifest.id,
          provider: this.descriptor.manifest.runtime.provider,
          ...message.params,
        })
        return
    }
  }

  private rejectPending(error: Error, message: string): void {
    for (const [id, pending] of this.pendingRpc) {
      this.pendingRpc.delete(id)
      pending.reject(error)
    }
    for (const [requestId, pending] of this.pendingTurns) {
      this.pendingTurns.delete(requestId)
      pending.sink.end({
        ok: false,
        reason: 'error',
        message,
      })
      pending.reject(error)
    }
  }

  private handleTerminated(error: Error, expectedChild?: ChildProcessWithoutNullStreams): void {
    if (expectedChild && this.child !== expectedChild) return
    this.cancelExitDrain?.()
    this.cancelExitDrain = null
    this.drainPromise = null
    const message = redactHarnessLogText(error.message)
    if (!this.shutdownPromise) {
      this.onProcessError?.(message)
      this.restartAfter = Date.now() + RESTART_BACKOFF_MS
    }
    const activeChild = this.child
    this.child = null
    this.terminateChild(activeChild)
    this.rejectPending(error, message)
  }
}
