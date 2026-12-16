// @vitest-environment jsdom
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ChatScrollableTranscript, normalizeChatReadingPosition } from '../ChatScrollableTranscript'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
const entries = Array.from({ length: 60 }, (_, index) => ({ key: `entry-${index}`, turnIndex: index,
  messageIndex: index, text: `Message ${index}`, sentAt: 1_800_000_000_000 + index }))
const initial = { kind: 'turn' as const, key: 'entry-12', offsetTop: -25 }
const onChange = vi.fn()
const viewport = () => container.querySelector<HTMLElement>('[data-streaming-style-part="chat-scroll-container"]')!
beforeEach(() => {
  vi.useFakeTimers()
  onChange.mockClear()
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(640)
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(6000)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const key = this.dataset.messageKey
    const index = key?.startsWith('user-entry-') ? Number(key.slice('user-entry-'.length)) : null
    const top = index === null ? 0 : index * 100 - (viewport()?.scrollTop ?? 0)
    return { top, bottom: top + (index === null ? 400 : 100), left: 0, right: 640,
      width: 640, height: index === null ? 400 : 100, x: 0, y: top, toJSON() {} }
  })
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals()
})
async function render(rows = entries) {
  await act(async () => root.render(<ChatScrollableTranscript
    userMessageEntries={rows} agentRunEntries={[]} renderUserMessage={entry => <p>{entry.text}</p>}
    renderAgentItem={() => null} readingPosition={{ initial, onChange }}
    virtualizeTurnGroups={{ overscanPx: 200 }} scrollToBottomOnMount suppressEmptyState />))
  await act(async () => { vi.advanceTimersByTime(32) })
}

it('mounts and aligns a saved historical row instead of the tail after delayed history arrives', async () => {
  await render([])
  await render()
  const saved = container.querySelector<HTMLElement>('[data-message-key="user-entry-12"]')
  expect(saved).not.toBeNull()
  expect(saved!.getBoundingClientRect().top).toBe(-25)
  expect(viewport().scrollTop).toBe(1225)
  expect(container.querySelector('[data-message-key="user-entry-59"]')).toBeNull()
  expect(onChange.mock.calls.some(([value]) => value.kind === 'bottom')).toBe(false)
})

it('user scrolling cancels cold restoration and persists the newly mounted reading anchor', async () => {
  await render()
  await act(async () => {
    viewport().dispatchEvent(new WheelEvent('wheel', { deltaY: 100, bubbles: true }))
    viewport().scrollTop = 2020
    viewport().dispatchEvent(new Event('scroll'))
    vi.advanceTimersByTime(32)
  })
  await render([...entries, { ...entries[0], key: 'new-tail', turnIndex: 60, messageIndex: 60 }])
  expect(viewport().scrollTop).not.toBe(1225)
  expect(onChange).toHaveBeenCalled()
  expect(onChange.mock.calls.at(-1)![0].key).not.toBe('entry-12')
})

it.each([null, {}, { kind: 'turn', key: '', offsetTop: 0 }, { kind: 'turn', key: 'id', offsetTop: Infinity },
  { kind: 'turn', key: 'id', offsetTop: '10' }])('rejects malformed saved reading metadata: %j', value => {
  expect(normalizeChatReadingPosition(value)).toBeNull()
})
