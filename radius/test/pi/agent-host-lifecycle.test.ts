import assert from 'node:assert/strict'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'

const radiusRoot = path.resolve(import.meta.dirname, '../..')
const hostEntryPath = path.join(radiusRoot, 'src/main/lib/agent-runtime/host/agent-host-entry.ts')
const hostManagerPath = path.join(radiusRoot, 'src/main/lib/agent-runtime/host/agent-host-manager.ts')
const tsconfigTestPath = path.join(radiusRoot, 'tsconfig.test.json')
const tsxCliPath = path.join(radiusRoot, 'node_modules/tsx/dist/cli.mjs')

type HostMessage = {
  type: string
  requestId?: string
  kind?: string
  processName?: string
  extra?: Record<string, unknown>
  payload?: { ok: boolean; reason: string; message?: string }
  title?: string | null
  error?: string
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitFor<T>(predicate: () => T | null | undefined | false, timeoutMs = 6_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = predicate()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
}

function createFakePiWorkerSource(): string {
  return `
const fs = require('node:fs')
const path = require('node:path')
const readline = require('node:readline')

const logPath = process.env.FAKE_PI_LOG_PATH
fs.appendFileSync(logPath, JSON.stringify({
  type: 'boot',
  pid: process.pid,
  execArgv: process.execArgv,
  argv: process.argv.slice(1),
  sigtrapCountBefore: process.listenerCount('SIGTRAP'),
}) + '\\n')

// Registering SIGTRAP must be intercepted by the injected fatal-signal guard.
process.on('SIGTRAP', () => {})
fs.appendFileSync(logPath, JSON.stringify({
  type: 'after_sigtrap',
  pid: process.pid,
  sigtrapCountAfter: process.listenerCount('SIGTRAP'),
}) + '\\n')

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('close', () => process.exit(0))
rl.on('line', (line) => {
  if (!line.trim()) return
  const cmd = JSON.parse(line)
  if (cmd.type === 'set_model' || cmd.type === 'set_thinking_level') {
    process.stdout.write(JSON.stringify({ id: cmd.id, type: 'response', command: cmd.type, success: true }) + '\\n')
    return
  }
  if (cmd.type === 'prompt') {
    process.stdout.write(JSON.stringify({ id: cmd.id, type: 'response', command: 'prompt', success: true }) + '\\n')
    process.stdout.write(JSON.stringify({ type: 'agent_start' }) + '\\n')
    process.stdout.write(JSON.stringify({
      type: 'agent_end',
      messages: [{ role: 'assistant', content: [{ type: 'text', text: 'pid:' + process.pid }] }],
      willRetry: false,
    }) + '\\n')
    return
  }
})
`
}

function createSpawnedAgentHost(): {
  child: ChildProcessWithoutNullStreams
  messages: HostMessage[]
  send: (message: Record<string, unknown>) => void
  stop: () => Promise<void>
} {
  const child = spawn(process.execPath, [tsxCliPath, '--tsconfig', tsconfigTestPath, hostEntryPath], {
    cwd: radiusRoot,
    env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const messages: HostMessage[] = []
  let buffer = ''
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8')
    let idx = buffer.indexOf('\n')
    while (idx >= 0) {
      const line = buffer.slice(0, idx).trim()
      buffer = buffer.slice(idx + 1)
      if (line) {
        try {
          messages.push(JSON.parse(line) as HostMessage)
        } catch {
          // Ignore non-JSON diagnostic lines.
        }
      }
      idx = buffer.indexOf('\n')
    }
  })

  return {
    child,
    messages,
    send: (message) => {
      child.stdin.write(`${JSON.stringify(message)}\n`)
    },
    stop: async () => {
      try {
        child.stdin.write(`${JSON.stringify({ type: 'reset_idle_pi_sessions' })}\n`)
      } catch {
        // Ignore write error during shutdown.
      }
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve()
          return
        }
        const timer = setTimeout(resolve, 1_000)
        child.once('exit', () => {
          clearTimeout(timer)
          resolve()
        })
        try {
          child.stdin.destroy()
          if (!child.killed && child.exitCode === null) child.kill('SIGTERM')
        } catch {
          clearTimeout(timer)
          resolve()
        }
      })
    },
  }
}

