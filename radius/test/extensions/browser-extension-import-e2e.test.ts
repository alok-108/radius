import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { discoverChromiumExtensions } from '@inspector/profile-extractor'

const require = createRequire(import.meta.url)
const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(__dirname, '../../..')

type ElectronLoadResult = {
  loaded: Array<{ id: string; name: string; version: string }>
}

function parseMakeEnvOutput(output: string): Map<string, string> {
  const result = new Map<string, string>()
  for (const line of output.split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim())
    if (match) result.set(match[1], match[2])
  }
  return result
}

function discoverElectronPath(): string | null {
  const envPath = process.env.RADIUS_ELECTRON_EXEC_PATH ||
    process.env.LOCAL_ELECTRON_EXEC_PATH ||
    process.env.ELECTRON_EXEC_PATH
  if (envPath) return resolve(envPath)

  const make = spawnSync('make', ['radius-electron-env'], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  if (make.status === 0) {
    const localPath = parseMakeEnvOutput(make.stdout).get('LOCAL_ELECTRON_EXEC_PATH')
    if (localPath) return localPath
  }

  try {
    const electronModule = require('electron')
    return typeof electronModule === 'string' ? electronModule : null
  } catch {
    return null
  }
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value, null, 2))
}

function makeProfileExtension(
  profilePath: string,
  id: string,
  versionDirectory: string,
  manifest: Record<string, unknown>,
): string {
  const extensionPath = join(profilePath, 'Extensions', id, versionDirectory)
  mkdirSync(extensionPath, { recursive: true })
  writeJson(join(extensionPath, 'manifest.json'), {
    name: `Fixture ${id.slice(0, 4)}`,
    version: versionDirectory.replace(/_0$/, ''),
    ...manifest,
  })
  writeFileSync(join(extensionPath, 'background.js'), '')
  mkdirSync(join(extensionPath, '_metadata'), { recursive: true })
  return extensionPath
}

function copyExtensionsForImport(
  importRoot: string,
  profileId: string,
  extensions: ReturnType<typeof discoverChromiumExtensions>,
): string[] {
  return extensions.map((extension) => {
    const destination = join(
      importRoot,
      profileId,
      extension.id,
      extension.versionDirectory,
    )
    rmSync(destination, { recursive: true, force: true })
    mkdirSync(dirname(destination), { recursive: true })
    cpSync(extension.path, destination, { recursive: true })
    return destination
  })
}

