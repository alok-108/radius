// @vitest-environment jsdom
// The terminal renders inside children (the Ghostty host and its canvas) that
// may handle and stop drag events themselves. The viewport handles file drops
// in the capture phase, so a dropped file still pastes its path.
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { TerminalViewport } from '../../src/renderer/features/terminal/terminal-viewport'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function fileDrag(type: string, paths: string[]) {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'dataTransfer', {
    value: {
      types: ['Files', 'application/x-radius-native-file-paths'],
      items: [], files: [], dropEffect: 'none',
      getData: (format: string) => format === 'application/x-radius-native-file-paths' ? JSON.stringify(paths) : '',
    },
  })
  return event
}

it('a file dropped on the terminal surface pastes its path even when the surface stops the event', async () => {
  const container = document.createElement('div'); document.body.append(container)
  const root = createRoot(container)
  const onPasteText = vi.fn()
  let surface: HTMLDivElement | null = null
  // Like the Ghostty host, the mounted surface handles drags itself.
  const mountSurface = (element: HTMLDivElement | null) => {
    if (!element || surface) return
    surface = document.createElement('div')
    for (const type of ['dragenter', 'dragover', 'drop']) surface.addEventListener(type, (event) => event.stopPropagation())
    element.append(surface)
  }
  await act(async () => {
    root.render(<TerminalViewport
      activeInstanceId="one" canStartTerminal tabs={[{ instanceId: 'one', ordinal: 1 }]}
      getTerminalContainerRef={() => mountSurface} onFocusTerminal={() => {}} onPasteText={onPasteText}
    />)
  })
  expect(surface).not.toBeNull()

  const over = fileDrag('dragover', ['/tmp/a b.txt'])
  await act(async () => { surface!.dispatchEvent(over) })
  expect(over.defaultPrevented, 'dragover must be accepted or the drop never comes').toBe(true)

  await act(async () => { surface!.dispatchEvent(fileDrag('drop', ['/tmp/a b.txt', '/tmp/plain'])) })
  expect(onPasteText).toHaveBeenCalledWith('one', "'/tmp/a b.txt' /tmp/plain ")

  await act(async () => { root.unmount() })
  container.remove()
})
