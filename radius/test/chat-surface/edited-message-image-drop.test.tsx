// @vitest-environment jsdom
// Editing a sent message accepts an image dropped onto the bubble, shows it,
// and resubmits it with its bytes (a data URL), not only a file name.
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { ChatMessageEditingContext } from '../../../packages/chat-ui/src/contexts/ChatMessageEditingContext'
import { BrowserShellUserMessage } from '../../src/renderer/features/chat/components/browser-shell-user-message'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

function dropEvent(type: string, files: File[]) {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'dataTransfer', { value: {
    types: ['Files'], files,
    items: files.map(file => ({ kind: 'file', type: file.type, getAsFile: () => file })),
    dropEffect: 'none',
  } })
  return event
}

it('an image dropped on a message being edited is shown and resubmitted with its data', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.spyOn(console, 'debug').mockImplementation(() => {})
  URL.createObjectURL = () => 'blob:radius-test/dropped'
  URL.revokeObjectURL = () => {}
  const createRange = document.createRange.bind(document)
  vi.spyOn(document, 'createRange').mockImplementation(() => {
    const range = createRange()
    range.getClientRects = () => [] as unknown as DOMRectList
    range.getBoundingClientRect = () => new DOMRect()
    return range
  })
  const resubmits: Array<{ body: { imageAttachments?: Array<{ originalName?: string; dataUrl?: string }> } }> = []
  const adapters = {
    onProviderChange: () => [],
    onResubmitMessage: async (payload: never) => { resubmits.push(payload) },
    resolveAttachmentUrl: (attachment: { dataUrl?: string }) => attachment.dataUrl ?? '',
  }
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  await act(async () => root.render(
    <ChatMessageEditingContext.Provider value={{
      editingKey: null, editingIndex: null, setEditingState() {},
      requestedEdit: { key: 'user-m1', nonce: 1 }, acknowledgeEditRequest() {},
    }}>
      <BrowserShellUserMessage
        entry={{ key: 'm1', text: 'Fix the header', messageIndex: 0, turnIndex: 0 } as never}
        args={{ index: 0, copyText: 'Fix the header' } as never}
        runtime={{ provider: 'claude-code', model: 'claude-code/fable-5' }}
        modelOptions={[]} providerConnectionStatus={{} as never} refreshConnectionStatus={() => {}}
        adapters={adapters as never} />
    </ChatMessageEditingContext.Provider>,
  ))
  try {
    expect(container.querySelector('[contenteditable="true"]')).not.toBeNull()
    const bubble = container.querySelector('[contenteditable="true"]')!.closest('.user-message-editor')!.parentElement!
    const image = new File([new Uint8Array([137, 80, 78, 71])], 'shot.png', { type: 'image/png' })
    await act(async () => {
      bubble.dispatchEvent(dropEvent('dragenter', [image]))
      bubble.dispatchEvent(dropEvent('drop', [image]))
    })
    // Storage is unavailable in jsdom; the attachment still becomes ready from memory.
    await vi.waitFor(() => expect(container.querySelector('img[src="blob:radius-test/dropped"]')).not.toBeNull())

    const resubmit = container.querySelector<HTMLButtonElement>('button[aria-label="Resubmit message"]')!
    await vi.waitFor(() => expect(resubmit.disabled).toBe(false))
    await act(async () => resubmit.click())
    await vi.waitFor(() => expect(resubmits).toHaveLength(1))
    expect(resubmits[0].body.imageAttachments).toEqual([
      expect.objectContaining({ originalName: 'shot.png', dataUrl: expect.stringMatching(/^data:image\/png;base64,/) }),
    ])
  } finally {
    await act(async () => root.unmount())
  }
})
