import assert from 'node:assert/strict'
import test from 'node:test'

import '../helpers/electron.ts'

const { getPiNodeRuntimeCommand } = await import('../../src/main/lib/pi/pi-cli.ts')
type PiNodeRuntimeDeps = import('../../src/main/lib/pi/pi-cli.ts').PiNodeRuntimeDeps

// Pi's dependencies need Node 22.19 or newer. A developer machine with a new
// Node on PATH never reaches the Electron fallback, which is the path users
// without Node take, so each step is checked here with a fake version probe.

const ELECTRON = '/Applications/Radius.app/Contents/Frameworks/Radius Helper'

function machine(input: {
  env?: NodeJS.ProcessEnv
  isPackaged?: boolean
  versions: Record<string, string | null>
}) {
  const probes: Array<{ command: string; env: NodeJS.ProcessEnv }> = []
  const deps: PiNodeRuntimeDeps = {
    env: () => input.env ?? {},
    isPackaged: () => input.isPackaged ?? false,
    exists: path => path in input.versions,
    electronNodePath: () => ELECTRON,
    nodeVersion: (command, env = {}) => {
      probes.push({ command, env })
      // Electron only answers as Node when told to run as Node.
      if (command === ELECTRON && env.ELECTRON_RUN_AS_NODE !== '1') return null
      return input.versions[command] ?? null
    },
  }
  return { deps, probes }
}

test('an explicit RADIUS_NODE_EXEC_PATH runs Pi when it is new enough', () => {
  const { deps } = machine({
    env: { RADIUS_NODE_EXEC_PATH: '/opt/node24/bin/node' },
    versions: { '/opt/node24/bin/node': '24.1.0', node: '22.19.0' },
  })
  assert.deepEqual(getPiNodeRuntimeCommand(deps), { command: '/opt/node24/bin/node', env: {} })
})

test('a Node older than 22.19 is skipped, even when named explicitly or inherited from pnpm', () => {
  const { deps } = machine({
    env: { RADIUS_NODE_EXEC_PATH: '/opt/node22/bin/node', npm_node_execpath: '/opt/node20/bin/node' },
    versions: { '/opt/node22/bin/node': '22.18.9', '/opt/node20/bin/node': '20.11.0', node: '22.19.0' },
  })
  assert.deepEqual(getPiNodeRuntimeCommand(deps), { command: 'node', env: {} })
})

test('an inherited pnpm Node runs Pi when it is new enough', () => {
  const { deps } = machine({
    env: { npm_node_execpath: '/opt/node23/bin/node' },
    versions: { '/opt/node23/bin/node': 'v23.0.0', node: '22.19.0' },
  })
  assert.deepEqual(getPiNodeRuntimeCommand(deps), { command: '/opt/node23/bin/node', env: {} })
})

test('a packaged app ignores node on PATH and runs Pi on Electron as Node', () => {
  const { deps, probes } = machine({ isPackaged: true, versions: { node: '24.0.0', [ELECTRON]: '22.20.0' } })
  assert.deepEqual(getPiNodeRuntimeCommand(deps), { command: ELECTRON, env: { ELECTRON_RUN_AS_NODE: '1' } })
  assert.deepEqual(probes.map(probe => probe.command), [ELECTRON])
})

test('without a new enough Node anywhere, development falls back to Electron as Node', () => {
  const { deps } = machine({ versions: { node: '22.18.0', [ELECTRON]: '22.20.0' } })
  assert.deepEqual(getPiNodeRuntimeCommand(deps), { command: ELECTRON, env: { ELECTRON_RUN_AS_NODE: '1' } })
})

test('when even Electron is too old, starting Pi fails with how to fix it', () => {
  const { deps } = machine({ versions: { node: null, [ELECTRON]: '20.0.0' } })
  assert.throws(() => getPiNodeRuntimeCommand(deps), /Pi requires Node 22\.19\.0\+.*RADIUS_NODE_EXEC_PATH/s)
})
