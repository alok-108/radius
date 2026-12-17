import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { agentHarnessManifestYaml } from '../../src/main/extensions/agent-harnesses/cursor/manifest.generated.ts'
import { ExternalAgentHarnessProcessManager } from '../../src/main/lib/agent-runtime/extensions/external-process-manager.ts'
import { parseAgentHarnessManifest } from '../../src/main/lib/agent-runtime/extensions/loader.ts'

// A steer the harness cannot deliver must come back as an error from the
// worker process. If the worker answered "ok", the chat turn service would
// count the message as delivered and it would be lost; on an error it sends
// the message again as the next turn. Cursor has no steer API, so its worker
// is the real case.

test('the harness worker answers a steer its harness cannot deliver with an error', { timeout: 20_000 }, async (context) => {
  const manifest = parseAgentHarnessManifest(agentHarnessManifestYaml, 'harness-worker-steer-test')
  manifest.activation = {
    type: 'external-process',
    command: process.execPath,
    args: [
      fileURLToPath(import.meta.resolve('tsx/cli')),
      '--tsconfig', fileURLToPath(new URL('../../tsconfig.test.json', import.meta.url)),
      // The worker's imports reach the electron package; the stand-in keeps it
      // from installing a binary, which Linux CI does not have.
      '--import', fileURLToPath(new URL('../helpers/electron.ts', import.meta.url)),
      fileURLToPath(new URL('../../src/main/lib/agent-runtime/extensions/agent-harness-worker.ts', import.meta.url)),
      '--provider', 'cursor',
      '--extension-id', 'cursor',
    ],
    envAllowlist: [],
  }
  const manager = new ExternalAgentHarnessProcessManager({
    descriptor: {
      manifest,
      sourceLabel: 'harness-worker-steer-test',
      trustLevel: 'dev',
      activationMode: 'external-process-required',
      packageSource: 'dev',
    },
  })
  context.after(() => manager.shutdown())

  await assert.rejects(
    manager.steerTurn({ requestId: 'request-1', message: 'also do this' }),
    /does not support steering/,
  )
})
