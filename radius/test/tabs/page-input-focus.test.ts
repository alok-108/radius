import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { PageInputFocus } from '../../src/renderer/internal-pages/shared/page-input-focus'

function setup() {
  const dom = new JSDOM('<textarea id="composer">draft message</textarea><div id="dock"><textarea id="terminal">echo hello</textarea></div><button>Menu</button>', { pretendToBeVisual: true })
  const { document } = dom.window
  let focused = false, visible = true, blocked = false, fallbackCount = 0, cancellations = 0
  Object.defineProperty(document, 'hasFocus', { value: () => focused })
  Object.defineProperty(document, 'visibilityState', { get: () => visible ? 'visible' : 'hidden' })
  const composer = document.querySelector<HTMLTextAreaElement>('#composer')!
  const terminal = document.querySelector<HTMLTextAreaElement>('#terminal')!
  const controller = new PageInputFocus(document, () => { fallbackCount++; composer.focus() },
    () => blocked, () => { cancellations++ })
  const stop = controller.start()
  const activate = () => { focused = true; dom.window.dispatchEvent(new dom.window.FocusEvent('focus')) }
  const deactivate = () => {
    focused = false
    dom.window.dispatchEvent(new dom.window.FocusEvent('blur'))
    const active = document.activeElement as HTMLElement
    active?.blur()
  }
  return { dom, document, composer, terminal, controller, activate, deactivate,
    setVisible: (value: boolean) => { visible = value; document.dispatchEvent(new dom.window.Event('visibilitychange')) },
    setBlocked: (value: boolean) => { blocked = value },
    get fallbackCount() { return fallbackCount }, get cancellations() { return cancellations },
    cleanup: () => { stop(); dom.window.close() } }
}

test('tab activation restores the last input and caret, not always the composer', () => {
  const page = setup()
  try {
    assert.equal(page.fallbackCount, 0, 'mounting a background page must not focus it')
    page.activate()
    assert.equal(page.fallbackCount, 1)
    for (let i = 0; i < 24; i++) {
      const input = i % 2 ? page.composer : page.terminal
      input.focus()
      input.setSelectionRange(2, 5, 'backward')
      page.deactivate()
      assert.equal(page.document.activeElement, page.document.body)
      // A host request before native focus must not prematurely consume it.
      page.controller.restore()
      assert.equal(page.document.activeElement, page.document.body)
      page.activate()
      assert.equal(page.document.activeElement, input)
      assert.deepEqual([input.selectionStart, input.selectionEnd, input.selectionDirection], [2, 5, 'backward'])
    }
    assert.equal(page.fallbackCount, 1)
    assert.equal(page.cancellations, 24)
  } finally { page.cleanup() }
})

for (const backward of [false, true]) test(`rich composer selections survive native blur and cleared document selection (backward=${backward})`, () => {
  const page = setup()
  try {
    page.activate()
    const editor = page.document.createElement('div')
    editor.contentEditable = 'true'
    editor.setAttribute('contenteditable', 'true')
    editor.textContent = 'keep my draft and caret'
    page.document.body.appendChild(editor)
    editor.focus()
    const range = page.document.createRange()
    range.setStart(editor.firstChild!, 3)
    range.setEnd(editor.firstChild!, 8)
    page.document.getSelection()!.removeAllRanges()
    page.document.getSelection()!.addRange(range)
    if (backward) page.document.getSelection()!.setBaseAndExtent(editor.firstChild!, 8, editor.firstChild!, 3)
    page.document.dispatchEvent(new page.dom.window.Event('selectionchange'))
    page.deactivate()
    page.document.getSelection()!.removeAllRanges()
    page.activate()
    assert.equal(page.document.activeElement, editor)
    const restored = page.document.getSelection()!.getRangeAt(0)
    assert.deepEqual([restored.startOffset, restored.endOffset], [3, 8])
    assert.deepEqual([page.document.getSelection()!.anchorOffset, page.document.getSelection()!.focusOffset], backward ? [8, 3] : [3, 8])
    assert.equal(editor.textContent, 'keep my draft and caret')
  } finally { page.cleanup() }
})

test('hidden pages and native prompts block restoration; detached/hidden inputs fall back safely', () => {
  const page = setup()
  try {
    page.activate()
    page.terminal.focus()
    page.deactivate()
    page.setVisible(false)
    page.activate()
    assert.equal(page.document.activeElement, page.document.body)
    page.setBlocked(true)
    page.setVisible(true)
    assert.equal(page.document.activeElement, page.document.body)
    page.setBlocked(false)
    page.controller.restore()
    assert.equal(page.document.activeElement, page.terminal)
    page.deactivate()
    page.document.querySelector<HTMLElement>('#dock')!.style.display = 'none'
    page.activate()
    assert.equal(page.document.activeElement, page.composer)
    page.deactivate()
    page.composer.remove()
    page.activate()
    assert.equal(page.document.activeElement, page.document.body)
  } finally { page.cleanup() }
})

test('an already focused input keeps its live caret and page instances never share history', () => {
  const a = setup(), b = setup()
  try {
    a.activate(); b.activate()
    a.terminal.focus(); b.composer.focus()
    a.terminal.setSelectionRange(7, 7)
    a.controller.restore()
    assert.equal(a.terminal.selectionStart, 7)
    a.deactivate(); b.deactivate()
    a.activate(); b.activate()
    assert.equal(a.document.activeElement, a.terminal)
    assert.equal(b.document.activeElement, b.composer)
  } finally { a.cleanup(); b.cleanup() }
})
