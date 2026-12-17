// @vitest-environment jsdom
// The chat composer's branch control: a resolved Git status beats the host
// snapshot's branch, a checkout shows "Switching to <branch>…" and locks the
// control while late refreshes are ignored, and the copy-branch shortcut
// copies the branch and shows a single toast.
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { Toaster } from 'sonner'
import { afterEach, expect, it, vi } from 'vitest'
import type { ProjectGitStatusResponse } from '../../src/shared/project-git/contracts'
import { ChatBranchDropdown, type ChatBranchProjectGitClient } from '../../src/renderer/features/chat/components/chat-branch-dropdown'
import { BrowserShortcutsProvider } from '../../src/renderer/lib/shortcuts/browser-shortcuts-provider'
import { rendererBrowserShortcutRegistry } from '../../src/renderer/lib/shortcuts/renderer-browser-shortcut-registry'
import { chatComposerBranchName } from '../../src/renderer/internal-pages/chat/use-chat-project'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

function status(currentBranch: string, projectPath = '/repo'): ProjectGitStatusResponse {
  return {
    success: true, projectPath, isGitRepository: true, currentBranch, defaultBranch: 'main', dirtyFileCount: 0,
    branches: ['main', 'feature', 'dev'].map(name => ({ name, isCurrent: name === currentBranch, uncommittedFileCount: 0 })),
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function fakeProjectGit() {
  const statusCalls: Array<ReturnType<typeof deferred<ProjectGitStatusResponse>>> = []
  const checkouts: Array<{ branchName: string; reply: ReturnType<typeof deferred<ProjectGitStatusResponse>> }> = []
  const client: ChatBranchProjectGitClient = {
    status: () => { const call = deferred<ProjectGitStatusResponse>(); statusCalls.push(call); return call.promise },
    checkoutBranch: ({ branchName }) => {
      const reply = deferred<ProjectGitStatusResponse>(); checkouts.push({ branchName, reply }); return reply.promise
    },
    createAndCheckoutBranch: () => new Promise(() => {}),
    commitAndCheckoutBranch: () => new Promise(() => {}),
  }
  return { client, statusCalls, checkouts }
}

let cleanup: (() => Promise<void>) | null = null
afterEach(async () => {
  await cleanup?.()
  cleanup = null
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

async function mount(node: React.ReactNode) {
  const clipboard: string[] = []
  Object.assign(window, { browserShell: {
    writeClipboardText: async (text: string) => { clipboard.push(text); return true },
    onBrowserShortcut: () => () => {}, runBrowserShortcut: async () => {},
    setKeybindingConflictPolicy: async () => {}, getKeybindings: async () => ({ entries: [] }),
    onKeybindingsChanged: () => () => {},
  } })
  vi.spyOn(console, 'debug').mockImplementation(() => {})
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  await act(async () => root.render(<BrowserShortcutsProvider>{node}<Toaster /></BrowserShortcutsProvider>))
  cleanup = () => act(async () => root.unmount())
  const trigger = () => container.querySelector<HTMLButtonElement>('.browser-shell-chat-branch-trigger')!
  return { container, clipboard, trigger, rerender: (next: React.ReactNode) => act(async () => root.render(<BrowserShortcutsProvider>{next}<Toaster /></BrowserShortcutsProvider>)) }
}

it('a resolved status replaces the snapshot branch, and a checkout locks the control and ignores a late refresh', async () => {
  const git = fakeProjectGit()
  const view = await mount(<ChatBranchDropdown projectPath="/repo" projectGit={git.client} fallbackBranchName="main" />)
  // Before Git answers, the host snapshot's branch is all there is.
  expect(view.trigger().textContent).toBe('main')
  await act(async () => git.statusCalls[0].resolve(status('feature')))
  expect(view.trigger().textContent).toBe('feature')

  // Opening the menu refreshes; that refresh is still in flight when a branch is picked.
  await act(async () => view.trigger().click())
  expect(git.statusCalls).toHaveLength(2)
  const dev = [...view.container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find(item => item.textContent?.includes('dev'))!
  await act(async () => dev.click())
  expect(git.checkouts.map(checkout => checkout.branchName)).toEqual(['dev'])
  expect(view.trigger().textContent).toBe('Switching to dev…')
  expect(view.trigger().disabled).toBe(true)

  await act(async () => git.statusCalls[1].resolve(status('feature')))
  expect(view.trigger().textContent).toBe('Switching to dev…')
  expect(view.trigger().disabled).toBe(true)

  // The checkout's own answer wins, even though the host snapshot still says main.
  await act(async () => git.checkouts[0].reply.resolve(status('dev')))
  expect(view.trigger().textContent).toBe('dev')
  expect(view.trigger().disabled).toBe(false)
})

it('the copy-branch shortcut copies the branch, asking Git when it is not loaded, and shows one toast', async () => {
  const git = fakeProjectGit()
  const view = await mount(<ChatBranchDropdown projectPath="/repo" projectGit={git.client} copyToastContextKey="chat-a" />)
  expect(git.statusCalls).toHaveLength(1)
  const copyBranch = rendererBrowserShortcutRegistry.get('chat.copy-branch')!
  expect(copyBranch).toBeTypeOf('function')

  // Nothing loaded yet: the shortcut asks Git for the branch itself.
  await act(async () => copyBranch())
  expect(git.statusCalls).toHaveLength(2)
  await act(async () => git.statusCalls[1].resolve(status('feature')))
  await vi.waitFor(() => expect(view.clipboard).toEqual(['feature']))

  await act(async () => copyBranch())
  await vi.waitFor(() => expect(view.clipboard).toEqual(['feature', 'feature']))
  await vi.waitFor(() => expect(document.querySelectorAll('.browser-shell-chat-branch-copy-toast')).toHaveLength(1))
  expect(document.querySelector('.browser-shell-chat-branch-copy-toast')?.textContent).toContain('feature')
})

it('the chat page composer prefers its own resolved Git status over the host snapshot branch', () => {
  const staleSnapshot = { resolved: true, branch: 'main' }
  expect(chatComposerBranchName({ resolved: true, branch: 'dev' }, staleSnapshot)).toBe('dev')
  // A resolved status with no branch (detached HEAD) is still the answer.
  expect(chatComposerBranchName({ resolved: true, branch: null }, staleSnapshot)).toBeNull()
  expect(chatComposerBranchName({ resolved: false, branch: null }, staleSnapshot)).toBe('main')
  expect(chatComposerBranchName({ resolved: false, branch: null }, { resolved: false, branch: 'main' })).toBeNull()
})
