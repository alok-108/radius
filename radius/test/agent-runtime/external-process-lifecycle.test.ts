import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { parseAgentHarnessManifest } from '../../src/main/lib/agent-runtime/extensions/loader.ts'
import { ExternalAgentHarnessProcessManager } from '../../src/main/lib/agent-runtime/extensions/external-process-manager.ts'
import type { AgentHarnessExtensionDescriptor } from '../../src/main/lib/agent-runtime/extensions/plugin-types.ts'

function descriptorFor(scriptPath: string, args: string[] = []): AgentHarnessExtensionDescriptor {
  const manifest = parseAgentHarnessManifest([
    'schemaVersion: 1',
    'id: fake-lifecycle',
    'kind: agent-harness',
    'version: 0.1.0',
    'entry: ./index.js',
    'activation:',
    '  type: external-process',
    `  command: ${JSON.stringify(process.execPath)}`,
    '  args:',
    `    - ${JSON.stringify(scriptPath)}`,
    ...args.map((arg) => `    - ${JSON.stringify(arg)}`),
    '  catalogSource: rpc',
    'runtime:',
    '  provider: fake-lifecycle',
    '  rawAdapter: fake',
    '  label: Fake Lifecycle',
    '',
  ].join('\n'), 'fake-lifecycle-manifest')
  return {
    manifest,
    sourceLabel: 'fake-lifecycle-manifest',
    trustLevel: 'dev',
    activationMode: 'external-process-required',
    packageSource: 'dev',
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitForFile(path: string, timeoutMs = 2_000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const content = await readFile(path, 'utf8')
      if (content.trim()) return content.trim()
    }
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
  throw new Error(`Timed out waiting for ${path}`)
}

async function waitForPidExit(pid: number, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
  throw new Error(`Process ${pid} stayed alive after timeout`)
}

test('initialize timeout kills the hung child and stale exits cannot clobber a replacement child', async () => {
  const root = await mkdtemp(join(tmpdir(), 'radius-harness-timeout-'))
  const pidFile = join(root, 'pids.log')
  const modeFile = join(root, 'mode.txt')
  const scriptPath = join(root, 'harness.mjs')

  await writeFile(modeFile, 'hang')
  await writeFile(scriptPath, `
import { appendFileSync, readFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(pidFile)}, String(process.pid) + '\\n')
const mode = readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim()
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let idx = buffer.indexOf('\\n')
  while (idx >= 0) {
    const line = buffer.slice(0, idx).trim()
    buffer = buffer.slice(idx + 1)
    if (line) {
      const msg = JSON.parse(line)
      if (msg.method === 'initialize') {
        if (mode === 'hang') return
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true, extensionId: 'fake-lifecycle', provider: 'fake-lifecycle', protocolVersion: 1 } }) + '\\n')
      } else if (msg.method === 'models/list') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { provider: 'fake-lifecycle', harnessId: 'fake-lifecycle', label: 'Fake', shortLabel: 'Fake', defaultModel: 'm1', models: [{ id: 'm1', label: 'M1' }] } }) + '\\n')
      } else if (msg.method === 'shutdown') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n')
      }
    }
    idx = buffer.indexOf('\\n')
  }
})
`)

  const manager = new ExternalAgentHarnessProcessManager({
    descriptor: descriptorFor(scriptPath),
    initializeTimeoutMs: 600,
  })

  try {
    await assert.rejects(() => manager.initialize(), /Timed out waiting for harness/)
    const firstPid = Number((await waitForFile(pidFile)).split(/\r?\n/)[0])
    assert.ok(Number.isSafeInteger(firstPid) && firstPid > 0)
    await waitForPidExit(firstPid)

    // Subsequent initialization starts a healthy replacement without interference.
    await writeFile(modeFile, 'normal')
    const catalog = await manager.listModels({})
    assert.equal(catalog?.defaultModel, 'm1')
    await manager.shutdown()
  } finally {
    await manager.shutdown()
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('shutdown during restart backoff aborts initialization without spawning a post-shutdown worker', async () => {
  const root = await mkdtemp(join(tmpdir(), 'radius-harness-backoff-shutdown-'))
  const spawnCountFile = join(root, 'spawns.txt')
  const modeFile = join(root, 'mode.txt')
  const scriptPath = join(root, 'harness.mjs')

  await writeFile(modeFile, 'crash')
  await writeFile(scriptPath, `
import { appendFileSync, readFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(spawnCountFile)}, '1\\n')
if (readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim() === 'crash') process.exit(1)
process.stdin.resume()
`)

  const manager = new ExternalAgentHarnessProcessManager({
    descriptor: descriptorFor(scriptPath),
    initializeTimeoutMs: 500,
  })

  try {
    // First attempt crashes immediately, setting the 750ms restart backoff.
    await assert.rejects(() => manager.initialize(), /exited/)
    await writeFile(modeFile, 'alive')

    // Second initialize enters the backoff wait; shutdown() must cancel it before spawning.
    const pendingInit = manager.initialize()
    await new Promise((resolve) => setTimeout(resolve, 40))
    await manager.shutdown()

    await assert.rejects(() => pendingInit, /shut down before initialization completed/)
    // Wait past the 750ms backoff window to verify no delayed spawn happens.
    await new Promise((resolve) => setTimeout(resolve, 850))
    const spawns = (await readFile(spawnCountFile, 'utf8')).trim().split(/\r?\n/).filter(Boolean)
    assert.equal(spawns.length, 1)
  } finally {
    await manager.shutdown()
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('shutdown while initialize RPC is in-flight terminates the child immediately and allows later restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'radius-harness-inflight-shutdown-'))
  const pidFile = join(root, 'pid.txt')
  const modeFile = join(root, 'mode.txt')
  const scriptPath = join(root, 'harness.mjs')

  await writeFile(modeFile, 'hang')
  await writeFile(scriptPath, `
import { readFileSync, writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
const mode = readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim()
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let idx = buffer.indexOf('\\n')
  while (idx >= 0) {
    const line = buffer.slice(0, idx).trim()
    buffer = buffer.slice(idx + 1)
    if (line) {
      const msg = JSON.parse(line)
      if (msg.method === 'initialize' && mode !== 'hang') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true, extensionId: 'fake-lifecycle', provider: 'fake-lifecycle', protocolVersion: 1 } }) + '\\n')
      } else if (msg.method === 'models/list') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { provider: 'fake-lifecycle', harnessId: 'fake-lifecycle', label: 'Fake', shortLabel: 'Fake', defaultModel: 'restarted', models: [{ id: 'restarted', label: 'Restarted' }] } }) + '\\n')
      } else if (msg.method === 'shutdown') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n')
      }
    }
    idx = buffer.indexOf('\\n')
  }
})
`)

  const manager = new ExternalAgentHarnessProcessManager({
    descriptor: descriptorFor(scriptPath),
    initializeTimeoutMs: 10_000,
  })

  try {
    const startedAt = Date.now()
    const pendingInit = manager.initialize()
    const pid = Number(await waitForFile(pidFile))
    await manager.shutdown()
    await assert.rejects(() => pendingInit, /stopped|exited|shut down/i)
    assert.ok(Date.now() - startedAt < 2_000, 'shutdown should interrupt in-flight initialize promptly')
    await waitForPidExit(pid)

    await writeFile(modeFile, 'normal')
    const catalog = await manager.listModels({})
    assert.equal(catalog?.defaultModel, 'restarted')
  } finally {
    await manager.shutdown()
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('shutdown stops a worker that never answers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'radius-harness-silent-shutdown-'))
  const pidFile = join(root, 'pid.txt')
  const scriptPath = join(root, 'harness.mjs')
  await writeFile(scriptPath, `
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line)
  if (method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { ok: true, extensionId: 'fake-lifecycle', provider: 'fake-lifecycle', protocolVersion: 1 } }))
})
setInterval(() => {}, 1000)
`)
  const manager = new ExternalAgentHarnessProcessManager({ descriptor: descriptorFor(scriptPath) })
  try {
    await manager.initialize()
    await manager.shutdown()
    await waitForPidExit(Number(await readFile(pidFile, 'utf8')))
  } finally {
    manager.kill()
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('stdout JSONL preserves multi-byte UTF-8 characters split across chunks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'radius-harness-utf8-'))
  const scriptPath = join(root, 'harness.mjs')
  const expectedLabel = '🚀 café 日本語 😀'
  await writeFile(scriptPath, `
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let idx = buffer.indexOf('\\n')
  while (idx >= 0) {
    const line = buffer.slice(0, idx).trim()
    buffer = buffer.slice(idx + 1)
    if (line) {
      const msg = JSON.parse(line)
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true, extensionId: 'fake-lifecycle', provider: 'fake-lifecycle', protocolVersion: 1 } }) + '\\n')
      } else if (msg.method === 'models/list') {
        const payload = Buffer.from(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            provider: 'fake-lifecycle',
            harnessId: 'fake-lifecycle',
            label: ${JSON.stringify(expectedLabel)},
            shortLabel: 'Fake',
            defaultModel: 'm1',
            models: [{ id: 'm1', label: ${JSON.stringify(expectedLabel)} }],
          },
        }) + '\\n', 'utf8')
        const splitAt = payload.indexOf(Buffer.from('🚀', 'utf8')) + 2
        const splitSecond = payload.indexOf(Buffer.from('😀', 'utf8')) + 1
        process.stdout.write(payload.subarray(0, splitAt))
        setTimeout(() => {
          process.stdout.write(payload.subarray(splitAt, splitSecond))
          setTimeout(() => process.stdout.write(payload.subarray(splitSecond)), 15)
        }, 15)
      }
    }
    idx = buffer.indexOf('\\n')
  }
})
`)
  const manager = new ExternalAgentHarnessProcessManager({ descriptor: descriptorFor(scriptPath) })
  try {
    const catalog = await manager.listModels({})
    assert.equal(catalog?.label, expectedLabel)
    assert.equal(catalog?.models[0]?.label, expectedLabel)
  } finally {
    await manager.shutdown()
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('stdin stream error when worker closes its pipe rejects pending request without crashing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'radius-harness-epipe-'))
  const scriptPath = join(root, 'harness.mjs')
  await writeFile(scriptPath, `
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let idx = buffer.indexOf('\\n')
  while (idx >= 0) {
    const line = buffer.slice(0, idx).trim()
    buffer = buffer.slice(idx + 1)
    if (line) {
      const msg = JSON.parse(line)
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true, extensionId: 'fake-lifecycle', provider: 'fake-lifecycle', protocolVersion: 1 } }) + '\\n')
      } else if (msg.method === 'settings/clear') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n')
        process.stdin.destroy()
      }
    }
    idx = buffer.indexOf('\\n')
  }
})
const keepAlive = setInterval(() => {}, 1000)
setTimeout(() => clearInterval(keepAlive), 500)
`)
  const manager = new ExternalAgentHarnessProcessManager({ descriptor: descriptorFor(scriptPath) })
  try {
    await manager.initialize()
    await manager.clearSettings({ setupLaneId: 'fake-api-key' })
    await new Promise((resolve) => setTimeout(resolve, 40))
    await assert.rejects(() => manager.listModels({}), /exited|stopped|not running|EPIPE|destroyed/i)
  } finally {
    await manager.shutdown()
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('final stdout turn/end is processed before exit terminates the turn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'radius-harness-exit-drain-'))
  const scriptPath = join(root, 'harness.mjs')
  await writeFile(scriptPath, `
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let idx = buffer.indexOf('\\n')
  while (idx >= 0) {
    const line = buffer.slice(0, idx).trim()
    buffer = buffer.slice(idx + 1)
    if (line) {
      const msg = JSON.parse(line)
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true, extensionId: 'fake-lifecycle', provider: 'fake-lifecycle', protocolVersion: 1 } }) + '\\n')
      } else if (msg.method === 'turn/start') {
        process.stdout.write(
          JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n' +
          JSON.stringify({ jsonrpc: '2.0', method: 'turn/end', params: { requestId: msg.params.requestId, payload: { ok: true, reason: 'completed' } } }) + '\\n'
        )
        process.exit(0)
      }
    }
    idx = buffer.indexOf('\\n')
  }
})
`)
  const manager = new ExternalAgentHarnessProcessManager({ descriptor: descriptorFor(scriptPath) })
  const endPayloads: Array<{ ok: boolean; reason?: string }> = []
  try {
    await manager.startTurn({
      requestId: 'req-drain-1',
      chatId: 'chat-1',
      cwd: root,
      request: {
        requestId: 'req-drain-1',
        conversationId: 'conv-1',
        sessionId: 'chat-1',
        context: {
          identity: { scopeId: 's1', sessionId: 'chat-1', persistenceRootPath: root },
          runtime: { provider: 'fake-lifecycle', model: 'm1' },
        },
        request: { model: 'm1', messages: [] },
      },
    } as never, {
      emitEvent: () => {},
      authFallback: () => {},
      end: (payload) => { endPayloads.push(payload) },
    })
    assert.deepEqual(endPayloads, [{ ok: true, reason: 'completed' }])
  } finally {
    await manager.shutdown()
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('graceful shutdown deduplicates shutdown RPCs and queues concurrent callers for the fresh worker', async () => {
  const root = await mkdtemp(join(tmpdir(), 'radius-harness-shutdown-queue-'))
  const logFile = join(root, 'rpc.log')
  const countFile = join(root, 'spawn-count.txt')
  const scriptPath = join(root, 'harness.mjs')
  await writeFile(scriptPath, `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
const prev = existsSync(${JSON.stringify(countFile)}) ? Number(readFileSync(${JSON.stringify(countFile)}, 'utf8').trim()) : 0
const gen = prev + 1
writeFileSync(${JSON.stringify(countFile)}, String(gen))
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let idx = buffer.indexOf('\\n')
  while (idx >= 0) {
    const line = buffer.slice(0, idx).trim()
    buffer = buffer.slice(idx + 1)
    if (line) {
      const msg = JSON.parse(line)
      appendFileSync(${JSON.stringify(logFile)}, gen + ':' + msg.method + '\\n')
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true, extensionId: 'fake-lifecycle', provider: 'fake-lifecycle', protocolVersion: 1 } }) + '\\n')
      } else if (msg.method === 'shutdown') {
        setTimeout(() => {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n')
          process.exit(0)
        }, 180)
      } else if (msg.method === 'models/list') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { provider: 'fake-lifecycle', harnessId: 'fake-lifecycle', label: 'Fake', shortLabel: 'Fake', defaultModel: 'gen-' + gen, models: [{ id: 'gen-' + gen, label: 'Gen ' + gen }] } }) + '\\n')
      }
    }
    idx = buffer.indexOf('\\n')
  }
})
`)
  const manager = new ExternalAgentHarnessProcessManager({ descriptor: descriptorFor(scriptPath) })
  try {
    await manager.initialize()
    const shutdownOne = manager.shutdown()
    const shutdownTwo = manager.shutdown()
    await new Promise((resolve) => setTimeout(resolve, 35))
    const catalogPromise = manager.listModels({})

    await Promise.all([shutdownOne, shutdownTwo])
    const catalog = await catalogPromise
    assert.equal(catalog?.defaultModel, 'gen-2')

    const entries = (await readFile(logFile, 'utf8')).trim().split(/\r?\n/)
    assert.deepEqual(entries, ['1:initialize', '1:shutdown', '2:initialize', '2:models/list'])
  } finally {
    await manager.shutdown()
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})
