// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { EditorContent, useEditor, type Editor } from '@tiptap/react'
import { afterEach, expect, test, vi } from 'vitest'

import {
  createBrowserShellChatInputExtensions,
  type CreateBrowserShellChatInputExtensionsOptions,
} from '../../src/renderer/features/chat/input/browser-shell-chat-input-extensions'
import { exitBrowserShellComposerSuggestions } from '../../src/renderer/features/chat/input/browser-shell-editor-suggestions'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
// jsdom has no layout: rows cannot scroll, and a frame runs at once so none outlives its editor.
Element.prototype.scrollIntoView = () => {}
vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 0 })

const tabs = [
  { tabId: 11, title: 'Docs', url: 'https://docs.example/start', active: true },
  { tabId: 12, title: 'Issues', url: 'https://issues.example/open', active: false },
]
let root: Root | null = null

function Composer({ options, onEditor }: { options: CreateBrowserShellChatInputExtensionsOptions; onEditor: (editor: Editor) => void }) {
  const editor = useEditor({ extensions: createBrowserShellChatInputExtensions(options), onCreate: ({ editor }) => onEditor(editor) })
  return <EditorContent editor={editor} />
}

async function mountComposer(options: CreateBrowserShellChatInputExtensionsOptions): Promise<Editor> {
  const container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  let editor: Editor | null = null
  await act(async () => { root?.render(<Composer options={options} onEditor={(created) => { editor = created }} />) })
  await vi.waitFor(() => expect(editor).not.toBeNull())
  return editor!
}

const menuRows = () => [...document.body.querySelectorAll('[role="option"]')].map((row) => row.textContent)
const press = (editor: Editor, key: string) => act(async () => {
  editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
})

afterEach(async () => {
  await act(async () => { root?.unmount() })
  root = null
  document.body.replaceChildren()
})

test('an empty composer shows the desktop hint unless the surface names its own placeholder', async () => {
  const placeholder = (editor: Editor) => editor.view.dom.querySelector('[data-placeholder]')?.getAttribute('data-placeholder')
  expect(placeholder(await mountComposer({}))).toBe('Plan, @ for context, / for skills, ...')
  expect(placeholder(await mountComposer({ placeholder: 'Ask about this page' }))).toBe('Ask about this page')
})

test('the @ menu previews the highlighted browser tab and clears the preview when it closes', async () => {
  const previews: Array<number | null> = []
  const editor = await mountComposer({ getMentionTabs: () => tabs, onMentionTabPreviewChange: (tabId) => previews.push(tabId) })

  await act(async () => { editor.chain().focus().insertContent('@').run() })
  await vi.waitFor(() => expect(menuRows().length).toBe(2))
  expect(previews.at(-1)).toBe(11)

  await press(editor, 'ArrowDown')
  expect(previews.at(-1)).toBe(12)

  await press(editor, 'Escape')
  expect(previews.at(-1)).toBe(null)
  expect(menuRows()).toEqual([])
})

test('exiting the composer suggestions removes the open @ menu from the page and clears its tab preview', async () => {
  const previews: Array<number | null> = []
  const editor = await mountComposer({ getMentionTabs: () => tabs, onMentionTabPreviewChange: (tabId) => previews.push(tabId) })
  await act(async () => { editor.chain().focus().insertContent('@').run() })
  await vi.waitFor(() => expect(menuRows().length).toBe(2))

  await act(async () => { exitBrowserShellComposerSuggestions(editor) })

  expect(menuRows()).toEqual([])
  expect(previews.at(-1)).toBe(null)
})

test('a hovered suggestion row stays highlighted, and previewed, after the pointer leaves the menu', async () => {
  const previews: Array<number | null> = []
  const editor = await mountComposer({ getMentionTabs: () => tabs, onMentionTabPreviewChange: (tabId) => previews.push(tabId) })
  await act(async () => { editor.chain().focus().insertContent('@').run() })
  await vi.waitFor(() => expect(menuRows().length).toBe(2))
  const rows = [...document.body.querySelectorAll('[role="option"]')]
  const highlighted = () => rows.map((row) => row.getAttribute('aria-selected'))
  expect(highlighted()).toEqual(['true', 'false'])

  await act(async () => { rows[1].dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body })) })
  expect(highlighted()).toEqual(['false', 'true'])
  expect(previews.at(-1)).toBe(12)

  await act(async () => { rows[1].dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })) })
  expect(highlighted()).toEqual(['false', 'true'])
  expect(previews.at(-1)).toBe(12)
})
