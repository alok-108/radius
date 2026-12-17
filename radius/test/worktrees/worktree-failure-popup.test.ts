import assert from 'node:assert/strict'
import test from 'node:test'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { WorktreeCreationFailure } from '../../src/renderer/internal-pages/newtab/components/worktree-creation-failure'

test('failure page requests one native popup in StrictMode and never creates a DOM modal', async () => {
  const dom = new JSDOM('<div id="root"></div>')
  const globals = { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true }
  const originals = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const actions: unknown[] = []
  const root = createRoot(dom.window.document.getElementById('root')!)
  const render = (error: string, workspaceId = 'failed-2') => root.render(React.createElement(React.StrictMode, {}, React.createElement(WorktreeCreationFailure, {
    name: 'Project_2', error, workspaceId, onAction: (action) => { actions.push(action) },
  })))
  try {
    await act(async () => render('Git failed'))
    assert.deepEqual(actions, [{ action: 'show-error', workspaceId: 'failed-2' }])
    assert.equal(dom.window.document.querySelector('dialog'), null)
    await act(async () => render('Git failed'))
    assert.equal(actions.length, 1, 'ordinary renders must not reopen a dismissed popup')
    const reopen = dom.window.document.querySelector('button')!
    assert.equal(reopen.textContent?.trim(), 'View error')
    await act(async () => reopen.click())
    assert.equal(actions.length, 2)
    await act(async () => render('Retry failed', 'failed-3'))
    assert.deepEqual(actions[2], { action: 'show-error', workspaceId: 'failed-3' })
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
})