function startPiTurnPayload(args: {
  requestId: string
  chatId: string
  cwd: string
  cliPath: string
  sessionsRoot: string
  logPath: string
  skillPaths: string[]
}): Record<string, unknown> {
  return {
    type: 'start_pi_turn',
    requestId: args.requestId,
    chatId: args.chatId,
    conversationId: args.chatId,
    cwd: args.cwd,
    runId: `run-${args.requestId}`,
    modelId: 'openai-codex/gpt-5.4',
    selectedModel: {
      provider: 'openai-codex',
      modelId: 'gpt-5.4',
      runtimeModelId: 'openai-codex/gpt-5.4',
    },
    runtimeSettings: {
      intelligenceLevel: 'medium',
      speed: 'standard',
      chatMode: 'agent',
      addCoAuthorTrailer: false,
    },
    browserHarness: {},
    prompt: 'hello',
    images: [],
    pi: {
      cliPath: args.cliPath,
      nodeRuntimeCommand: process.execPath,
      extensionPath: path.join(args.sessionsRoot, 'unused-ext.cjs'),
      sessionsRoot: args.sessionsRoot,
      skillPaths: args.skillPaths,
      env: {
        FAKE_PI_LOG_PATH: args.logPath,
      },
    },
  }
}

function loadHostManagerClass(options: {
  hostEntryScriptPath: string
  spawnOverride?: typeof spawn
}): new (opts?: { readyTimeoutMs?: number }) => {
  generatePiTitle: (input: Record<string, unknown>) => Promise<string | null>
  resetIdlePiSessions: () => void
} {
  const source = readFileSync(hostManagerPath, 'utf8')
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText

  const moduleObj: { exports: Record<string, unknown> } = { exports: {} }
  const context = {
    module: moduleObj,
    exports: moduleObj.exports,
    __dirname: path.dirname(options.hostEntryScriptPath),
    process,
    Buffer,
    console,
    setTimeout,
    clearTimeout,
    require: (id: string) => {
      if (id === 'node:child_process') {
        return { spawn: options.spawnOverride ?? spawn }
      }
      if (id === 'node:crypto') return { randomUUID: () => 'steer-1' }
      if (id === 'node:fs') return { existsSync }
      if (id === 'node:path') return path
      if (id === '@main/lib/pi/pi-cli') {
        return {
          getBundledPiCliPath: () => '/fake/pi/cli.js',
          getPiNodeRuntimeCommand: () => ({ command: process.execPath, env: {} }),
          getPiRuntimeEnv: (extra: Record<string, string>) => extra,
          getPiSessionsRoot: () => path.dirname(options.hostEntryScriptPath),
          ensurePiInspectorRuntimeExtension: async () => '/fake/ext.cjs',
        }
      }
      if (id === '@main/features/browser-harness/rpc/browser-harness-runtime') {
        return {
          ensureBrowserHarnessRpcStarted: async () => ({ url: 'http://127.0.0.1:0', token: 'tok' }),
        }
      }
      if (id === '@main/lib/observability/process-health-sentry-adapter') {
        return { captureProcessHealthDiagnostic: () => {} }
      }
      if (id === '@main/lib/skills/skills-service') {
        return {
          loadEnabledSkillPaths: async () => [],
          onSkillsChanged: () => {},
        }
      }
      if (id === '@main/lib/encoding/safe-utf8') {
        return {
          writeJsonLineToWritable: (writable: NodeJS.WritableStream, payload: unknown) => {
            writable.write(`${JSON.stringify(payload)}\n`)
          },
        }
      }
      throw new Error(`Unexpected require from agent-host-manager: ${id}`)
    },
  }

  vm.runInNewContext(transpiled, context)
  return moduleObj.exports.RadiusAgentHostManager as ReturnType<typeof loadHostManagerClass>
}

