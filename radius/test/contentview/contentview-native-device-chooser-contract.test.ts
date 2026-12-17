import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'

// Device choosers (USB / HID / Serial / Bluetooth) inside a ContentView are
// rendered by Chromium's native chooser dialog in the Electron fork. Radius
// only renders the TLS client certificate chooser itself. These contracts pin
// both halves so neither side silently grows a second, unreachable chooser
// implementation again.

const repoRoot = resolve(import.meta.dirname, '../..')
const workspaceRoot = resolve(repoRoot, '..')
const electronSourceRoot = process.env.INSPECTOR_ELECTRON_SRC_ROOT
const electronWorkspacePrefix = 'electron-dev/src/'

function readSource(relativePath: string): string {
  return readFileSync(resolve(repoRoot, relativePath), 'utf8')
}

function resolveWorkspacePath(path: string): string {
  if (electronSourceRoot && path.startsWith(electronWorkspacePrefix)) {
    return resolve(electronSourceRoot, path.slice(electronWorkspacePrefix.length))
  }
  return resolve(workspaceRoot, path)
}

function skipWhenWorkspaceSourcesMissing(paths: readonly string[]): string | false {
  const missingPath = paths.find((path) => !existsSync(resolveWorkspacePath(path)))
  return missingPath
    ? `Full Electron fork source checkout is not available in this workspace. Missing ${missingPath}.`
    : false
}

const FORK_DEVICE_CHOOSER_DELEGATES = [
  'electron-dev/src/electron/shell/browser/usb/electron_usb_delegate.cc',
  'electron-dev/src/electron/shell/browser/hid/electron_hid_delegate.cc',
  'electron-dev/src/electron/shell/browser/serial/electron_serial_delegate.cc',
  'electron-dev/src/electron/shell/browser/bluetooth/electron_bluetooth_delegate.cc',
] as const

test('the Electron fork opens Chromium\'s native chooser for ContentView device requests', (t) => {
  const skipReason = skipWhenWorkspaceSourcesMissing(FORK_DEVICE_CHOOSER_DELEGATES)
  if (skipReason) {
    t.skip(skipReason)
    return
  }

  for (const path of FORK_DEVICE_CHOOSER_DELEGATES) {
    const delegate = readFileSync(resolveWorkspacePath(path), 'utf8')
    assert.match(delegate, /IsContentViewWebContents\(web_contents\)/, path)
    assert.doesNotMatch(delegate, /kContentViewPrompt/, path)
    if (path.endsWith('electron_bluetooth_delegate.cc')) {
      assert.match(delegate, /ShowDeviceChooserDialog\(frame, std::move\(controller\)\)/, path)
      assert.doesNotMatch(delegate, /ContentViewBluetoothChooser/, path)
    } else {
      assert.match(delegate, /ChooserPresentationMode::kNativeDialog/, path)
    }
  }

  const promptKinds = readFileSync(
    resolveWorkspacePath('electron-dev/src/electron/lib/renderer/content-view/prompt-kinds.ts'),
    'utf8',
  )
  assert.match(promptKinds, /'chooser-client-certificate'/)
  assert.doesNotMatch(promptKinds, /'chooser-(usb|hid|serial|bluetooth)'/)
})

test('Radius answers select-webauthn-account on every profile session', () => {
  const module = readSource('src/main/features/profiles/session/webauthn-accounts.ts')
  const main = readSource('src/main/index.ts')
  const privateBrowsing = readSource('src/main/features/private-browsing/private-browsing.ts')
  const createOrImport = readSource('src/main/features/profiles/import/create-or-import-profile.ts')

  assert.match(module, /ses\.on\(\s*'select-webauthn-account'/)
  assert.match(module, /callback\(first\?\.credentialId\)/)
  assert.match(main, /registerWebAuthnAccountSelectionForAllProfiles\(profileRegistry\)/)
  assert.match(privateBrowsing, /registerWebAuthnAccountSelectionForSession\(privateSession\)/)
  assert.match(createOrImport, /registerWebAuthnAccountSelectionForSession\(browserSession\)/)
})
