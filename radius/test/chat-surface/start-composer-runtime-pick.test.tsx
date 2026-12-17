// @vitest-environment jsdom
// A fresh chat page has no chat id until its first send. It starts on the
// host's default runtime, and a model or harness picked before that send must
// stay picked (and be what the send uses) instead of falling back to the
// default when a snapshot or a new default arrives.
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it } from 'vitest'
import { resolveBrowserShellRuntimeSelection } from '../../src/shared/chat/browser-shell-runtime-selection'
import type { BrowserShellRuntimeSelection } from '../../src/shared/chat/contracts'
import { useChatRuntimeSelection } from '../../src/renderer/internal-pages/chat/use-chat-runtime-selection'
import { useChatModelControls } from '../../src/renderer/internal-pages/chat/use-chat-model-controls'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
// The model controls read model favorites from the settings bridge.
Object.assign(window, { browserShell: {
  onChatModelFavoritesUpdated: () => () => {},
  getChatModelFavorites: async () => ({}),
} })

const claudeDefault = resolveBrowserShellRuntimeSelection({ patch: { provider: 'claude-code', model: 'claude-code/fable-5' } })
const codexPick = 'codex-bridge/gpt-5.5'

type Bridge = Parameters<typeof useChatRuntimeSelection>[0]['bridge']
type Page = { selection: ReturnType<typeof useChatRuntimeSelection>; controls: ReturnType<typeof useChatModelControls> }

function mount() {
  const commands: Array<Record<string, unknown>> = []
  const page = {} as Page
  const postChatCommand = (command: Record<string, unknown>) => { commands.push(command) }
  function Harness({ defaultRuntime, snapshotRuntime }: {
    defaultRuntime: BrowserShellRuntimeSelection
    snapshotRuntime?: BrowserShellRuntimeSelection
  }) {
    const bridge = {
      newtabGlobalSnapshot: { defaultRuntimeSelection: defaultRuntime, agentAuthStatuses: null },
      snapshot: snapshotRuntime ? { runtime: snapshotRuntime, route: { chatId: null } } : null,
      resolvedChatId: null,
      runtimeDefaultsAuthoritative: true,
      runtimeDefaultsReady: true,
      postChatCommand,
      context: null,
    } as unknown as Bridge
    page.selection = useChatRuntimeSelection({ bridge })
    page.controls = useChatModelControls({
      selection: page.selection, bridge,
      history: { shouldUpdateSharedRuntimeDefaults: () => false } as never,
      composerState: { agentConnectGateRef: { current: null } } as never,
    })
    return null
  }
  const root = createRoot(document.createElement('div'))
  const render = (props: React.ComponentProps<typeof Harness>) => act(async () => root.render(<Harness {...props} />))
  return { page, commands, render, unmount: () => act(async () => root.unmount()) }
}

it('a fresh chat starts on the host default and keeps a model and harness picked before the first send', async () => {
  const { page, commands, render, unmount } = mount()
  try {
    await render({ defaultRuntime: claudeDefault })
    expect(page.selection.runtime).toMatchObject({ provider: 'claude-code', model: 'claude-code/fable-5' })

    await act(async () => page.controls.handleModelChange(codexPick, { provider: 'codex-bridge' } as never))
    expect(page.selection.runtime).toMatchObject({ provider: 'codex-bridge', model: codexPick })
    // The send path reads the runtime through this, so the first send carries the pick.
    expect(page.selection.runtimeForModelSelection()).toMatchObject({ provider: 'codex-bridge', model: codexPick })
    expect(commands).toEqual([expect.objectContaining({
      type: 'select-start-runtime', userPick: true,
      runtime: expect.objectContaining({ provider: 'codex-bridge', model: codexPick }),
    })])

    // A new shared default (another pane, a settings change) does not undo the pick.
    const otherDefault = resolveBrowserShellRuntimeSelection({ patch: { provider: 'claude-code', model: 'claude-code/opus-5' } })
    await render({ defaultRuntime: otherDefault })
    expect(page.selection.runtime).toMatchObject({ provider: 'codex-bridge', model: codexPick })

    // Nor does a start-page snapshot that still carries the older default.
    await render({ defaultRuntime: otherDefault, snapshotRuntime: { ...claudeDefault, revision: 0 } })
    expect(page.selection.runtime).toMatchObject({ provider: 'codex-bridge', model: codexPick })
    expect(page.selection.runtimeForModelSelection()).toMatchObject({ provider: 'codex-bridge', model: codexPick })

    // Once the host acknowledges the pick, the snapshot is the source again.
    const acknowledged = { ...page.selection.runtime }
    await render({ defaultRuntime: otherDefault, snapshotRuntime: acknowledged })
    expect(page.selection.localRuntimeOverride).toBeNull()
    expect(page.selection.runtime).toMatchObject({ provider: 'codex-bridge', model: codexPick })
  } finally {
    await unmount()
  }
})
