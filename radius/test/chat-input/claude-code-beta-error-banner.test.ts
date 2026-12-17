import assert from 'node:assert/strict'
import { test } from 'vitest'

import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'

import { BrowserShellChatErrorBanner } from '../../src/renderer/features/chat/components/chat-error-banner.tsx'

const HIPAA_CONTEXT_MANAGEMENT_ERROR = new Error(
  'API Error: 400 The requested features are not available for HIPAA-regulated organizations without Zero Data Retention: context_management.',
)

test('Claude Code beta-header error action persists compatibility mode before retrying', async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>')
  const globalDescriptors = new Map<string, PropertyDescriptor | undefined>()
  const installGlobal = (key: string, value: unknown) => {
    globalDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }

  installGlobal('window', dom.window)
  installGlobal('document', dom.window.document)
  installGlobal('Node', dom.window.Node)
  installGlobal('Element', dom.window.Element)
  installGlobal('HTMLElement', dom.window.HTMLElement)
  installGlobal('SVGElement', dom.window.SVGElement)
  installGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  dom.window.requestAnimationFrame = (callback) => dom.window.setTimeout(() => callback(Date.now()), 0)
  dom.window.cancelAnimationFrame = (id) => dom.window.clearTimeout(id)

  const events: string[] = []
  const settingsUpdates: Array<Record<string, unknown>> = []
  const settingsOpens: Array<Record<string, unknown>> = []
  let resolveSettingsWrite!: (value: Record<string, unknown>) => void
  const settingsWrite = new Promise<Record<string, unknown>>((resolve) => {
    resolveSettingsWrite = resolve
  })
  Object.defineProperty(dom.window, 'browserShell', {
    configurable: true,
    value: {
      openSettings: async (options: Record<string, unknown>) => {
        settingsOpens.push(options)
      },
      updateSettingsPreferences: async (updates: Record<string, unknown>) => {
        events.push('settings:start')
        settingsUpdates.push(updates)
        const result = await settingsWrite
        events.push('settings:complete')
        return result
      },
    },
  })

  const rootElement = dom.window.document.getElementById('root')
  assert.ok(rootElement)
  const root = createRoot(rootElement)

  try {
    await act(async () => {
      root.render(React.createElement(BrowserShellChatErrorBanner, {
        error: HIPAA_CONTEXT_MANAGEMENT_ERROR,
        onRetry: () => events.push('retry'),
        onDismiss: () => {},
      }))
    })

    assert.match(dom.window.document.body.textContent ?? '', /Claude Code Error/)
    assert.ok(dom.window.document.body.textContent?.includes(HIPAA_CONTEXT_MANAGEMENT_ERROR.message))
    assert.match(dom.window.document.body.textContent ?? '', /HIPAA/)
    const bannerActions = Array.from(dom.window.document.querySelectorAll('button')).filter(
      (button) => button.textContent?.trim(),
    )
    assert.equal(bannerActions[0]?.textContent?.trim(), 'Open settings')
    assert.match(bannerActions[1]?.textContent?.trim() ?? '', /^Try again/)
    const openSettingsAction = bannerActions[0]
    assert.ok(openSettingsAction)
    const action = Array.from(dom.window.document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim().startsWith('Try again'),
    )
    assert.ok(action)
    assert.equal(action.querySelectorAll('svg').length, 2, 'uses the standard retry shortcut and arrow icons')

    await act(async () => {
      openSettingsAction.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      await Promise.resolve()
    })

    assert.deepEqual(settingsOpens, [{ section: 'chat' }])

    await act(async () => {
      action.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      await Promise.resolve()
    })

    assert.deepEqual(settingsUpdates, [{ claudeCodeDisableExperimentalBetas: true }])
    assert.deepEqual(events, ['settings:start'], 'retry waits for the persisted setting')
    assert.equal(action.disabled, true)
    assert.match(action.textContent ?? '', /Try again/)

    const replacementError = new Error(HIPAA_CONTEXT_MANAGEMENT_ERROR.message)
    await act(async () => {
      root.render(React.createElement(BrowserShellChatErrorBanner, {
        error: replacementError,
        onRetry: () => events.push('retry'),
        onDismiss: () => {},
      }))
    })

    const replacementAction = Array.from(dom.window.document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim().startsWith('Try again'),
    )
    assert.ok(replacementAction)
    assert.equal(replacementAction.disabled, false, 'a replacement error is not blocked by the stale action')

    await act(async () => {
      replacementAction.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      await Promise.resolve()
    })

    assert.deepEqual(settingsUpdates, [
      { claudeCodeDisableExperimentalBetas: true },
      { claudeCodeDisableExperimentalBetas: true },
    ])
    assert.deepEqual(events, ['settings:start', 'settings:start'])
    assert.equal(replacementAction.disabled, true)

    await act(async () => {
      resolveSettingsWrite({ claudeCodeDisableExperimentalBetas: true })
      await settingsWrite
      await Promise.resolve()
    })

    assert.deepEqual(events, ['settings:start', 'settings:start', 'settings:complete', 'settings:complete', 'retry'])

    await act(async () => {
      root.render(React.createElement(BrowserShellChatErrorBanner, {
        error: new Error('unexpected renderer failure'),
        onRetry: () => events.push('retry'),
        onDismiss: () => {},
      }))
    })

    const genericBannerText = dom.window.document.body.textContent ?? ''
    assert.match(genericBannerText, /Agent Error/)
    assert.match(genericBannerText, /unexpected renderer failure/)
    assert.doesNotMatch(genericBannerText, /Make sure you've properly connected|Internal Error/)

    const genericAction = Array.from(dom.window.document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim().startsWith('Try again'),
    )
    assert.ok(genericAction)

    await act(async () => {
      genericAction.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      await Promise.resolve()
    })

    assert.deepEqual(settingsUpdates, [
      { claudeCodeDisableExperimentalBetas: true },
      { claudeCodeDisableExperimentalBetas: true },
    ])
    assert.deepEqual(events, [
      'settings:start',
      'settings:start',
      'settings:complete',
      'settings:complete',
      'retry',
      'retry',
    ])

    const imageLimit = 'Exceeded maximum number of images (50) allowed in the request.'
    const cases = [
      [JSON.stringify({ error: { message: imageLimit, type: 'invalid_request_error' } }), imageLimit],
      ['spawn /missing/codex ENOENT', 'spawn /missing/codex ENOENT'],
      ['Cursor Agent exited with code 1', 'Cursor Agent exited with code 1'],
      ['OpenCode provider authentication failed', 'OpenCode provider authentication failed'],
      ['Provider request failed: 402 Insufficient Balance', 'Provider request failed: 402 Insufficient Balance'],
      ['Insufficient quota for this organization', 'Insufficient quota for this organization'],
      ['Failed to fetch: provider connection reset', 'Failed to fetch: provider connection reset'],
      ['Long failure: ' + 'x'.repeat(900), 'Long failure: ' + 'x'.repeat(900)],
      ['<script>untrusted error text</script>', '<script>untrusted error text</script>'],
      ['', 'The agent stopped without providing an error message.'],
    ]
    for (const [message, expected] of cases) {
      await act(async () => {
        root.render(React.createElement(BrowserShellChatErrorBanner, {
          error: new Error(message), onRetry: () => {}, onDismiss: () => {},
        }))
      })
      assert.equal(rootElement.querySelector('[role="alert"]')?.textContent, expected)
      assert.doesNotMatch(rootElement.textContent ?? '', /Internal Error|properly connected to your agent/)
      assert.equal(rootElement.querySelector('script'), null, 'error text cannot execute markup')
    }

    // Native Codex incomplete responses already have an actionable inline
    // failure. Neither a generic popup nor its retry shortcut should replay it.
    await act(async () => root.unmount())
    const incompleteRoot = createRoot(rootElement)
    try {
      for (const reason of ['max_output_tokens', 'content_filter', 'unknown']) {
        await act(async () => {
          incompleteRoot.render(React.createElement(BrowserShellChatErrorBanner, {
            error: new Error(`Incomplete response returned, reason: ${reason}`),
            onRetry: () => events.push('unexpected-retry'),
            onDismiss: () => {},
          }))
        })
        await act(async () => {
          window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true }))
          window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }))
        })
        assert.equal(rootElement.textContent, '')
        assert.ok(!events.includes('unexpected-retry'))
      }
    } finally {
      await act(async () => incompleteRoot.unmount())
    }
  } finally {
    await act(async () => root.unmount())
    for (const [key, descriptor] of globalDescriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete (globalThis as Record<string, unknown>)[key]
    }
    dom.window.close()
  }
})
