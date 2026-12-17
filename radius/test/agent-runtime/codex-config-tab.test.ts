import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { agentHarnessManifestYaml } from '../../src/main/extensions/agent-harnesses/codex/manifest.generated.ts'
import { ExternalAgentHarnessProcessManager } from '../../src/main/lib/agent-runtime/extensions/external-process-manager.ts'
import { parseAgentHarnessManifest } from '../../src/main/lib/agent-runtime/extensions/loader.ts'
import { openFileInRadiusTab } from '../../src/main/lib/agent-runtime/open-path.ts'

test('Codex worker returns CLI and isolated config paths over RPC for the host to open', { timeout: 20_000 }, async (context) => {
  const rootPath = await mkdtemp(join(tmpdir(), 'radius-codex-config-tab-'))
  const userHomePath = join(rootPath, 'Codex home #1')
  const previousEnv = process.env
  process.env = {
    ...previousEnv,
    BROWSER_SHELL_USER_CODEX_HOME: userHomePath,
    BROWSER_SHELL_RADIUS_CODEX_HOME: join(rootPath, 'radius-codex'),
  }
  const manifest = parseAgentHarnessManifest(agentHarnessManifestYaml, 'codex-config-tab-test')
  manifest.activation = {
    type: 'external-process',
    command: process.execPath,
    args: [
      fileURLToPath(import.meta.resolve('tsx/cli')),
      '--tsconfig', fileURLToPath(new URL('../../tsconfig.test.json', import.meta.url)),
      fileURLToPath(new URL('../../src/main/lib/agent-runtime/extensions/agent-harness-worker.ts', import.meta.url)),
      '--provider', 'codex-bridge',
      '--extension-id', 'codex',
    ],
    envAllowlist: ['BROWSER_SHELL_USER_CODEX_HOME', 'BROWSER_SHELL_RADIUS_CODEX_HOME'],
  }
  const manager = new ExternalAgentHarnessProcessManager({
    descriptor: {
      manifest,
      sourceLabel: 'codex-config-tab-test',
      trustLevel: 'dev',
      activationMode: 'external-process-required',
      packageSource: 'dev',
    },
  })
  context.after(async () => {
    try {
      await manager.shutdown()
    } finally {
      process.env = previousEnv
      await rm(rootPath, { recursive: true, force: true })
    }
  })

  const configPath = join(userHomePath, 'config.toml')
  const isolatedConfigPath = join(rootPath, 'radius-codex', 'api-key', 'config.toml')
  const existingConfig = 'model = "configured-model"\n'
  await mkdir(userHomePath, { recursive: true })
  await writeFile(configPath, existingConfig)

  const openedUrls: string[] = []
  for (const action of [
    { actionId: 'codex.openConfig' },
    { actionId: 'codex.openActiveConfig', setupLaneId: 'codex-cli' },
    { actionId: 'codex.openActiveConfig', setupLaneId: 'codex-api-key' },
    { actionId: 'codex.openIsolatedConfig', setupLaneId: 'codex-api-key' },
  ]) {
    const result = await manager.executeSettingsAction(action)
    assert.ok(result?.openFilePath)
    await openFileInRadiusTab(result.openFilePath, (url) => {
      openedUrls.push(url)
    })
  }

  assert.deepEqual(openedUrls, [
    pathToFileURL(configPath).href,
    pathToFileURL(configPath).href,
    pathToFileURL(isolatedConfigPath).href,
    pathToFileURL(isolatedConfigPath).href,
  ])
  assert.equal(await readFile(configPath, 'utf8'), existingConfig)
  assert.equal((await readFile(isolatedConfigPath, 'utf8')).split('\n')[0], '# Codex configuration')
})
