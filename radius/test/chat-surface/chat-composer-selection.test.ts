// @vitest-environment jsdom
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import vm from 'node:vm'
import { bindChatComposerSelection, chatComposerSelectionKey } from '../../src/renderer/internal-pages/chat/chat-composer-selection'
import { focusPageEditor, mountedPageEditorView } from '../../src/renderer/internal-pages/shared/page-editor-focus'

const editors: Editor[] = []
const releases: Array<() => void> = []
const key = chatComposerSelectionKey('conversation', 'surface-a')!
function editor(text: string) {
  const element = document.createElement('div')
  document.body.append(element)
  const value = new Editor({ element, extensions: [StarterKit], content: {
    type: 'doc', content: [{ type: 'paragraph', content: text ? [{ type: 'text', text }] : [] }],
  } })
  editors.push(value)
  return value
}
function bind(value: Editor, storageKey = key) {
  const binding = bindChatComposerSelection(value, storageKey, localStorage)
  releases.push(binding.dispose)
  return binding
}
async function seed(text = 'Surface 👩‍💻 ' + 'draft '.repeat(5500), storageKey = key) {
  const value = editor(text)
  const binding = bind(value, storageKey)
  await Promise.resolve()
  value.commands.setTextSelection({ from: 121, to: 61 })
  await Promise.resolve()
  expect(value.state.selection.anchor).toBe(121)
  binding.dispose()
  value.destroy()
  return text
}
beforeEach(() => { localStorage.clear() })
afterEach(() => {
  for (const release of releases.splice(0)) release()
  for (const value of editors.splice(0)) value.destroy()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

it('cold-restores backward selection after delayed exact draft hydration without focusing', async () => {
  const text = await seed()
  const button = document.createElement('button'); document.body.append(button); button.focus()
  const cold = editor('')
  const binding = bind(cold)
  await Promise.resolve()
  expect(binding.prepareFocus()).toBe(false)
  cold.commands.setContent({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] }, { emitUpdate: false })
  await Promise.resolve()
  expect(cold.state.selection.anchor).toBe(121)
  expect(cold.state.selection.head).toBe(61)
  expect(cold.getText()).toBe(text)
  expect(document.activeElement).toBe(button)
  expect(binding.prepareFocus()).toBe(true)
  // The boot handoff must not permanently replace a restored selection.
  cold.commands.setTextSelection(1)
  await Promise.resolve()
  expect(cold.state.selection.anchor).toBe(121)
})

it('keeps two surfaces of one conversation independent', async () => {
  const text = await seed()
  const otherKey = chatComposerSelectionKey('conversation', 'surface-b')!
  const other = editor(text); bind(other, otherKey)
  other.commands.setTextSelection({ from: 41, to: 21 })
  await Promise.resolve()
  const coldA = editor(text); bind(coldA)
  const coldB = editor(text); bind(coldB, otherKey)
  await Promise.resolve()
  expect(coldA.state.selection.anchor).toBe(121)
  expect(coldB.state.selection.anchor).toBe(41)
  expect(chatComposerSelectionKey('other', 'surface-a')).not.toBe(key)
})

it('keeps a restored selection through identical draft hydration transactions', async () => {
  const text = await seed()
  const cold = editor(text)
  const binding = bind(cold)
  await Promise.resolve()
  expect(binding.prepareFocus()).toBe(true)
  cold.commands.setContent({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] }, { emitUpdate: false })
  await Promise.resolve()
  expect(cold.state.selection.anchor).toBe(121)
  expect(cold.state.selection.head).toBe(61)
  expect(binding.prepareFocus()).toBe(true)
})

