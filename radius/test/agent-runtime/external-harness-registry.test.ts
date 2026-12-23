import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { BUNDLED_AGENT_HARNESS_EXTENSIONS } from '../../src/main/extensions/agent-harnesses/bundled.ts'
import { AgentHarnessRegistryService } from '../../src/main/lib/agent-runtime/extensions/service.ts'

async function writeInstalledHarness(root: string, options: {
  id: string
  provider: string
  hash?: string
  platform?: string
  arch?: string
}): Promise<string> {
  const extensionRoot = join(root, options.id)
  const binRelativePath = join('bin', `${process.platform}-${process.arch}`, 'fake-harness.js')
  const binPath = join(extensionRoot, binRelativePath)
  const source = '#!/usr/bin/env node\nprocess.stdin.resume()\n'
  const hash = options.hash ?? createHash('sha256').update(source).digest('hex')
  await mkdir(join(extensionRoot, 'bin', `${process.platform}-${process.arch}`), { recursive: true })
  await writeFile(binPath, source, { mode: 0o755 })
  await chmod(binPath, 0o755)
  await writeFile(join(extensionRoot, 'manifest.yaml'), [
    'schemaVersion: 1',
    `id: ${options.id}`,
    'kind: agent-harness',
    'version: 0.1.0',
    'entry: ./index.js',
    'activation:',
    '  type: external-process',
    `  command: ${JSON.stringify(binRelativePath)}`,
    '  catalogSource: manifest',
    'runtime:',
    `  provider: ${options.provider}`,
    '  rawAdapter: fake',
    '  label: Fake Harness',
    '  harness: Fake Agent',
    'platforms:',
    `  - platform: ${options.platform ?? process.platform}`,
    `    arch: ${options.arch ?? process.arch}`,
    `    command: ${JSON.stringify(binRelativePath)}`,
    `    sha256: ${JSON.stringify(hash)}`,
    'runtimeCatalog:',
    '  label: Fake Harness',
    '  shortLabel: Fake',
    '  defaultModel: fake-model',
    '  models:',
    '    - id: fake-model',
    '      label: Fake Model',
    '',
  ].join('\n'))
  return extensionRoot
}

test('installed signed harness registers from ~/.radius/extensions layout', async () => {
  const root = await mkdtemp(join(tmpdir(), 'radius-harness-registry-'))
  await writeInstalledHarness(root, { id: 'fake', provider: 'fake-provider' })

  const service = new AgentHarnessRegistryService({
    bundledDefinitions: [],
    extensionRoot: root,
    env: {},
  })

  assert.equal(service.getByProvider('fake-provider')?.id, 'fake')
  assert.equal(service.listStatuses().find((status) => status.id === 'fake')?.state, 'ready')
  assert.equal(service.listRuntimeCatalogs()['fake-provider']?.defaultModel, 'fake-model')
})

test('installed harness with invalid hash remains visible but unavailable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'radius-harness-invalid-'))
  await writeInstalledHarness(root, { id: 'fake-invalid', provider: 'fake-invalid-provider', hash: 'f'.repeat(64) })

  const service = new AgentHarnessRegistryService({
    bundledDefinitions: [],
    extensionRoot: root,
    env: {},
  })

  const status = service.listStatuses().find((entry) => entry.id === 'fake-invalid')
  assert.equal(status?.state, 'invalid')
  assert.equal(service.getByProvider('fake-invalid-provider'), null)
  assert.equal(service.listRuntimeCatalogs()['fake-invalid-provider']?.models[0]?.disabled, true)
})

test('installed harness cannot override bundled provider ids', async () => {
  const root = await mkdtemp(join(tmpdir(), 'radius-harness-conflict-'))
  await writeInstalledHarness(root, { id: 'codex-copy', provider: 'codex-bridge' })

  const service = new AgentHarnessRegistryService({
    bundledDefinitions: BUNDLED_AGENT_HARNESS_EXTENSIONS,
    extensionRoot: root,
    env: {},
  })

  assert.equal(service.getByProvider('codex-bridge')?.id, 'codex')
  const conflict = service.listStatuses().find((entry) => entry.id === 'codex-copy')
  assert.equal(conflict?.state, 'conflict')
})

test('unsupported platform installed harness appears unavailable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'radius-harness-platform-'))
  await writeInstalledHarness(root, {
    id: 'fake-platform',
    provider: 'fake-platform-provider',
    platform: 'unsupported-radius-os',
    arch: 'unsupported-radius-arch',
  })

  const service = new AgentHarnessRegistryService({
    bundledDefinitions: [],
    extensionRoot: root,
    env: {},
  })

  const status = service.listStatuses().find((entry) => entry.id === 'fake-platform')
  assert.equal(status?.state, 'unsupported-platform')
  assert.equal(service.getByProvider('fake-platform-provider'), null)
  assert.equal(service.listRuntimeCatalogs()['fake-platform-provider']?.models[0]?.label, 'Harness unavailable')
})

test('installed harness enable and disable toggles registry availability', async () => {
  const root = await mkdtemp(join(tmpdir(), 'radius-harness-disabled-'))
  await writeInstalledHarness(root, { id: 'fake-toggle', provider: 'fake-toggle-provider' })

  const service = new AgentHarnessRegistryService({
    bundledDefinitions: [],
    extensionRoot: root,
    env: {},
  })
  assert.equal(service.getByProvider('fake-toggle-provider')?.id, 'fake-toggle')

  service.setEnabled('fake-toggle', false)
  assert.equal(service.listStatuses().find((entry) => entry.id === 'fake-toggle')?.state, 'disabled')
  assert.equal(service.getByProvider('fake-toggle-provider'), null)

  service.setEnabled('fake-toggle', true)
  assert.equal(service.listStatuses().find((entry) => entry.id === 'fake-toggle')?.state, 'ready')
  assert.equal(service.getByProvider('fake-toggle-provider')?.id, 'fake-toggle')
})