async function loadExtensionsInElectron(
  electronPath: string,
  extensionPaths: string[],
): Promise<ElectronLoadResult> {
  const appDir = mkdtempSync(join(tmpdir(), 'radius-extension-import-e2e-app-'))
  const userDataDir = mkdtempSync(join(tmpdir(), 'radius-extension-import-e2e-user-'))
  writeJson(join(appDir, 'package.json'), { main: 'main.js' })
  writeFileSync(join(appDir, 'main.js'), `
const { app, session } = require('electron')

app.setPath('userData', process.env.USER_DATA_DIR)

function emit(result) {
  console.log('RESULT ' + JSON.stringify(result))
}

app.whenReady().then(async () => {
  const loaded = []
  const paths = JSON.parse(process.env.EXTENSION_PATHS || '[]')
  for (const extensionPath of paths) {
    const extension = await session.defaultSession.extensions.loadExtension(
      extensionPath,
      { allowFileAccess: true },
    )
    loaded.push({
      id: extension.id,
      name: extension.name,
      version: extension.version,
    })
  }
  emit({ loaded })
}).catch((error) => {
  emit({
    error: error && error.stack ? error.stack : String(error),
  })
})
`)

  return await new Promise((resolveLoad, rejectLoad) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timer: NodeJS.Timeout | null = null
    const electronArgs = [appDir]
    if (process.platform === 'darwin') electronArgs.push('--use-mock-keychain')
    const child = spawn(electronPath, electronArgs, {
      detached: true,
      env: {
        ...process.env,
        ELECTRON_ENABLE_LOGGING: '1',
        ELECTRON_OS_CRYPT_APP_NAME: 'Radius Test',
        EXTENSION_PATHS: JSON.stringify(extensionPaths),
        USER_DATA_DIR: userDataDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const exited = new Promise<void>((resolveExit) => {
      child.once('exit', () => resolveExit())
      child.once('error', () => resolveExit())
    })

    async function cleanup(): Promise<void> {
      if (typeof child.pid === 'number') {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          try {
            child.kill('SIGKILL')
          } catch {
            // Already gone.
          }
        }
      }
      // Electron keeps writing its user data folder until it is gone, so wait for it to exit
      // (bounded, in case it never started). Use the asynchronous rm: its retry lists and removes
      // the folder's contents again, while rmSync's retries only repeat the last rmdir, which keeps
      // failing with ENOTEMPTY once anything was written after the first pass.
      let exitWait: NodeJS.Timeout | undefined
      await Promise.race([exited, new Promise((resolveWait) => { exitWait = setTimeout(resolveWait, 5_000) })])
      clearTimeout(exitWait)
      await rm(appDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
      await rm(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }

    function finish(error: Error | null, result?: ElectronLoadResult): void {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      void cleanup().then(
        () => (error ? rejectLoad(error) : resolveLoad(result!)),
        (cleanupError: unknown) => rejectLoad(error ?? cleanupError),
      )
    }

    timer = setTimeout(() => {
      finish(new Error(`Timed out waiting for Electron extension load.\nstdout:\n${stdout}\nstderr:\n${stderr}`))
    }, 30_000)

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString()
      const line = stdout.split(/\r?\n/).find((entry) => entry.startsWith('RESULT '))
      if (!line) return

      const parsed = JSON.parse(line.slice('RESULT '.length)) as ElectronLoadResult & {
        error?: string
      }
      if (parsed.error) {
        finish(new Error(parsed.error))
      } else {
        finish(null, parsed)
      }
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString()
    })
    child.on('exit', (code, signal) => {
      if (!settled) {
        finish(new Error(`Electron exited before reporting result: code=${code} signal=${signal}\nstderr:\n${stderr}`))
      }
    })
    child.on('error', (error) => {
      finish(error)
    })
  })
}

const electronPath = discoverElectronPath()

test(
  'Chromium extension import discovery feeds only MV2 and MV3 browser extensions to Electron',
  { timeout: 60_000, skip: electronPath ? false : 'Electron executable unavailable' },
  async () => {
    assert.ok(electronPath)
    const profilePath = mkdtempSync(join(tmpdir(), 'radius-extension-import-e2e-profile-'))
    let importedRoot: string | null = null
    try {
      const mv2Id = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
      const mv3Id = 'cccccccccccccccccccccccccccccccc'

      makeProfileExtension(profilePath, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '1.0_0', {
        manifest_version: 1,
      })
      const mv2Path = makeProfileExtension(profilePath, mv2Id, '2.0_0', {
        manifest_version: 2,
        background: { scripts: ['background.js'] },
        browser_action: { default_title: 'MV2' },
      })
      const mv3Path = makeProfileExtension(profilePath, mv3Id, '3.0_0', {
        manifest_version: 3,
        background: { service_worker: 'background.js' },
        action: { default_title: 'MV3' },
      })
      makeProfileExtension(profilePath, 'dddddddddddddddddddddddddddddddd', '1.0_0', {
        manifest_version: 2,
        app: { background: { scripts: ['background.js'] } },
      })
      makeProfileExtension(profilePath, 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', '1.0_0', {
        manifest_version: 2,
        theme: { colors: { frame: [255, 255, 255] } },
      })
      makeProfileExtension(profilePath, 'ffffffffffffffffffffffffffffffff', '1.0_0', {
        manifest_version: 2,
        export: { resources: ['shared.js'] },
      })
      makeProfileExtension(profilePath, 'gggggggggggggggggggggggggggggggg', '4.0_0', {
        manifest_version: 4,
      })

      const discovered = discoverChromiumExtensions(profilePath)
      assert.deepEqual(discovered.map((extension) => extension.id).sort(), [mv2Id, mv3Id])
      assert.deepEqual(discovered.map((extension) => extension.path).sort(), [mv2Path, mv3Path])

      importedRoot = mkdtempSync(join(tmpdir(), 'radius-extension-import-e2e-imported-'))
      const importedPaths = copyExtensionsForImport(importedRoot, 'profile-test', discovered)

      const result = await loadExtensionsInElectron(electronPath, importedPaths)
      assert.equal(result.loaded.length, 2)
      assert.deepEqual(
        result.loaded.map((extension) => extension.name).sort(),
        [`Fixture ${mv2Id.slice(0, 4)}`, `Fixture ${mv3Id.slice(0, 4)}`],
      )
    } finally {
      rmSync(profilePath, { recursive: true, force: true })
      if (importedRoot) rmSync(importedRoot, { recursive: true, force: true })
    }
  },
)
