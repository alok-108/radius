/** Page-local input history. This never activates a tab or native window. */
export class PageInputFocus {
  private input: HTMLElement | null = null
  private selection: { start: number; end: number; direction: 'forward' | 'backward' | 'none' }
    | { range: Range; backward: boolean } | null = null

  constructor(
    private readonly document: Document,
    private readonly focusDefault: () => void,
    private readonly isBlocked: () => boolean = () => false,
    private readonly cancelPendingFocus: () => void = () => {},
  ) {}

  private remember = (): void => {
    const active = this.document.activeElement
    if (!active || !active.matches('textarea, input:not([type=button]):not([type=submit]):not([type=checkbox]):not([type=radio]), [contenteditable=""], [contenteditable="true"]')) return
    if (this.input !== active) this.selection = null
    this.input = active as HTMLElement
    this.rememberSelection()
  }

  private rememberSelection = (): void => {
    const input = this.input
    if (!input) return
    if (input.matches('input, textarea')) {
      const control = input as HTMLInputElement | HTMLTextAreaElement
      this.selection = control.selectionStart === null || control.selectionEnd === null ? null : {
        start: control.selectionStart, end: control.selectionEnd,
        direction: control.selectionDirection ?? 'none',
      }
    } else {
      const selection = this.document.getSelection()
      if (!selection?.rangeCount) return
      const range = selection.getRangeAt(0)
      if (input.contains(range.startContainer) && input.contains(range.endContainer)) {
        this.selection = { range: range.cloneRange(), backward: !range.collapsed
          && selection.anchorNode === range.endContainer && selection.anchorOffset === range.endOffset }
      }
    }
  }

  private onWindowFocus = (event: FocusEvent): void => {
    if (event.target !== this.document.defaultView) return
    this.restore()
  }

  private onWindowBlur = (event: FocusEvent): void => {
    if (event.target !== this.document.defaultView) return
    this.rememberSelection()
    this.cancelPendingFocus()
  }

  private onVisibilityChange = (): void => {
    if (this.document.visibilityState === 'visible') this.restore()
    else this.cancelPendingFocus()
  }

  start(): () => void {
    const window = this.document.defaultView
    this.document.addEventListener('focusin', this.remember)
    this.document.addEventListener('selectionchange', this.rememberSelection)
    this.document.addEventListener('focusout', this.rememberSelection)
    this.document.addEventListener('visibilitychange', this.onVisibilityChange)
    window?.addEventListener('focus', this.onWindowFocus)
    window?.addEventListener('blur', this.onWindowBlur)
    this.remember()
    this.restore()
    return () => {
      this.document.removeEventListener('focusin', this.remember)
      this.document.removeEventListener('selectionchange', this.rememberSelection)
      this.document.removeEventListener('focusout', this.rememberSelection)
      this.document.removeEventListener('visibilitychange', this.onVisibilityChange)
      window?.removeEventListener('focus', this.onWindowFocus)
      window?.removeEventListener('blur', this.onWindowBlur)
      this.input = null
      this.selection = null
    }
  }

  restore = (): void => {
    // Native activation is authoritative. A host message can precede it; the
    // real window-focus/visibility event retries, not a timer or render effect.
    if (!this.document.hasFocus() || this.document.visibilityState !== 'visible' || this.isBlocked()) return
    const input = this.input
    let visible = input?.isConnected === true && !input.matches(':disabled')
    for (let node = input; visible && node; node = node.parentElement) {
      const style = this.document.defaultView?.getComputedStyle(node)
      if (node.hidden || node.hasAttribute('inert') || style?.display === 'none' || style?.visibility === 'hidden') visible = false
    }
    if (!input || !visible) {
      this.input = null
      this.selection = null
      this.focusDefault()
      return
    }
    if (this.document.activeElement === input) return
    // focusin is synchronous and updates history; retain the pre-blur caret.
    const selection = this.selection
    input.focus({ preventScroll: true })
    if (this.document.activeElement !== input || !selection) return
    if ('start' in selection) {
      const control = input as HTMLInputElement | HTMLTextAreaElement
      control.setSelectionRange(
        selection.start, selection.end, selection.direction,
      )
    } else if (input.contains(selection.range.startContainer) && input.contains(selection.range.endContainer)) {
      const { range, backward } = selection
      const current = this.document.getSelection()
      current?.setBaseAndExtent(
        backward ? range.endContainer : range.startContainer, backward ? range.endOffset : range.startOffset,
        backward ? range.startContainer : range.endContainer, backward ? range.startOffset : range.endOffset,
      )
    }
    this.rememberSelection()
  }
}
