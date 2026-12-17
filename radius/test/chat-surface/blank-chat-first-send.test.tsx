// @vitest-environment jsdom
// A blank chat page has no conversation until the user sends. The send must
// go out as `newtab:start-chat` (which creates the conversation) rather than
// being refused for lack of a chat id.
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { FirstChatSubmit } from '../../src/renderer/internal-pages/chat/first-chat-submit'
import { useChatSubmission } from '../../src/renderer/internal-pages/chat/use-chat-submission'
import { resolveBrowserShellRuntimeSelection } from '../../src/shared/chat/browser-shell-runtime-selection'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

type Args = Parameters<typeof useChatSubmission>[0]
const runtime = resolveBrowserShellRuntimeSelection({ patch: { provider: 'claude-code', model: 'claude-code/fable-5' } })

it('the first send from a blank chat starts the conversation through newtab:start-chat', async () => {
  const post = vi.fn()
  const postChatCommand = vi.fn()
  const firstChatSubmit = new FirstChatSubmit(60_000, 60_000)
  const ref = <T,>(current: T) => ({ current })
  const args = {
    composerState: {
      firstMessageSourceTopRef: ref(null), setIsStartTransitioning: vi.fn(),
      agentConnectGateRef: ref(null), attachments: { attachments: [], clearAttachments: vi.fn() },
      quoteAttachments: [], startSubmitPendingRef: ref(false), staleResumeGateRef: ref(null),
      setDismissedErrorMessage: vi.fn(), setIsStartSubmitPending: vi.fn(), draftHtmlRef: ref(''),
      setQuoteAttachments: vi.fn(), clearQuoteAttachments: vi.fn(), dispatchedSeedRef: ref(null),
    },
    focus: { inputShellRef: ref(null), editorRef: ref(null) },
    attachmentState: {
      getMentionContexts: () => [], updateDraft: vi.fn(), consumePageContext: vi.fn(), runSlashCommandRef: ref(null),
    },
    bridge: {
      resolvedChatId: null, firstChatSubmit, setStartSubmitError: vi.fn(), setPendingUserMessages: vi.fn(),
      post, setAcceptedStartChatId: vi.fn(), postChatCommand, pageDraft: { getSnapshot: () => '' },
      confirmedMessages: [], requestChatTitle: vi.fn(), chatCommandResultWaiter: null, snapshot: null,
    },
    history: { isStreaming: false, isStartSurface: false },
    selection: {
      runtimeSelectionAuthoritative: true, runtimeForModelSelection: () => runtime, setFirstSubmitRuntime: vi.fn(),
    },
  } as unknown as Args

  let submission!: ReturnType<typeof useChatSubmission>
  function Harness() {
    submission = useChatSubmission(args)
    return null
  }
  const root = createRoot(document.createElement('div'))
  await act(async () => root.render(<Harness />))
  try {
    // Opening a blank chat creates nothing.
    expect(post).not.toHaveBeenCalled()
    expect(postChatCommand).not.toHaveBeenCalled()

    await act(async () => {
      void submission.submitContent({ text: 'hello', html: '<p>hello</p>', plainText: 'hello' } as never)
    })
    expect(post).toHaveBeenCalledTimes(1)
    expect(post).toHaveBeenCalledWith('newtab:start-chat', expect.objectContaining({
      prompt: 'hello',
      runtime: expect.objectContaining({ provider: 'claude-code', model: 'claude-code/fable-5' }),
      clientMessageId: expect.any(String),
    }))
    // It is not sent as a message to some existing conversation.
    expect(postChatCommand).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'send' }))
  } finally {
    await act(async () => root.unmount())
  }
})
