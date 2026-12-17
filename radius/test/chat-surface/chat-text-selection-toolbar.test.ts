import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'

import {
  ChatTextSelectionToolbar,
  normalizeChatTextSelection,
  positionChatTextSelectionToolbar,
} from '../../src/renderer/features/chat/components/chat-text-selection-toolbar.tsx'
import {
  buildChatQuoteContext,
  mergeQuoteAttachmentsIntoFeature,
  resetChatSurfaceQuoteAttachmentsForTests,
} from '../../src/renderer/features/chat/host/chat-surface-quote-attachments.ts'
import { QuoteReferenceCard, middleTruncateText } from '../../../packages/chat-ui/src/components/QuoteReferenceCard.tsx'

test.afterEach(() => {
  resetChatSurfaceQuoteAttachmentsForTests()
})

test('chat selections are trimmed and bounded', () => {
  assert.equal(normalizeChatTextSelection('  selected text  '), 'selected text')
  assert.equal(normalizeChatTextSelection('x'.repeat(20_010)).length, 20_000)
})

test('selection toolbar prefers above the selection and stays in the viewport', () => {
  assert.deepEqual(
    positionChatTextSelectionToolbar(
      { left: 40, top: 100, bottom: 120 },
      { width: 200, height: 32 },
      { width: 800, height: 600 },
    ),
    { left: 40, top: 61 },
  )
  assert.deepEqual(
    positionChatTextSelectionToolbar(
      { left: 760, top: 10, bottom: 30 },
      { width: 200, height: 32 },
      { width: 800, height: 600 },
    ),
    { left: 592, top: 37 },
  )
})

async function withSelectionToolbar(
  props: { onAddToChat: (text: string) => void; onAskInSideChat?: (text: string) => void },
  run: (dom: JSDOM, selectText: () => Promise<void>) => Promise<void>,
): Promise<void> {
  const dom = new JSDOM('<!doctype html><div id="root"></div>')
  const previousWindow = globalThis.window
  const previousDocument = globalThis.document
  const previousNode = globalThis.Node
  const previousActEnvironment = (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: unknown }
  ).IS_REACT_ACT_ENVIRONMENT
  ;(globalThis as { window?: unknown }).window = dom.window
  ;(globalThis as { document?: unknown }).document = dom.window.document
  ;(globalThis as { Node?: unknown }).Node = dom.window.Node
  ;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT = true
  dom.window.requestAnimationFrame = (callback) => dom.window.setTimeout(callback, 0)
  dom.window.cancelAnimationFrame = (id) => dom.window.clearTimeout(id)
  const rect = {
    left: 40,
    top: 100,
    right: 140,
    bottom: 120,
    width: 100,
    height: 20,
    x: 40,
    y: 100,
    toJSON: () => ({}),
  }
  dom.window.Range.prototype.getClientRects = () => [rect] as unknown as DOMRectList
  dom.window.Range.prototype.getBoundingClientRect = () => rect

  const rootElement = dom.window.document.getElementById('root')
  assert.ok(rootElement)
  const root = createRoot(rootElement)
  try {
    await act(async () => {
      root.render(React.createElement(
        ChatTextSelectionToolbar,
        props,
        React.createElement('p', null, 'select me'),
      ))
    })
    const region = dom.window.document.querySelector('[data-chat-text-selection-region]')
    const textNode = region?.querySelector('p')?.firstChild
    assert.ok(region)
    assert.ok(textNode)
    await run(dom, async () => {
      region.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true }))
      const range = dom.window.document.createRange()
      range.selectNodeContents(textNode)
      dom.window.getSelection()?.removeAllRanges()
      dom.window.getSelection()?.addRange(range)
      await act(async () => {
        await new Promise((resolve) => dom.window.setTimeout(resolve, 0))
      })
    })
  } finally {
    await act(async () => root.unmount())
    if (previousWindow === undefined) delete (globalThis as { window?: unknown }).window
    else (globalThis as { window?: unknown }).window = previousWindow
    if (previousDocument === undefined) delete (globalThis as { document?: unknown }).document
    else (globalThis as { document?: unknown }).document = previousDocument
    if (previousNode === undefined) delete (globalThis as { Node?: unknown }).Node
    else (globalThis as { Node?: unknown }).Node = previousNode
    if (previousActEnvironment === undefined) {
      delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: unknown })
        .IS_REACT_ACT_ENVIRONMENT
    } else {
      ;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: unknown })
        .IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    }
    dom.window.close()
  }
}

