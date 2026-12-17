import test from 'node:test'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

// Outside its own build the package's JSX compiles to React.createElement, which needs the global.
Object.assign(globalThis, { React })
const { Claude, Cursor, OpenAI, Radius, ZLM } = await import('@inspector/brand-icons')

test('@inspector/brand-icons renders a titled SVG with real path data for every brand', () => {
  const brands = [
    { Icon: Claude, title: 'Claude' },
    { Icon: Cursor, title: 'Cursor' },
    { Icon: OpenAI, title: 'OpenAI' },
    { Icon: Radius, title: 'Radius' },
    { Icon: ZLM, title: 'Z.AI' },
  ]

  for (const { Icon, title } of brands) {
    const markup = renderToStaticMarkup(React.createElement(Icon, { className: 'brand' }))
    assert.match(markup, /^<svg[^>]*class="[^"]*\bbrand\b/, `${title} forwards SVG props`)
    assert.ok(markup.includes(`<title>${title}</title>`), `${title} names itself for assistive technology`)
    const pathData = [...markup.matchAll(/ d="([^"]+)"/g)].map((match) => match[1])
    assert.ok(pathData.length > 0 && pathData.every((d) => d.length > 20), `${title} draws real paths`)
  }
})
