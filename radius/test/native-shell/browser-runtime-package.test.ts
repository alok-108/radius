import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { useWindowSnapshot, type WindowSnapshotStore } from '@inspector/browser-runtime/react'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import ts from 'typescript'

test('production main bundles the source-only runtime package instead of importing TypeScript at runtime', () => {
  const source = ts.createSourceFile('electron.vite.config.ts',
    readFileSync(new URL('../../electron.vite.config.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true)
  let dependencies: string[] | null = null
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'bundledMainDeps'
      && node.initializer && ts.isArrayLiteralExpression(node.initializer)) {
      dependencies = node.initializer.elements.filter(ts.isStringLiteral).map(element => element.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  assert(dependencies, 'bundledMainDeps must describe source-only main packages')
  assert((dependencies as string[]).includes('@inspector/browser-runtime'))
})

test('React adapter releases only its subscription and preserves method receivers', async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>')
  const scope = globalThis as { window?: unknown; document?: unknown; IS_REACT_ACT_ENVIRONMENT?: unknown }
  const previous = { window: scope.window, document: scope.document, act: scope.IS_REACT_ACT_ENVIRONMENT }
  scope.window = dom.window
  scope.document = dom.window.document
  scope.IS_REACT_ACT_ENVIRONMENT = true

  let subscribed = 0, unsubscribed = 0
  const store = { snapshot: { revision: 3 },
    subscribe() { assert.equal(this, store); subscribed++; return () => { unsubscribed++ } },
    getSnapshot() { assert.equal(this, store); return this.snapshot },
    dispose() { assert.fail('React must not dispose the native session') },
  }
  const rendered: unknown[] = []
  function Probe() {
    rendered.push(useWindowSnapshot(store as unknown as WindowSnapshotStore))
    return null
  }
  const element = dom.window.document.getElementById('root')
  assert.ok(element)
  const root = createRoot(element)
  try {
    await act(async () => { root.render(React.createElement(Probe)) })
    assert.equal(rendered.at(-1), store.snapshot)
    assert.equal(subscribed, 1)
    assert.equal(unsubscribed, 0)
    await act(async () => { root.unmount() })
    assert.equal(subscribed, 1)
    assert.equal(unsubscribed, 1)
  } finally {
    scope.window = previous.window
    scope.document = previous.document
    scope.IS_REACT_ACT_ENVIRONMENT = previous.act
  }
})
