import { existsSync } from 'fs'
import { join } from 'path'

import { app } from 'electron'

const moduleCache = new Map<string, unknown>()

const defaultDeps = {
  existsSync: (path: string): boolean => existsSync(path),
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  requireModule: (path: string): unknown => require(path),
}

/** What the loader touches outside this file. The app uses the defaults; a test passes its own. */
export type LoadNativeModuleDeps = typeof defaultDeps

type ProcessWithResourcesPath = NodeJS.Process & {
  resourcesPath?: string
}

function getCandidatePaths(nativeDir: string, nodeFile: string): string[] {
  const moduleRelativePath = join('native', nativeDir, 'build', 'Release', nodeFile)
  const electronProcess: ProcessWithResourcesPath = process

  const packagedCandidate = app?.isPackaged
    ? join(electronProcess.resourcesPath ?? process.cwd(), moduleRelativePath)
    : null

  const appPath = typeof app?.getAppPath === 'function' ? app.getAppPath() : process.cwd()
  const devCandidate = join(appPath, moduleRelativePath)

  return [packagedCandidate, devCandidate].filter((value): value is string => Boolean(value))
}

/**
 * Load a native N-API .node addon by directory and filename.
 * Results are cached per cacheKey (defaults to nodeFile).
 * Returns null on non-macOS or if the module is not found.
 */
export function loadNativeModule<T>(
  nativeDir: string,
  nodeFile: string,
  cacheKey?: string,
  deps: LoadNativeModuleDeps = defaultDeps,
): T | null {
  if (process.platform !== 'darwin') {
    return null
  }

  const key = cacheKey ?? nodeFile
  if (moduleCache.has(key)) {
    return moduleCache.get(key) as T | null
  }

  for (const candidatePath of getCandidatePaths(nativeDir, nodeFile)) {
    if (!deps.existsSync(candidatePath)) {
      continue
    }

    try {
      const mod = deps.requireModule(candidatePath) as T
      moduleCache.set(key, mod)
      return mod
    } catch {
      // Try the next candidate path.
    }
  }

  moduleCache.set(key, null)
  return null
}

/**
 * Parse a JSON string from a native callback into a typed action object.
 * Falls back to the provided default if parsing fails or the result has no `type` field.
 */
export function parseNativeAction<T extends { type: string }>(
  actionJson: string,
  fallback: T,
): T {
  try {
    const parsed = JSON.parse(actionJson) as T
    if (parsed && typeof parsed === 'object' && 'type' in parsed) {
      return parsed
    }
  } catch {
    // Fall through to fallback.
  }

  return fallback
}