it('does not move an already focused live composer selection on a repeated authorized focus request', async () => {
  const value = editor('draft '.repeat(5500))
  const binding = bind(value)
  await Promise.resolve()
  value.commands.setTextSelection({ from: 121, to: 61 })
  value.view.focus()
  await Promise.resolve()
  expect(document.activeElement).toBe(value.view.dom)
  expect(binding.prepareFocus()).toBe(false)
  const source = readFileSync(resolve(import.meta.dirname, '../../src/renderer/internal-pages/chat/use-chat-focus.ts'), 'utf8')
  const start = source.indexOf('  const focusChatInput = React.useCallback(')
  const end = source.indexOf('\n  }, [cancelTerminalFocus])', start)
  expect(start).toBeGreaterThan(0)
  expect(end).toBeGreaterThan(start)
  const callback = source.slice(start, end + '\n  }, [cancelTerminalFocus])'.length)
    .replace(' as BrowserShellRichEditorHandle | null', '')
  const result = vm.runInNewContext(callback + '\nfocusChatInput()', {
    React: { useCallback: (run: () => boolean) => run },
    pageFocus: { canFocus: () => true },
    omnibarFocusLeaseRef: { current: { isActive: () => false } },
    pendingChatInputFocusRef: { current: false }, cancelTerminalFocus() {},
    editorRef: { current: value }, inputShellRef: { current: null },
    selectionBindingRef: { current: binding }, focusPageEditor, mountedPageEditorView,
  })
  expect(result).toBe(true)
  expect(value.state.selection.anchor).toBe(121)
  expect(value.state.selection.head).toBe(61)
})

it('does not replay restored selection after new input even when draft hydration repeats', async () => {
  const text = await seed()
  const cold = editor(text)
  const binding = bind(cold)
  await Promise.resolve()
  cold.view.dom.dispatchEvent(new Event('keydown', { bubbles: true }))
  cold.commands.setContent({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] }, { emitUpdate: false })
  cold.commands.setTextSelection({ from: 31, to: 11 })
  await Promise.resolve()
  expect(cold.state.selection.anchor).toBe(31)
  expect(cold.state.selection.head).toBe(11)
  expect(binding.prepareFocus()).toBe(false)
})

it('releases a restored selection hold when the hydrated document actually changes', async () => {
  const text = await seed()
  const cold = editor(text)
  const binding = bind(cold)
  await Promise.resolve()
  cold.commands.setContent({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: text.replace('Surface', 'Changed') }] }] }, { emitUpdate: false })
  cold.commands.setTextSelection(17)
  await Promise.resolve()
  expect(cold.state.selection.anchor).toBe(17)
  expect(binding.prepareFocus()).toBe(false)
  expect(cold.getText()).toBe(text.replace('Surface', 'Changed'))
})

it.each(['pointerdown', 'keydown', 'beforeinput', 'compositionstart'])('new %s wins over pending hydration', async event => {
  const text = await seed()
  const cold = editor(''); const binding = bind(cold)
  cold.view.dom.dispatchEvent(new Event(event, { bubbles: true }))
  cold.commands.setContent({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] })
  cold.commands.setTextSelection(10)
  await Promise.resolve()
  expect(cold.state.selection.anchor).toBe(10)
  expect(binding.prepareFocus()).toBe(false)
})

it('does not restore a same-length but different draft and preserves the pending snapshot', async () => {
  const text = await seed()
  const saved = localStorage.getItem(key)
  const cold = editor(text.replace('Surface', 'Changed')); bind(cold)
  await Promise.resolve()
  expect(cold.state.selection.anchor).toBe(1)
  expect(localStorage.getItem(key)).toBe(saved)
})

it('does not re-read a large draft or rewrite identical metadata on selection-only transactions', async () => {
  const value = editor('draft '.repeat(5500))
  const read = vi.spyOn(value, 'getText')
  const write = vi.spyOn(Storage.prototype, 'setItem')
  bind(value)
  await Promise.resolve()
  for (let i = 1; i <= 100; i++) value.commands.setTextSelection(i)
  await Promise.resolve()
  expect(read).toHaveBeenCalledTimes(1)
  expect(localStorage.getItem(key)!.length).toBeLessThan(200)
  const writes = write.mock.calls.length
  for (let i = 0; i < 100; i++) value.commands.setTextSelection(100)
  await Promise.resolve()
  expect(write).toHaveBeenCalledTimes(writes)
})

it('disposes queued callbacks and never writes after document teardown', async () => {
  const value = editor('draft'); const binding = bind(value)
  binding.dispose(); value.destroy()
  await Promise.resolve()
  expect(localStorage.getItem(key)).toBeNull()
})

it('treats malformed or unavailable storage as optional', async () => {
  localStorage.setItem(key, '{bad json')
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw Error('Full') })
  const value = editor('draft'); const binding = bind(value)
  value.commands.setTextSelection(3)
  await Promise.resolve()
  expect(binding.prepareFocus()).toBe(false)
  expect(value.state.selection.anchor).toBe(3)
})
