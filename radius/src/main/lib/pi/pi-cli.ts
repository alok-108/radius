// Pi CLI integration helpers: locate the bundled Pi binary, the Node runtime to spawn it
// with, and the on-disk path to the runtime extension Pi loads. The runtime extension
// itself (formerly an inline `String.raw` template in this file, ~1,635 lines) lives at
// `runtime-extension/` as a TypeScript source tree and is bundled to a CommonJS file at
// build time by `scripts/build-pi-runtime-extension.cjs`.

import { app } from 'electron'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'

import { getBrowserShellGitEnv, getEnhancedPath } from '@main/lib/process-env'
import { radiusCliEnvironment } from '@main/features/cli/radius-cli-paths'
import { radiusPiSessionsRoot } from '../persistence/radius-browser-state.ts'
import {
  getPiAgentDir,
  getPiAzureOpenAIDeploymentNameMap,
  getPiModelsPath,
  migrateLegacyPiAgentConfigIfNeeded,
} from './pi-auth'

const PI_CLI_RELATIVE_PATH = path.join(
  'node_modules',
  '@earendil-works',
  'pi-coding-agent',
  'dist',
  'cli.js',
)

// The Pi runtime extension is a CommonJS bundle produced by
// `scripts/build-pi-runtime-extension.cjs` from the TypeScript source tree under
// `src/main/lib/pi/runtime-extension/`. Pi loads the file via `createRequire(...).require()`
// in a child Node process, so it must be a real on-disk `.cjs` with
// `module.exports = function inspectorRuntimeSettings(pi) { ... }`. We do not regenerate the
// file at runtime — the build pipeline writes it next to `main.js` and we only resolve its
// path here.
const PI_INSPECTOR_RUNTIME_EXTENSION_FILENAME = 'pi-inspector-runtime-extension.cjs'
// Pi's current dependency tree includes undici 8.x, whose published engine range is
// Node >=22.19.0. If pnpm launched Radius under an older `npm_node_execpath`, the Pi
// provider process exits during startup before `set_model` can respond.
const MINIMUM_PI_NODE_RUNTIME_VERSION = '22.19.0'

export const PI_CODING_AGENT_VERSION = '0.79.1'

function unique<T>(items: T[]): T[] {
  return Array.from(new Set(items))
}