async function releasePointer(dom: JSDOM): Promise<void> {
  await act(async () => {
    dom.window.document.dispatchEvent(new dom.window.Event('pointerup', { bubbles: true }))
    await new Promise((resolve) => dom.window.setTimeout(resolve, 0))
  })
}

function toolbarButtons(dom: JSDOM): HTMLButtonElement[] {
  return Array.from(dom.window.document.querySelectorAll<HTMLButtonElement>(
    '[data-chat-text-selection-toolbar] button',
  ))
}

test('selection toolbar waits for pointerup before appearing', async () => {
  await withSelectionToolbar({ onAddToChat: () => {} }, async (dom, selectText) => {
    await selectText()
    assert.equal(dom.window.document.querySelector('[data-chat-text-selection-toolbar]'), null)

    await releasePointer(dom)
    assert.ok(dom.window.document.querySelector('[data-chat-text-selection-toolbar]'))
    // A surface that cannot open a side chat offers only the in-place action.
    assert.deepEqual(toolbarButtons(dom).map(button => button.textContent), ['Add to chat'])
  })
})

test('selection toolbar offers the side chat next to add-to-chat and hands it the selection', async () => {
  const added: string[] = []
  const asked: string[] = []
  await withSelectionToolbar({
    onAddToChat: text => added.push(text),
    onAskInSideChat: text => asked.push(text),
  }, async (dom, selectText) => {
    await selectText()
    await releasePointer(dom)
    const buttons = toolbarButtons(dom)
    assert.deepEqual(buttons.map(button => button.textContent), ['Add to chat', 'Ask in side chat'])

    await act(async () => buttons[1]!.click())
    assert.deepEqual(asked, ['select me'])
    assert.deepEqual(added, [])
    assert.equal(dom.window.document.querySelector('[data-chat-text-selection-toolbar]'), null)
    assert.equal(dom.window.getSelection()?.isCollapsed, true)
  })
})

test('selected text renders as removable chat context cards', () => {
  const removed: string[] = []
  const feature = mergeQuoteAttachmentsIntoFeature(
    false,
    [{ id: 'quote-1', text: 'selected context' }],
    (id) => removed.push(id),
  )
  assert.notEqual(feature, false)
  if (feature) {
    assert.deepEqual(feature.items, [{
      id: 'quote-1',
      kind: 'quote',
      title: 'selected context',
      countsForSubmit: true,
    }])
    feature.onRemove?.('quote-1')
  }
  assert.deepEqual(removed, ['quote-1'])
  assert.equal(
    buildChatQuoteContext([{ id: 'quote-1', text: 'selected context' }]),
    '<selected_text_context>\nselected context\n</selected_text_context>',
  )
})

test('selected text shows as a compact card that keeps the full quote on hover and offers removal', () => {
  const render = (props: { text: string; onRemove?: () => void }) => new JSDOM(
    renderToStaticMarkup(React.createElement(QuoteReferenceCard, props)),
  ).window.document
  const text = 'The quick   brown fox jumps over the lazy dog'
  const card = render({ text, onRemove: () => {} })
  const title = card.querySelector('[data-attachment-card-title]')
  assert.equal(title?.textContent, 'The quick…dog')
  assert.equal(title?.getAttribute('title'), text)
  assert.equal(card.querySelector('[data-attachment-card-subtitle]')?.textContent, 'Selected Text')
  assert.ok(card.querySelector('button[aria-label="Remove selected text"]'))
  assert.equal(render({ text }).querySelector('button'), null)

  assert.equal(middleTruncateText('  short   quote '), 'short quote')
  assert.equal(middleTruncateText('x'.repeat(30)), `${'x'.repeat(8)}…${'x'.repeat(8)}`)
  assert.equal(middleTruncateText('one twothreefourfivesixseven'), 'one…twothreefourfivesixseven')
})