test('ready installed harness settings rows come from config.toml', async () => {
  const root = await mkdtemp(join(tmpdir(), 'radius-harness-config-'))
  const extensionRoot = await writeInstalledHarness(root, { id: 'fake-config', provider: 'fake-config-provider' })
  await writeFile(join(extensionRoot, 'config.toml'), [
    'schemaVersion = 1',
    'id = "fake-config"',
    'label = "Configured Fake"',
    'logo = "sparkles"',
    'runtimeProvider = "fake-config-provider"',
    'models = ["Fake Model"]',
    'settings = ["Custom setting"]',
    'capabilities = ["Custom capability"]',
    '',
    '[[setupLanes]]',
    'id = "custom"',
    'label = "Custom setup"',
    'credentialType = "none"',
    'configTarget = "agent-directory"',
    '',
  ].join('\n'))

  const service = new AgentHarnessRegistryService({
    bundledDefinitions: [],
    extensionRoot: root,
    env: {},
  })

  const sources = service.listSettingsConfigSources()
  const installedSource = sources.find((source) => source.sourceLabel === join(extensionRoot, 'config.toml'))
  assert.ok(installedSource)
  assert.match(installedSource.toml, /Configured Fake/)
})

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitForPidExit(pid: number, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`Worker pid ${pid} did not exit within ${timeoutMs}ms`)
}

test('process-error updates only the failing harness status and ignores stale replaced workers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'radius-harness-refresh-error-'))
  const workerScript = join(root, 'worker.mjs')
  const modeFile = join(root, 'mode.txt')
  const pidLog = join(root, 'pids.log')
  await writeFile(modeFile, 'crash-on-shutdown')
  await writeFile(workerScript, `
import { appendFileSync, readFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(pidLog)}, String(process.pid) + '\\n')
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
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true, extensionId: 'fake-primary', provider: 'codex-bridge', protocolVersion: 1 } }) + '\\n')
      } else if (msg.method === 'models/list') {
        if (mode === 'crash-on-models') {
          process.exit(1)
        }
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { provider: 'codex-bridge', harnessId: 'fake-primary', label: 'Fake Primary', shortLabel: 'Fake', defaultModel: 'm1', models: [{ id: 'm1', label: 'M1' }] } }) + '\\n')
      } else if (msg.method === 'shutdown') {
        if (mode === 'crash-on-shutdown') process.exit(1)
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n')
        process.exit(0)
      }
    }
    idx = buffer.indexOf('\\n')
  }
})
`)

  // Conflicting installed harness sharing the same provider must stay 'conflict'.
  await writeInstalledHarness(root, { id: 'fake-conflict', provider: 'codex-bridge' })

  const service = new AgentHarnessRegistryService({
    bundledDefinitions: [{
      manifestYaml: [
        'schemaVersion: 1',
        'id: fake-primary',
        'kind: agent-harness',
        'version: 0.1.0',
        'entry: ./index.js',
        'activation:',
        '  type: external-process',
        `  command: ${JSON.stringify(process.execPath)}`,
        '  args:',
        `    - ${JSON.stringify(workerScript)}`,
        '  catalogSource: rpc',
        'runtime:',
        '  provider: codex-bridge',
        '  rawAdapter: codex',
        '  label: Fake Primary',
        '',
      ].join('\n'),
      sourceLabel: 'fake-primary-bundled',
    }],
    extensionRoot: root,
    env: {},
  })

  try {
    // 1. Spawn the first worker, then refresh(): old worker shuts down (and crashes 1 on shutdown),
    // yet must not mark the new healthy replacement as process-error.
    const firstFetch = service.getByProvider('codex-bridge')?.models?.fetch
    assert.ok(firstFetch)
    const firstCatalog = await firstFetch({})
    assert.equal(firstCatalog?.defaultModel, 'm1')
    const firstPid = Number((await readFile(pidLog, 'utf8')).trim().split(/\r?\n/)[0])
    assert.ok(firstPid > 0)

    await writeFile(modeFile, 'crash-on-models')
    service.refresh()
    await waitForPidExit(firstPid)

    assert.equal(service.getByProvider('codex-bridge')?.id, 'fake-primary')
    assert.equal(service.listStatuses().find((entry) => entry.id === 'fake-primary')?.state, 'ready')
    assert.equal(service.listStatuses().find((entry) => entry.id === 'fake-conflict')?.state, 'conflict')

    // 2. When the current worker actually errors, only fake-primary becomes process-error;
    // fake-conflict keeps its own 'conflict' status.
    const currentFetch = service.getByProvider('codex-bridge')?.models?.fetch
    assert.ok(currentFetch)
    await assert.rejects(() => currentFetch({}), /exited/)
    assert.equal(service.listStatuses().find((entry) => entry.id === 'fake-primary')?.state, 'process-error')
    assert.equal(service.listStatuses().find((entry) => entry.id === 'fake-conflict')?.state, 'conflict')
  } finally {
    await service.shutdownExternalProcesses()
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})
