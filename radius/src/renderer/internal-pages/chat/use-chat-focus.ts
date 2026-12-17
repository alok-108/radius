import React from 'react'
import { NativeOmnibarPageFocusLease } from '@renderer/features/navigation/lib/native-omnibar-page-focus'
import { usePageInputFocus } from '../shared/use-page-input-focus'
import { blurPageEditor, focusPageEditor, mountedPageEditorView } from '../shared/page-editor-focus'
import { useComposerFocusShortcut } from './chat-composer-focus'
import { pageFocus } from '../shared/page-focus'
import type { BrowserShellChatEditorHandle } from '@renderer/features/chat/host/types'
import type { ProjectTerminalDockHandle } from '@renderer/features/terminal/project-terminal-dock'
import { useTerminalFocusIntent } from '@renderer/features/terminal/use-terminal-focus-intent'
import { useInternalPageMenuState } from '../shared/use-internal-page-menu-state'
import { createClientMessageId } from './chat-send-payload'
import type { BrowserShellRichEditorHandle } from './chat-editor-content'
import { useLatestValue } from './use-latest-value'
import { bindChatComposerSelection, chatComposerSelectionKey, isSelectionEditor, type ChatComposerSelectionBinding } from './chat-composer-selection'

export const INTERNAL_CHAT_TERMINAL_HEIGHT_PX = 240

export type ChatFocus = ReturnType<typeof useChatFocus>

