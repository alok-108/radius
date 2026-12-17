import { TextSelection } from '@tiptap/pm/state'
import type { Editor } from '@tiptap/core'

type SavedSelection = { anchor: number; head: number; size: number; fingerprint: string }
type SelectionEditor = Pick<Editor, 'state' | 'view' | 'on' | 'off' | 'isDestroyed' | 'getText'>

export function isSelectionEditor(value: unknown): value is SelectionEditor {
  return Boolean(value && typeof value === 'object' && 'state' in value && 'view' in value
    && 'on' in value && typeof value.on === 'function' && 'off' in value && typeof value.off === 'function'
    && 'getText' in value && typeof value.getText === 'function')
}

export function chatComposerSelectionKey(chatId: string | null, surfaceId: string | null): string | null {
  return chatId ? `browser-shell.chat.selection.v1:${encodeURIComponent(JSON.stringify([surfaceId, chatId]))}` : null
}

function readSelection(storage: Storage, key: string): SavedSelection | null {
  try {
    const value = JSON.parse(storage.getItem(key) ?? 'null') as SavedSelection | null
    return value && [value.anchor, value.head, value.size].every(Number.isSafeInteger)
      && value.anchor > 0 && value.head > 0 && value.anchor < value.size && value.head < value.size
      && typeof value.fingerprint === 'string' && value.fingerprint.length < 80 ? value : null
  } catch { return null }
}

// Used only when the immutable editor document changes, never for each caret
// movement. This is a stale-document check, not a security/content identity.
function fingerprint(text: string): string {
  let hash = 2166136261
  for (let index = 0; index < text.length; index++) hash = Math.imul(hash ^ text.charCodeAt(index), 16777619)
  return `${text.length}:${hash >>> 0}`
}

/** Small surface-local metadata, separate from the potentially large draft.
 * No focus requests, document changes, history scans or timers on selection. */
export function bindChatComposerSelection(editor: SelectionEditor, key: string | null, storage: Storage) {
  let saved = key ? readSelection(storage, key) : null
  let pending = saved !== null
  let retainRestoredSelection = false
  let disposed = false
  let queued = false
  let writingSelection = false
  let document = editor.state.doc
  let textFingerprint = fingerprint(editor.getText())
  let serialized = saved ? JSON.stringify(saved) : ''
  const dom = editor.view.dom

  function refreshDocument() {
    if (document === editor.state.doc) return
    document = editor.state.doc
    textFingerprint = fingerprint(editor.getText())
    // History/draft hydration may replace the immutable document with the
    // same content. That is not new user intent and must not let setContent's
    // default end selection overwrite the restored range. Real input cancels
    // the hold explicitly; a different document still invalidates it here.
    if (!matches()) retainRestoredSelection = false
  }
  function matches() {
    return saved?.size === document.content.size && saved.fingerprint === textFingerprint
  }
  function restore(): boolean {
    if (disposed || editor.isDestroyed || !dom.isConnected || !saved) return false
    refreshDocument()
    if ((!pending && !retainRestoredSelection) || !matches()) return false
    if (!document.resolve(saved.anchor).parent.inlineContent || !document.resolve(saved.head).parent.inlineContent) {
      pending = false
      retainRestoredSelection = false
      saved = null
      return false
    }
    const selection = TextSelection.create(document, saved.anchor, saved.head)
    pending = false
    retainRestoredSelection = true
    if (!editor.state.selection.eq(selection)) {
      writingSelection = true
      try { editor.view.dispatch(editor.state.tr.setSelection(selection).setMeta('addToHistory', false)) }
      finally { writingSelection = false }
    }
    return true
  }
  function save() {
    if (!key || pending || retainRestoredSelection || disposed || editor.isDestroyed) return
    const selection = editor.state.selection
    if (!(selection instanceof TextSelection)) return
    const next = { anchor: selection.anchor, head: selection.head, size: document.content.size, fingerprint: textFingerprint }
    const json = JSON.stringify(next)
    if (json === serialized) return
    try { storage.setItem(key, json); serialized = json; saved = next } catch { /* Storage is best effort. */ }
  }
  function reconcile() {
    queued = false
    if (disposed || editor.isDestroyed) return
    refreshDocument()
    if (!restore()) save()
  }
  function transaction() {
    if (writingSelection || queued || disposed) return
    queued = true
    queueMicrotask(reconcile)
  }
  function userInput() {
    pending = false
    retainRestoredSelection = false
  }
  function selectionChanged() {
    if (writingSelection || pending || disposed) return
    // Selection changes while unfocused can be boot/focus handoff bookkeeping.
    // A real editor gesture cancels restoration before its transaction arrives.
    if (!retainRestoredSelection) { refreshDocument(); save() }
  }
  editor.on('transaction', transaction)
  editor.on('selectionUpdate', selectionChanged)
  for (const event of ['pointerdown', 'keydown', 'beforeinput', 'compositionstart']) dom.addEventListener(event, userInput, true)
  transaction()
  return {
    /** Call before the existing authorized page-focus path; never focus here. */
    prepareFocus: restore,
    cancelRestore: userInput,
    dispose() {
      disposed = true
      editor.off('transaction', transaction)
      editor.off('selectionUpdate', selectionChanged)
      for (const event of ['pointerdown', 'keydown', 'beforeinput', 'compositionstart']) dom.removeEventListener(event, userInput, true)
    },
  }
}

export type ChatComposerSelectionBinding = ReturnType<typeof bindChatComposerSelection>
