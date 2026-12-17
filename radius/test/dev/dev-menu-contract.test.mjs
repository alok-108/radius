import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const root = process.cwd()

function readSource(relativePath) {
  return readFileSync(join(root, relativePath), 'utf8')
}

function readSourceTree(relativePath) {
  const chunks = []

  function collectSources(directory) {
    for (const entry of readdirSync(directory).sort()) {
      const fullPath = join(directory, entry)
      if (statSync(fullPath).isDirectory()) {
        collectSources(fullPath)
      } else if (entry.endsWith('.mm')) {
        chunks.push(readFileSync(fullPath, 'utf8'))
      }
    }
  }

  collectSources(join(root, relativePath))
  return chunks.join('\n')
}

test('development builds expose a Dev menu with the update-button override', () => {
  const menuSource = readSource('src/main/lib/application-menu.ts')
  const mainSource = readSource('src/main/index.ts')
  const updateControllerSource = readSource('src/main/lib/updates/update-controller.ts')
  const updateProgressWindowSource = readSource('src/main/lib/updates/update-progress-window.ts')
  const updateContractsSource = readSource('src/shared/updates/contracts.ts')

  assert.match(menuSource, /label: 'Dev'/)
  assert.match(menuSource, /Override to Show Update Button/)
  assert.match(menuSource, /Show Update Progress Window Preview/)
  assert.match(menuSource, /showUpdateProgressWindowPreview/)
  assert.match(menuSource, /type: 'checkbox'/)
  assert.match(mainSource, /showDevMenu: !app\.isPackaged/)
  assert.match(mainSource, /getBrowserShellDevUpdateButtonOverride/)
  assert.match(mainSource, /setBrowserShellDevUpdateButtonOverride/)
  assert.match(mainSource, /showBrowserShellDevUpdateProgressWindowPreview/)
  assert.match(updateControllerSource, /devForceUpdateButtonVisible/)
  assert.match(updateControllerSource, /showBrowserShellDevUpdateProgressWindowPreview/)
  assert.match(updateControllerSource, /syncUpdateProgressWindow\(\{[\s\S]*status: 'installing'/)
  assert.match(updateProgressWindowSource, /syncUpdateProgressWindow/)
  assert.match(updateContractsSource, /forceUpdateButtonVisible/)
})

test('the Dev menu opens the dialog playground in a Radius tab', () => {
  const menuSource = readSource('src/main/lib/application-menu.ts')
  const mainSource = readSource('src/main/index.ts')
  const internalPageUrlsSource = readSource('src/shared/internal-pages/urls.ts')
  const playgroundSource = readSource('src/renderer/internal-pages/dialog-playground/main.tsx')

  assert.match(menuSource, /label: 'Dialog Playground'/)
  assert.match(menuSource, /deps\.dev\?\.openJavaScriptDialogPlayground\?\.\(\)/)
  assert.match(mainSource, /openJavaScriptDialogPlaygroundFromDevMenu/)
  assert.match(mainSource, /sendOpenUrlInTab\(window, \{ url: DIALOG_PLAYGROUND_URL \}\)/)
  assert.match(internalPageUrlsSource, /DIALOG_PLAYGROUND_URL = 'radius:\/\/dialog-playground\/'/)
  assert.match(playgroundSource, /window\.alert\(/)
  assert.match(playgroundSource, /window\.confirm\(/)
  assert.match(playgroundSource, /window\.prompt\(/)
  assert.match(playgroundSource, /window\.addEventListener\('beforeunload'/)
  assert.match(playgroundSource, /window\.location\.reload\(\)/)
  assert.match(playgroundSource, /window\.location\.assign\('about:blank'\)/)
})

test('incognito windows are exposed through shortcuts and menus', () => {
  const menuSource = readSource('src/main/lib/application-menu.ts')
  const mainSource = readSource('src/main/index.ts')
  const privateBrowsingSource = readSource('src/main/features/private-browsing/private-browsing.ts')
  const shortcutsSource = readSource('src/shared/shortcuts/contracts.ts')

  assert.match(shortcutsSource, /id: 'app\.new-incognito-window'/)
  assert.match(shortcutsSource, /accelerator: 'CommandOrControl\+Shift\+N'/)
  assert.match(shortcutsSource, /label: 'New Incognito Window'/)
  assert.match(shortcutsSource, /menu: \{ menuId: 'file', order: 6 \}/)
  assert.match(menuSource, /function installDockMenu/)
  assert.match(menuSource, /app\.dock\.setMenu/)
  assert.match(menuSource, /label: 'New Incognito Window'/)
  assert.match(menuSource, /deps\.createPrivateWindow\(\)/)
  assert.match(mainSource, /createPrivateWindow: \(\) => \{/)
  assert.match(mainSource, /'app\.new-incognito-window': \(\) => \{/)
  assert.match(mainSource, /openPrivateBrowsingWindow\(\)/)
  assert.match(privateBrowsingSource, /name: 'Incognito'/)
})