export function useChatFocus({ chatId, surfaceId }: { chatId: string | null; surfaceId: string | null }) {
  const [isTerminalOpen, setTerminalVisible] = React.useState(false)
  const isTerminalOpenRef = React.useRef(false)
  // Two shortcut events can arrive before React commits the first toggle.
  const setIsTerminalOpen = React.useCallback((open: boolean) => {
    isTerminalOpenRef.current = open
    setTerminalVisible(open)
  }, [])
  const [isTerminalResizing, setIsTerminalResizing] = React.useState(false)
  const [terminalHeightPx, setTerminalHeightPx] = React.useState(INTERNAL_CHAT_TERMINAL_HEIGHT_PX)

  const editorRef = React.useRef<BrowserShellChatEditorHandle | null>(null)
  const selectionBindingRef = React.useRef<ChatComposerSelectionBinding | null>(null)
  const selectionKey = chatComposerSelectionKey(chatId, surfaceId)
  const bindComposerSelection = React.useCallback((editor: BrowserShellChatEditorHandle | null) => {
    selectionBindingRef.current?.dispose()
    selectionBindingRef.current = null
    if (!isSelectionEditor(editor) || !selectionKey) return () => {}
    let storage: Storage
    try { storage = window.localStorage } catch { return () => {} }
    const binding = bindChatComposerSelection(editor, selectionKey, storage)
    selectionBindingRef.current = binding
    return () => {
      binding.dispose()
      if (selectionBindingRef.current === binding) selectionBindingRef.current = null
    }
  }, [selectionKey])
  React.useEffect(() => {
    // The editor may survive an in-page route change. Never keep the previous
    // conversation's persistence key or pending restoration attached to it.
    if (editorRef.current) return bindComposerSelection(editorRef.current)
    return undefined
  }, [bindComposerSelection])
  const terminalDockRef = React.useRef<ProjectTerminalDockHandle | null>(null)
  const terminalFocusedRef = React.useRef(false)
  const {
    cancelTerminalFocus,
    requestTerminalFocus,
    terminalFocusRequestId,
  } = useTerminalFocusIntent()
  const [fallbackNewtabTerminalId] = React.useState(() => `newtab-terminal-${createClientMessageId()}`)
  const inputShellRef = React.useRef<HTMLDivElement | null>(null)
  const [omnibarFocusLease] = React.useState(() => new NativeOmnibarPageFocusLease())
  const omnibarFocusLeaseRef = React.useRef(omnibarFocusLease)
  const pendingChatInputFocusRef = React.useRef(false)
  const projectTriggerRef = React.useRef<HTMLButtonElement | null>(null)
  const greetingProjectTriggerRef = React.useRef<HTMLButtonElement | null>(null)
  const branchTriggerRef = React.useRef<HTMLButtonElement | null>(null)

  const { activeMenu, cardRef, portalOwnerId, toggleMenu, closeMenu } = useInternalPageMenuState(greetingProjectTriggerRef)

  const focusChatInput = React.useCallback(() => {
    if (!pageFocus.canFocus()) return false
    if (omnibarFocusLeaseRef.current.isActive()) {
      pendingChatInputFocusRef.current = true
      return false
    }
    cancelTerminalFocus()
    const editor = editorRef.current as BrowserShellRichEditorHandle | null
    const editorDom = mountedPageEditorView(editor)?.dom ??
      inputShellRef.current?.querySelector<HTMLElement>('.ProseMirror') ??
      null
    if (!editor && !editorDom) return false

    // Native handoffs can repeat while this composer still owns focus. Focus
    // is idempotent: do not turn that request into an unsolicited caret move.
    const preserveSelection = selectionBindingRef.current?.prepareFocus() === true ||
      (editorDom !== null && editorDom.ownerDocument.activeElement === editorDom)
    pendingChatInputFocusRef.current = !focusPageEditor(
      editor ?? { view: { dom: editorDom ?? undefined } },
      preserveSelection ? undefined : 'end',
    )
    return !pendingChatInputFocusRef.current
  }, [cancelTerminalFocus])

  const closeMenuRef = useLatestValue(closeMenu)
  const focusChatInputRef = useLatestValue(focusChatInput)
  const restorePageInputFocus = usePageInputFocus({
    focusDefault: () => {
      // Cold Undo can grant native focus before the editor mounts. Retain the
      // authorized request in the existing readiness controller; a direct
      // focusChatInput call would fail once and lose it. Unlike Cmd+E, this
      // default restoration must not override newer chrome/omnibar ownership.
      if (pageFocus.canFocus()) pageFocus.requestInitialComposerFocus()
    },
    isBlocked: () => omnibarFocusLeaseRef.current.isActive(),
    cancelPendingFocus: () => {
      pendingChatInputFocusRef.current = false
      cancelTerminalFocus()
    },
  })

  const focusComposerFromShortcut = React.useCallback(() => {
    closeMenuRef.current()
    pageFocus.requestComposerFocus()
  }, [closeMenuRef])
  const focusComposerFromShortcutRef = useLatestValue(focusComposerFromShortcut)

  useComposerFocusShortcut(focusComposerFromShortcut)

  const closeTerminalAndFocusChatInput = React.useCallback(() => {
    terminalFocusedRef.current = false
    setIsTerminalOpen(false)
    setIsTerminalResizing(false)
    focusChatInput()
  }, [focusChatInput, setIsTerminalOpen])

  const toggleTerminal = React.useCallback((options: { focusIfOpen?: boolean } = {}) => {
    pageFocus.cancelPending()
    closeMenu()
    if (isTerminalOpenRef.current) {
      if (options.focusIfOpen === true && !terminalFocusedRef.current) {
        const editor = editorRef.current as BrowserShellRichEditorHandle | null
        blurPageEditor(editor)
        requestTerminalFocus()
        return
      }
      terminalFocusedRef.current = false
      setIsTerminalOpen(false)
      setIsTerminalResizing(false)
      focusChatInput()
      return
    }

    const editor = editorRef.current as BrowserShellRichEditorHandle | null
    blurPageEditor(editor)
    setIsTerminalOpen(true)
    requestTerminalFocus()
  }, [closeMenu, focusChatInput, requestTerminalFocus, setIsTerminalOpen])
  const toggleTerminalRef = useLatestValue(toggleTerminal)

  return {
    isTerminalOpen, setIsTerminalOpen, isTerminalResizing, setIsTerminalResizing, terminalHeightPx,
    setTerminalHeightPx, editorRef, terminalDockRef, terminalFocusedRef,
    bindComposerSelection, selectionBindingRef,
    cancelTerminalFocus, terminalFocusRequestId, fallbackNewtabTerminalId, inputShellRef,
    omnibarFocusLeaseRef, pendingChatInputFocusRef, projectTriggerRef, greetingProjectTriggerRef,
    branchTriggerRef, activeMenu, cardRef, portalOwnerId, toggleMenu, closeMenu, focusChatInput,
    focusChatInputRef, restorePageInputFocus, focusComposerFromShortcutRef,
    closeTerminalAndFocusChatInput, toggleTerminalRef,
  }
}
