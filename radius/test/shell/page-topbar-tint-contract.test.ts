import assert from 'node:assert/strict'
import test from 'node:test'

import {
  normalizePageThemeColor,
  resolvePageTopBarTint,
} from '../../src/renderer/features/shell/lib/page-topbar-tint.ts'
import {
  clearPageTopBarTintColorCacheForTest,
  getCachedPageTopBarTintColor,
  rememberPageTopBarTintColor,
} from '../../src/renderer/features/shell/lib/page-topbar-tint-cache.ts'

test('page tints normalize short hex colors, pick a readable foreground and skip internal pages', () => {
  assert.equal(normalizePageThemeColor('#36d'), '#3366dd')
  assert.equal(resolvePageTopBarTint('#000000', 'https://example.test')?.foregroundColor, 'rgba(255, 255, 255, 0.94)')
  assert.equal(resolvePageTopBarTint('#ffffff', 'https://example.test')?.foregroundColor, 'rgba(0, 0, 0, 0.84)')
  assert.equal(resolvePageTopBarTint('#3367d6', 'radius://newtab'), null)
})

test('page top-bar tint color cache reuses exact and same-origin samples', () => {
  clearPageTopBarTintColorCacheForTest()

  rememberPageTopBarTintColor('https://example.test/docs?a=1#first', '#36d')
  assert.equal(getCachedPageTopBarTintColor('https://example.test/docs?a=1#second'), '#3366dd')
  assert.equal(getCachedPageTopBarTintColor('https://example.test/other'), '#3366dd')

  rememberPageTopBarTintColor('file:///Users/dev/example.html#one', '#123456')
  assert.equal(getCachedPageTopBarTintColor('file:///Users/dev/example.html#two'), '#123456')
  assert.equal(getCachedPageTopBarTintColor('file:///Users/dev/other.html'), null)

  rememberPageTopBarTintColor('radius://newtab', '#000000')
  assert.equal(getCachedPageTopBarTintColor('radius://newtab'), null)
})

test('page top-bar tint color cache forgets the oldest of more than 256 pages', () => {
  clearPageTopBarTintColorCacheForTest()

  for (let page = 0; page <= 256; page += 1) {
    rememberPageTopBarTintColor(`file:///Users/dev/page-${page}.html`, '#123456')
  }

  assert.equal(getCachedPageTopBarTintColor('file:///Users/dev/page-0.html'), null)
  assert.equal(getCachedPageTopBarTintColor('file:///Users/dev/page-1.html'), '#123456')
  assert.equal(getCachedPageTopBarTintColor('file:///Users/dev/page-256.html'), '#123456')
})
