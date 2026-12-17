/**
 * Pressing on bare sidebar background drags the window (`beginWindowDrag`).
 * Presses that land on anything interactive — controls, tab and group rows,
 * footer items, the resize handle — must keep their own click/drag behavior.
 */
export const SIDEBAR_WINDOW_DRAG_INTERACTIVE_SELECTOR = [
  'button',
  'input',
  'textarea',
  'select',
  'a',
  '[role="button"]',
  '[data-no-window-drag]',
  '.tabs-sidebar__tab',
  '.tabs-sidebar__pinned-tab',
  '.tabs-sidebar__group-header',
  '.tabs-sidebar__footer-item',
  '.tabs-sidebar__resize-handle',
].join(',')

export function shouldStartSidebarWindowDrag(event: { target: EventTarget | null }): boolean {
  const target = event.target
  if (!(target instanceof Element)) return true
  return !target.closest(SIDEBAR_WINDOW_DRAG_INTERACTIVE_SELECTOR)
}
