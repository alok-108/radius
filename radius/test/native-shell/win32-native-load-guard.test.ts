import assert from 'node:assert/strict'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import '../helpers/electron.ts'

// Dynamic, so the stand-in is in place before the module loads.
const { loadNativeModule } = await import('../../src/main/lib/native/load-native-module.ts')

// Runs the real loader with recording stand-ins for everything that could touch the disk.
function harness(t: TestContext) {
  const touched: string[] = []
  const errors: unknown[][] = []
  t.mock.method(console, 'error', (...args: unknown[]) => { errors.push(args) })
  t.mock.method(console, 'warn', (...args: unknown[]) => { errors.push(args) })
  const deps = {
    existsSync: (path: string) => { touched.push(`existsSync ${path}`); return true },
    requireModule: (path: string): unknown => {
      touched.push(`require ${path}`)
      throw new Error(`Cannot find module '${path}'`)
    },
  }
  return { load: (dir: string, file: string) => loadNativeModule(dir, file, undefined, deps), touched, errors }
}

function withPlatform<T>(platform: NodeJS.Platform, run: () => T): T {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  try {
    return run()
  } finally {
    if (original) Object.defineProperty(process, 'platform', original)
  }
}

test('shared loader returns null on win32 without touching the disk or logging', t => {
  withPlatform('win32', () => {
    const { load, touched, errors } = harness(t)
    for (const [dir, file] of [
      ['macos-settings', 'macos_settings_bridge.node'],
      ['macos-native-browser-shell', 'native_browser_shell_bridge.node'],
      ['macos-auth-session', 'macos_auth_session_bridge.node'],
      ['macos-worktree-delete-dialog', 'worktree_delete_dialog_bridge.node'],
      ['macos-dock', 'dock_bridge.node'],
    ]) {
      assert.equal(load(dir, file), null)
    }
    assert.deepEqual(touched, [])
    assert.deepEqual(errors, [])
  })
})

test('shared loader still probes the disk on darwin', t => {
  withPlatform('darwin', () => {
    const { load, touched } = harness(t)
    assert.equal(load('macos-dock', 'dock_bridge.node'), null)
    assert.ok(touched.some(entry => entry.startsWith('existsSync ')))
    assert.ok(touched.includes(`require ${join(process.cwd(), 'native', 'macos-dock', 'build', 'Release', 'dock_bridge.node')}`))
  })
})