function getCandidateRoots(): string[] {
  const roots: string[] = []

  try {
    roots.push(app.getAppPath())
  } catch {
    // `app` can be unavailable in narrow unit-test contexts.
  }

  roots.push(process.cwd())

  let current = __dirname
  for (let i = 0; i < 8; i += 1) {
    roots.push(current)
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }

  if (app.isPackaged) {
    const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
    if (resourcesPath) {
      roots.push(resourcesPath)
      roots.push(path.join(resourcesPath, 'app.asar.unpacked'))
    }
  }

  return unique(
    roots
      .filter(Boolean)
      .map((root) => root.replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`)),
  )
}

function parseNodeVersion(version: string): [number, number, number] | null {
  const match = version.trim().match(/^v?(\d+)\.(\d+)\.(\d+)/)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function isNodeVersionAtLeast(version: string, minimum: string): boolean {
  const parsed = parseNodeVersion(version)
  const parsedMinimum = parseNodeVersion(minimum)
  if (!parsed || !parsedMinimum) return false

  for (let index = 0; index < parsed.length; index += 1) {
    if (parsed[index] > parsedMinimum[index]) return true
    if (parsed[index] < parsedMinimum[index]) return false
  }
  return true
}

function getNodeRuntimeVersion(command: string, env: NodeJS.ProcessEnv = {}): string | null {
  try {
    const result = spawnSync(command, ['-p', 'process.versions.node'], {
      encoding: 'utf8',
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 1500,
    })
    if (result.error || result.status !== 0) return null
    return result.stdout.trim().split(/\s+/)[0] || null
  } catch {
    return null
  }
}

function warnIncompatiblePiNodeRuntime(label: string, command: string, version: string | null): void {
  const reason = version ? `Node ${version}` : 'an unknown Node version'
  console.warn(
    `[browser-shell:pi] skipping ${label} (${command}) for Pi because it resolved to ${reason}; ` +
      `Pi requires Node ${MINIMUM_PI_NODE_RUNTIME_VERSION}+ in this dependency tree.`,
  )
}

function isCompatiblePiNodeRuntime(
  deps: PiNodeRuntimeDeps,
  label: string,
  command: string,
  env: NodeJS.ProcessEnv = {},
): boolean {
  const version = deps.nodeVersion(command, env)
  if (version && isNodeVersionAtLeast(version, MINIMUM_PI_NODE_RUNTIME_VERSION)) return true
  warnIncompatiblePiNodeRuntime(label, command, version)
  return false
}

function getCompatibleEnvExecutable(deps: PiNodeRuntimeDeps, ...names: string[]): string | null {
  for (const name of names) {
    const value = deps.env()[name]?.trim()
    if (!value || !deps.exists(value)) continue
    if (isCompatiblePiNodeRuntime(deps, name, value)) return value
  }
  return null
}

function getElectronNodeFallback(): string {
  const helperExecPath = (process as NodeJS.Process & { helperExecPath?: string }).helperExecPath
  if (process.platform === 'darwin' && helperExecPath && existsSync(helperExecPath)) {
    return helperExecPath
  }
  return process.execPath
}

const defaultPiNodeRuntimeDeps = {
  env: (): NodeJS.ProcessEnv => process.env,
  isPackaged: (): boolean => app.isPackaged,
  nodeVersion: getNodeRuntimeVersion,
  exists: existsSync as (path: string) => boolean,
  electronNodePath: getElectronNodeFallback,
}
export type PiNodeRuntimeDeps = typeof defaultPiNodeRuntimeDeps

/**
 * The Node that runs Pi: an explicit or inherited Node if it is new enough,
 * then `node` on PATH in development, then Electron itself run as Node.
 */
export function getPiNodeRuntimeCommand(
  deps: PiNodeRuntimeDeps = defaultPiNodeRuntimeDeps,
): { command: string; env: NodeJS.ProcessEnv } {
  const explicitEnvNode = getCompatibleEnvExecutable(
    deps,
    'RADIUS_NODE_EXEC_PATH',
    'INSPECTOR_NODE_EXEC_PATH',
  )
  if (explicitEnvNode) return { command: explicitEnvNode, env: {} }

  const inheritedEnvNode = getCompatibleEnvExecutable(deps, 'npm_node_execpath', 'NODE')
  if (inheritedEnvNode) return { command: inheritedEnvNode, env: {} }

  if (!deps.isPackaged() && isCompatiblePiNodeRuntime(deps, 'PATH node', 'node')) {
    return { command: 'node', env: {} }
  }

  const electronNode = {
    command: deps.electronNodePath(),
    env: {
      ELECTRON_RUN_AS_NODE: '1',
    },
  }
  if (isCompatiblePiNodeRuntime(deps, 'Electron Node runtime', electronNode.command, electronNode.env)) {
    return electronNode
  }

  throw new Error(
    `Pi requires Node ${MINIMUM_PI_NODE_RUNTIME_VERSION}+ to start the inference provider. ` +
      'Set RADIUS_NODE_EXEC_PATH to a compatible Node executable or upgrade the Node runtime used to launch Radius.',
  )
}

export function getBundledPiCliPath(): string | null {
  const candidates: string[] = []

  for (const root of getCandidateRoots()) {
    candidates.push(path.join(root, PI_CLI_RELATIVE_PATH))
    candidates.push(path.join(root, 'radius', PI_CLI_RELATIVE_PATH))
  }

  for (const candidate of unique(candidates)) {
    if (existsSync(candidate)) return candidate
  }

  return null
}

export function getPiSessionsRoot(): string {
  return radiusPiSessionsRoot()
}

// Resolve the on-disk path to the bundled Pi runtime extension. The bundle lives in a
// sibling output directory (`out/pi/`) rather than inside `out/main/` — electron-vite
// wipes `out/main/` whenever it rebuilds the main process, and we need the bundle to
// survive that cleanup so `predev`/`build` outputs aren't lost.
export async function ensurePiInspectorRuntimeExtension(): Promise<string> {
  const candidates: string[] = []
  for (const root of getCandidateRoots()) {
    candidates.push(path.join(root, 'out', 'pi', PI_INSPECTOR_RUNTIME_EXTENSION_FILENAME))
    candidates.push(path.join(root, 'radius', 'out', 'pi', PI_INSPECTOR_RUNTIME_EXTENSION_FILENAME))
  }

  for (const candidate of unique(candidates)) {
    if (existsSync(candidate)) return candidate
  }

  throw new Error(
    'Pi runtime extension bundle not found. Run `pnpm build:pi-runtime-extension` (radius) to produce ' +
      PI_INSPECTOR_RUNTIME_EXTENSION_FILENAME +
      '. Searched: ' +
      candidates.join(', '),
  )
}

function withPiNodeOptions(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const nodeOptions = env.NODE_OPTIONS?.trim()
  const parts = nodeOptions ? nodeOptions.split(/\s+/).filter(Boolean) : []
  if (!parts.includes('--experimental-websocket')) {
    parts.push('--experimental-websocket')
  }
  return {
    ...env,
    NODE_OPTIONS: parts.join(' '),
  }
}

export function getPiRuntimeEnv(extraEnv: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const nodeRuntime = getPiNodeRuntimeCommand()
  migrateLegacyPiAgentConfigIfNeeded()
  const piAgentDir = getPiAgentDir()
  const azureDeploymentNameMap = getPiAzureOpenAIDeploymentNameMap(getPiModelsPath(piAgentDir))
  return withPiNodeOptions({
    ...process.env,
    ...getBrowserShellGitEnv(),
    ...radiusCliEnvironment(getEnhancedPath()),
    FORCE_COLOR: '0',
    NO_COLOR: '1',
    PI_CODING_AGENT_DIR: piAgentDir,
    // Always assign so a pre-existing ambient value is cleared when no map is configured.
    AZURE_OPENAI_DEPLOYMENT_NAME_MAP: azureDeploymentNameMap || undefined,
    ...nodeRuntime.env,
    ...extraEnv,
  })
}
