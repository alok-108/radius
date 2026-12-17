// @vitest-environment jsdom
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Hold the lazily imported popover body until the test releases it, so the
// picker opens cold (Suspense fallback mounted, search/connect refs unset).
let releaseContent: () => void = () => {}
const contentGate = new Promise<void>((resolve) => { releaseContent = resolve })
vi.mock('../t3-picker/ModelPickerPopoverContent', async () => {
  await contentGate
  return vi.importActual('../t3-picker/ModelPickerPopoverContent')
})

import { T3RuntimePicker, preloadModelPickerPopoverContent } from '../t3-picker/T3RuntimePicker'

const groups = [{ id: 'codex', label: 'Codex', options: [
  { id: 'astra', label: '6 Astra', credentialSource: 'native' }, { id: 'sol', label: '6 Sol', description: 'General purpose model' },
] }, { id: 'claude', label: 'Claude', options: [{ id: 'opus', label: 'Opus' }] }]
const effort = { value: 'medium', defaultValue: 'medium', options: [{ id: 'low', label: 'Low' }, { id: 'medium', label: 'Medium' }] }

describe('T3 runtime picker cold open', () => {
  let container: HTMLDivElement, root: Root
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    HTMLElement.prototype.scrollIntoView = vi.fn()
    localStorage.clear()
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })

  it('focuses the search box once the lazily loaded body arrives', async () => {
    await act(async () => root.render(<T3RuntimePicker value="astra" groups={groups} effort={effort} />))
    await act(async () => { container.querySelector<HTMLElement>('[aria-label="Select model"]')!.click() })
    // Cold: the popover is open but only the loading shell exists. It already
    // draws the picker's frame and the selected provider's models, and is inert.
    const placeholder = document.querySelector('[data-model-picker-loading]')
    expect(placeholder).not.toBeNull()
    expect(placeholder!.hasAttribute('inert')).toBe(true)
    expect([...placeholder!.querySelectorAll('.t3-model-row-text > span')].map((label) => label.textContent)).toEqual(['6 Astra', '6 Sol'])
    expect(placeholder!.querySelectorAll('.t3-provider-button').length).toBe(3)
    expect(document.querySelector('input[aria-label="Search models"]')).toBeNull()

    releaseContent()
    await act(async () => { await preloadModelPickerPopoverContent() })
    // Let the popover's queued fallback focus and the body's frame focus both run.
    await act(async () => { await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(null)))) })

    const search = document.querySelector<HTMLInputElement>('input[aria-label="Search models"]')
    expect(search).not.toBeNull()
    expect(document.querySelector('[data-model-picker-loading]')).toBeNull()
    expect(document.activeElement).toBe(search)
    // Typing goes to the search box and filters the list.
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(search, 'opus'); search!.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const labels = [...document.querySelectorAll('[role="option"]')].map((option) => option.textContent ?? '')
    expect(labels.some((label) => label.includes('Opus'))).toBe(true)
    expect(labels.some((label) => label.includes('6 Sol'))).toBe(false)
  })
})
