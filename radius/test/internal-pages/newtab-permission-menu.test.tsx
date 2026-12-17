// @vitest-environment jsdom
// The newtab permission menu is portaled to <body> so the composer cannot
// clip or cover it. Because it then lives outside the card, dismissal has to
// recognise it by owner: a press inside this newtab's open menu picks an item,
// while a press anywhere else, including another newtab's menu, closes it.
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it } from 'vitest'
import { NewtabMenuAnchor } from '../../src/renderer/internal-pages/newtab/components/newtab-menu-anchor'
import { useNewtabMenuState } from '../../src/renderer/internal-pages/newtab/use-newtab-menu-state'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
// Dismissal logs the element under the pointer; jsdom does no hit testing.
document.elementFromPoint = () => null

const options = ['Default permissions', 'Full access'] as const
let cleanup: (() => Promise<void>) | null = null
afterEach(async () => {
  await cleanup?.()
  cleanup = null
  document.body.innerHTML = ''
})

async function mountNewtab() {
  const picked: string[] = []
  const state: { menu?: ReturnType<typeof useNewtabMenuState> } = {}
  function Card() {
    const menu = useNewtabMenuState()
    state.menu = menu
    return (
      <div ref={menu.cardRef} className="newtab-card" style={{ overflow: 'hidden' }}>
        <NewtabMenuAnchor isOpen={menu.activeMenu === 'permissions'} options={options} menuId="permissions"
          portalOwnerId={menu.portalOwnerId} onSelect={value => { picked.push(value); menu.closeMenu() }}>
          <button type="button" className="newtab-permission-pill" onClick={() => menu.toggleMenu('permissions')}>Permissions</button>
        </NewtabMenuAnchor>
        <p className="outside">composer</p>
      </div>
    )
  }
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  await act(async () => root.render(<Card />))
  cleanup = () => act(async () => root.unmount())
  const open = () => act(async () => container.querySelector<HTMLButtonElement>('.newtab-permission-pill')!.click())
  return { container, picked, state, open }
}

const press = (target: Element) => act(async () => {
  target.dispatchEvent(new Event('pointerdown', { bubbles: true }))
})
const menu = () => document.querySelector<HTMLElement>('[data-newtab-menu="permissions"]')

it('the open permission menu is portaled to the body and tagged with its owner', async () => {
  const view = await mountNewtab()
  await view.open()
  expect(menu()).not.toBeNull()
  expect(menu()!.parentElement).toBe(document.body)
  expect(view.container.contains(menu())).toBe(false)
  expect(menu()!.dataset.newtabMenuOwner).toBe(view.state.menu!.portalOwnerId)
})

it('a press inside the owned portal menu keeps it open so the item can be picked', async () => {
  const view = await mountNewtab()
  await view.open()
  const fullAccess = [...menu()!.querySelectorAll('button')].find(button => button.textContent?.includes('Full access'))!
  await press(fullAccess)
  expect(view.state.menu!.activeMenu).toBe('permissions')
  await act(async () => fullAccess.click())
  expect(view.picked).toEqual(['Full access'])
})

it('a press outside, in another newtab\'s menu, or in a different menu closes it', async () => {
  const view = await mountNewtab()
  const foreign = (owner: string, menuId: string) => {
    const element = document.createElement('div')
    element.dataset.newtabMenuOwner = owner
    element.dataset.newtabMenu = menuId
    element.append(document.createElement('button'))
    document.body.append(element)
    return element.firstElementChild!
  }
  const targets = [
    view.container.querySelector('.outside')!,
    foreign('another-newtab', 'permissions'),
    foreign(view.state.menu!.portalOwnerId, 'model'),
  ]
  for (const target of targets) {
    await view.open()
    expect(view.state.menu!.activeMenu).toBe('permissions')
    await press(target)
    expect(view.state.menu!.activeMenu).toBeNull()
  }
  await view.open()
  await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
  expect(view.state.menu!.activeMenu).toBeNull()
})
