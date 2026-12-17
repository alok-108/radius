// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { shouldStartSidebarWindowDrag } from '../../src/renderer/features/tabs/components/sidebar-window-drag'

const pressOn = (target: EventTarget | null) => shouldStartSidebarWindowDrag({ target })

it('a press on bare sidebar background starts a window drag; one on any row or control does not', () => {
  document.body.innerHTML = `
    <aside class="tabs-sidebar">
      <ul class="tabs-sidebar__list" id="background">
        <li class="tabs-sidebar__tab"><span id="tab-title">Tab</span></li>
        <li class="tabs-sidebar__pinned-tab"><img id="pinned-favicon"></li>
        <li class="tabs-sidebar__group-header"><span id="group-label">Group</span></li>
        <li class="tabs-sidebar__footer-item"><span id="footer-label">New Tab</span></li>
        <li><button><span id="button-icon"></span></button></li>
        <li><a href="#"><span id="link-text"></span></a></li>
        <li><div role="button"><span id="role-button"></span></div></li>
        <li data-no-window-drag><span id="opted-out"></span></li>
        <li><input id="input"></li>
        <li><div class="tabs-sidebar__resize-handle" role="separator" id="resize-handle"></div></li>
        <li id="gap"></li>
      </ul>
    </aside>`
  const byId = (id: string) => document.getElementById(id)
  expect(pressOn(byId('background'))).toBe(true)
  expect(pressOn(byId('gap'))).toBe(true)
  expect(pressOn(null)).toBe(true)
  for (const id of ['tab-title', 'pinned-favicon', 'group-label', 'footer-label', 'button-icon', 'link-text', 'role-button', 'opted-out', 'input', 'resize-handle']) {
    expect(pressOn(byId(id)), id).toBe(false)
  }
})

