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