test('agent-host-entry writes pi-fatal-signal-guard.cjs and injects --require into spawned Pi children', async () => {
  const tempRoot = await mkdtemp(path.join(tmpdir(), 'radius-agent-host-guard-'))
  const sessionsRoot = path.join(tempRoot, 'sessions')
  const fakeCliPath = path.join(tempRoot, 'fake-pi-cli.cjs')
  const logPath = path.join(tempRoot, 'pi-events.jsonl')
  await writeFile(fakeCliPath, createFakePiWorkerSource(), 'utf8')

  const host = createSpawnedAgentHost()
  try {
    await waitFor(() => host.messages.find((m) => m.type === 'ready'))

    host.send(startPiTurnPayload({
      requestId: 'req-guard-1',
      chatId: 'chat-guard',
      cwd: tempRoot,
      cliPath: fakeCliPath,
      sessionsRoot,
      logPath,
      skillPaths: [],
    }))

    const turnEnd = await waitFor(() => host.messages.find((m) => m.type === 'pi_turn_end' && m.requestId === 'req-guard-1'))
    assert.equal(turnEnd.payload?.ok, true)

    const guardPath = path.join(sessionsRoot, 'pi-fatal-signal-guard.cjs')
    assert.equal(existsSync(guardPath), true)
    const guardSource = await readFile(guardPath, 'utf8')
    assert.match(guardSource, /SIGTRAP/)

    const logLines = (await readFile(logPath, 'utf8'))
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as { type: string; execArgv?: string[]; sigtrapCountAfter?: number })
    const bootEntry = logLines.find((entry) => entry.type === 'boot')
    const afterSigtrap = logLines.find((entry) => entry.type === 'after_sigtrap')
    assert.ok(bootEntry)
    assert.ok(bootEntry.execArgv?.includes('--require'))
    assert.ok(bootEntry.execArgv?.some((arg) => arg.endsWith('pi-fatal-signal-guard.cjs')))
    assert.equal(afterSigtrap?.sigtrapCountAfter, 0)

    const diagnostic = await waitFor(() => host.messages.find(
      (m) => m.type === 'host_diagnostic' && m.kind === 'fatal-signal-listener-blocked' && m.processName === 'pi',
    ))
    assert.equal(diagnostic.extra?.signal, 'SIGTRAP')
  } finally {
    await host.stop()
    await waitFor(() => {
      try {
        const lines = readFileSync(logPath, 'utf8').trim().split(/\r?\n/)
        const pids = lines.map((line) => (JSON.parse(line) as { pid?: number }).pid).filter((p): p is number => typeof p === 'number')
        return pids.every((pid) => !isPidAlive(pid))
      } catch {
        return true
      }
    })
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('agent-host-entry preserves the active replacement Pi session across skill resets', async () => {
  const tempRoot = await mkdtemp(path.join(tmpdir(), 'radius-agent-host-reset-'))
  const sessionsRoot = path.join(tempRoot, 'sessions')
  const fakeCliPath = path.join(tempRoot, 'fake-pi-cli.cjs')
  const logPath = path.join(tempRoot, 'pi-events.jsonl')
  await writeFile(fakeCliPath, createFakePiWorkerSource(), 'utf8')

  const host = createSpawnedAgentHost()
  try {
    await waitFor(() => host.messages.find((m) => m.type === 'ready'))

    host.send(startPiTurnPayload({
      requestId: 'req-1',
      chatId: 'chat-reuse',
      cwd: tempRoot,
      cliPath: fakeCliPath,
      sessionsRoot,
      logPath,
      skillPaths: [path.join(tempRoot, 'skill-a')],
    }))
    const end1 = await waitFor(() => host.messages.find((m) => m.type === 'pi_turn_end' && m.requestId === 'req-1'))
    assert.equal(end1.payload?.ok, true)

    // Changing skillPaths calls resetPiSession(existing) and spawns a replacement worker.
    host.send(startPiTurnPayload({
      requestId: 'req-2',
      chatId: 'chat-reuse',
      cwd: tempRoot,
      cliPath: fakeCliPath,
      sessionsRoot,
      logPath,
      skillPaths: [path.join(tempRoot, 'skill-b')],
    }))
    const end2 = await waitFor(() => host.messages.find((m) => m.type === 'pi_turn_end' && m.requestId === 'req-2'))
    assert.equal(end2.payload?.ok, true)

    // Wait briefly for the first child's exit handler to settle, then verify the
    // replacement worker was not evicted and is reused for turn 3.
    await new Promise((resolve) => setTimeout(resolve, 150))

    host.send(startPiTurnPayload({
      requestId: 'req-3',
      chatId: 'chat-reuse',
      cwd: tempRoot,
      cliPath: fakeCliPath,
      sessionsRoot,
      logPath,
      skillPaths: [path.join(tempRoot, 'skill-b')],
    }))
    const end3 = await waitFor(() => host.messages.find((m) => m.type === 'pi_turn_end' && m.requestId === 'req-3'))
    assert.equal(end3.payload?.ok, true)

    const boots = (await readFile(logPath, 'utf8'))
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as { type: string; pid: number })
      .filter((entry) => entry.type === 'boot')
    assert.equal(boots.length, 2)
  } finally {
    await host.stop()
    await waitFor(() => {
      try {
        const lines = readFileSync(logPath, 'utf8').trim().split(/\r?\n/)
        const pids = lines.map((line) => (JSON.parse(line) as { pid?: number }).pid).filter((p): p is number => typeof p === 'number')
        return pids.every((pid) => !isPidAlive(pid))
      } catch {
        return true
      }
    })
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('RadiusAgentHostManager startup timeout kills the hung host and respawns cleanly on retry', async () => {
  const tempRoot = await mkdtemp(path.join(tmpdir(), 'radius-host-manager-timeout-'))
  const entryPath = path.join(tempRoot, 'agent-host.js')
  const countFile = path.join(tempRoot, 'count.txt')
  const hungPidFile = path.join(tempRoot, 'hung.pid')

  mkdirSync(tempRoot, { recursive: true })
  writeFileSync(entryPath, `
const fs = require('node:fs')
const readline = require('node:readline')
let attempt = 0
try { attempt = Number(fs.readFileSync(${JSON.stringify(countFile)}, 'utf8')) } catch {}
attempt += 1
fs.writeFileSync(${JSON.stringify(countFile)}, String(attempt), 'utf8')
if (attempt === 1) {
  fs.writeFileSync(${JSON.stringify(hungPidFile)}, String(process.pid), 'utf8')
  setInterval(() => {}, 1000)
} else {
  process.stdout.write(JSON.stringify({ type: 'ready' }) + '\\n')
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('close', () => process.exit(0))
  rl.on('line', (line) => {
    if (!line.trim()) return
    const msg = JSON.parse(line)
    if (msg.type === 'reset_idle_pi_sessions') {
      process.exit(0)
    }
    if (msg.type === 'generate_pi_title') {
      process.stdout.write(JSON.stringify({
        type: 'pi_title_generated',
        requestId: msg.requestId,
        title: 'Recovered title',
      }) + '\\n')
    }
  })
}
`, 'utf8')

  const RadiusAgentHostManager = loadHostManagerClass({ hostEntryScriptPath: entryPath })
  const manager = new RadiusAgentHostManager({ readyTimeoutMs: 180 })
  try {
    await assert.rejects(
      manager.generatePiTitle({
        requestId: 'title-timeout',
        chatId: 'chat-1',
        cwd: tempRoot,
        selectedModel: { provider: 'openai-codex', modelId: 'gpt-5.4', runtimeModelId: 'openai-codex/gpt-5.4' },
        runtimeSettings: { intelligenceLevel: 'medium', speed: 'standard', chatMode: 'agent', addCoAuthorTrailer: false },
        prompt: 'hello',
      }),
      /Timed out waiting for Radius agent host to start/,
    )

    const hungPid = Number(await waitFor(() => (existsSync(hungPidFile) ? readFileSync(hungPidFile, 'utf8') : null)))
    await waitFor(() => !isPidAlive(hungPid))

    const title = await manager.generatePiTitle({
      requestId: 'title-retry',
      chatId: 'chat-1',
      cwd: tempRoot,
      selectedModel: { provider: 'openai-codex', modelId: 'gpt-5.4', runtimeModelId: 'openai-codex/gpt-5.4' },
      runtimeSettings: { intelligenceLevel: 'medium', speed: 'standard', chatMode: 'agent', addCoAuthorTrailer: false },
      prompt: 'hello',
    })
    assert.equal(title, 'Recovered title')
  } finally {
    manager.resetIdlePiSessions()
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('RadiusAgentHostManager ignores late exits from a timed-out host once a replacement host is active', async () => {
  const tempRoot = await mkdtemp(path.join(tmpdir(), 'radius-host-manager-stale-exit-'))
  const entryPath = path.join(tempRoot, 'agent-host.js')
  const countFile = path.join(tempRoot, 'count.txt')
  mkdirSync(tempRoot, { recursive: true })
  writeFileSync(entryPath, `
const fs = require('node:fs')
const readline = require('node:readline')
let attempt = 0
try { attempt = Number(fs.readFileSync(${JSON.stringify(countFile)}, 'utf8')) } catch {}
attempt += 1
fs.writeFileSync(${JSON.stringify(countFile)}, String(attempt), 'utf8')
if (attempt === 1) {
  setTimeout(() => process.exit(1), 600)
} else {
  process.stdout.write(JSON.stringify({ type: 'ready' }) + '\\n')
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('close', () => process.exit(0))
  rl.on('line', (line) => {
    if (!line.trim()) return
    const msg = JSON.parse(line)
    if (msg.type === 'reset_idle_pi_sessions') {
      process.exit(0)
    }
    if (msg.type === 'generate_pi_title') {
      setTimeout(() => {
        process.stdout.write(JSON.stringify({
          type: 'pi_title_generated',
          requestId: msg.requestId,
          title: 'Healthy host survived stale exit',
        }) + '\\n')
      }, 250)
    }
  })
}
`, 'utf8')

  let spawnCount = 0
  let releaseDelayedExit: (() => void) | null = null
  const spawnWithDelayedOldExit = ((command: string, args: string[], options: unknown) => {
    spawnCount += 1
    const child = spawn(command, args, options as Parameters<typeof spawn>[2])
    if (spawnCount === 1) {
      // Simulate a host whose OS exit notification settles after a replacement
      // host is already active and serving an in-flight request.
      const originalOnce = child.once.bind(child)
      child.once = ((event: string, listener: (...eventArgs: unknown[]) => void) => {
        if (event === 'exit') {
          releaseDelayedExit = () => listener(1, null)
          return child
        }
        return originalOnce(event, listener)
      }) as typeof child.once
    }
    return child
  }) as unknown as typeof spawn

  const RadiusAgentHostManager = loadHostManagerClass({
    hostEntryScriptPath: entryPath,
    spawnOverride: spawnWithDelayedOldExit,
  })
  const manager = new RadiusAgentHostManager({ readyTimeoutMs: 120 })
  try {
    await assert.rejects(
      manager.generatePiTitle({
        requestId: 'title-1',
        chatId: 'chat-1',
        cwd: tempRoot,
        selectedModel: { provider: 'openai-codex', modelId: 'gpt-5.4', runtimeModelId: 'openai-codex/gpt-5.4' },
        runtimeSettings: { intelligenceLevel: 'medium', speed: 'standard', chatMode: 'agent', addCoAuthorTrailer: false },
        prompt: 'hello',
      }),
      /Timed out waiting for Radius agent host to start/,
    )

    const inFlightTitle = manager.generatePiTitle({
      requestId: 'title-2',
      chatId: 'chat-1',
      cwd: tempRoot,
      selectedModel: { provider: 'openai-codex', modelId: 'gpt-5.4', runtimeModelId: 'openai-codex/gpt-5.4' },
      runtimeSettings: { intelligenceLevel: 'medium', speed: 'standard', chatMode: 'agent', addCoAuthorTrailer: false },
      prompt: 'hello',
    })

    // Fire the first child's delayed exit while the second child's request is in flight.
    setTimeout(() => releaseDelayedExit?.(), 60)

    const title = await inFlightTitle
    assert.equal(title, 'Healthy host survived stale exit')
  } finally {
    manager.resetIdlePiSessions()
    await rm(tempRoot, { recursive: true, force: true })
  }
})
