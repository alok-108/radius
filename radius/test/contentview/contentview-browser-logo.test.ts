import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import module from 'node:module'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

// `.png?inline` asset imports only load under Vite. Load each as its own file
// URL so the test can tell which asset the branding picked.
module.registerHooks({
  load(url, context, nextLoad) {
    if (/\.png(\?|$)/.test(url)) {
      return { format: 'module', source: `export default ${JSON.stringify(url)}`, shortCircuit: true }
    }
    return nextLoad(url, context)
  },
})

const {
  RADIUS_DEFAULT_BROWSER_LOGO,
  RADIUS_DEFAULT_BROWSER_NAME,
  resolveRadiusWebUiBranding,
} = await import('../../src/renderer/shared/browser-branding.ts')
const { TabManager } = await import('../../src/renderer/features/tabs/runtime/tab-manager.ts')

test('Chromium-owned browser UI defaults to the Radius name and the logomark PNG', () => {
  const logoPath = fileURLToPath(new URL(RADIUS_DEFAULT_BROWSER_LOGO).href.replace(/\?.*$/, ''))
  assert.equal(RADIUS_DEFAULT_BROWSER_NAME, 'Radius')
  assert.equal(logoPath.endsWith('/packages/brand/src/assets/logos/logomark.png'), true, logoPath)
  assert.equal(existsSync(logoPath), true)
  assert.deepEqual(resolveRadiusWebUiBranding(), { browserName: 'Radius', browserLogo: RADIUS_DEFAULT_BROWSER_LOGO })
  assert.deepEqual(
    resolveRadiusWebUiBranding({ browserName: '  ', browserLogo: '' }),
    { browserName: 'Radius', browserLogo: RADIUS_DEFAULT_BROWSER_LOGO },
  )
})

test('explicit branding replaces the defaults after trimming', () => {
  assert.deepEqual(
    resolveRadiusWebUiBranding({ browserName: ' Radius Nightly ', browserLogo: ' data:image/png;base64,nightly ' }),
    { browserName: 'Radius Nightly', browserLogo: 'data:image/png;base64,nightly' },
  )
  assert.deepEqual(
    resolveRadiusWebUiBranding({ browserName: 'Radius Nightly' }),
    { browserName: 'Radius Nightly', browserLogo: RADIUS_DEFAULT_BROWSER_LOGO },
  )
})

test('a tab manager resolves its branding from its options and falls back to the defaults', () => {
  const defaults = new TabManager({ defaultUrl: 'about:blank' })
  assert.equal(defaults.browserName, 'Radius')
  assert.equal(defaults.browserLogo, RADIUS_DEFAULT_BROWSER_LOGO)

  const custom = new TabManager({ defaultUrl: 'about:blank', browserName: ' Radius Nightly ', browserLogo: '' })
  assert.equal(custom.browserName, 'Radius Nightly')
  assert.equal(custom.browserLogo, RADIUS_DEFAULT_BROWSER_LOGO)
})
