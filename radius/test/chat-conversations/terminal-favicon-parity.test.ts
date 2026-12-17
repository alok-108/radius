import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import {
  getTerminalPageFaviconDataUri,
} from '../../src/renderer/features/tabs/lib/chat-page-favicon.ts'

test('terminal favicons draw the same stroked terminal glyph in each theme color', () => {
  const glyphs = (['light', 'dark'] as const).map((theme) => {
    const uri = getTerminalPageFaviconDataUri(theme)
    const dom = new JSDOM(decodeURIComponent(uri.split(',')[1]), { contentType: 'image/svg+xml' })
    try {
      const svg = dom.window.document.documentElement
      assert.equal(svg.getAttribute('viewBox'), '0 0 60 60')
      assert.equal(svg.getAttribute('stroke-linecap'), 'round')
      assert.equal(svg.getAttribute('stroke-linejoin'), 'round')
      assert.equal(svg.getAttribute('fill'), 'none')
      assert.equal(svg.getAttribute('color'), theme === 'dark' ? '#FFFFFF' : '#24292f')
      assert.ok(Number(svg.getAttribute('stroke-width')) > 0)
      const outline = svg.querySelector('rect')!
      assert.ok(Number(outline.getAttribute('width')) > 0 && Number(outline.getAttribute('height')) > 0)
      assert.match(svg.querySelector('path')?.getAttribute('d') ?? '', /^M[\d. ]+M[\d. ]+H[\d.]+$/)
      svg.removeAttribute('color')
      return svg.outerHTML
    } finally {
      dom.window.close()
    }
  })
  assert.equal(glyphs[0], glyphs[1])
})
