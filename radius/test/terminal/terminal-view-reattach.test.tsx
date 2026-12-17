// @vitest-environment jsdom
// A tab switch unmounts the terminal dock. The Ghostty view must survive it:
// unmount detaches the view's DOM host, a remount against the still-running
// session reattaches that same view without a reset, a second start or a
// replay, and only releasing the terminal disposes it.
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'

const terminals: FakeTerminal[] = []
class FakeTerminal {
  cols = 80
  rows = 24
  options: Record<string, unknown> = {}
  calls: string[] = []
  constructor() { terminals.push(this) }
  loadAddon() {}
  onResize() { return { dispose() {} } }
  onData() { return { dispose() {} } }
  onResponse() { return { dispose() {} } }
  onOutputPressure() { return { dispose() {} } }
  attachCustomKeyEventHandler() {}
  open() { this.calls.push('open') }
  setVisible() {}
  resize(cols: number, rows: number) { this.cols = cols; this.rows = rows }
  reset() { this.calls.push('reset') }
  write(data: string) { this.calls.push(`write:${data}`) }
  writeln(data: string) { this.calls.push(`writeln:${data}`) }
  enqueueOutput(data: string) { this.calls.push(`output:${data}`) }
  focus() {}
  dispose() { this.calls.push('dispose') }
}
vi.mock('@inspector/ghostty-terminal', () => ({
  Terminal: FakeTerminal,
  FitAddon: class { proposeDimensions() { return { cols: 80, rows: 26 } } },
}))
const readyEngine = { status: 'ready' }
vi.mock('../../src/renderer/features/terminal/terminal-engine', () => ({
  getTerminalEngineState: () => readyEngine,
  subscribeTerminalEngine: () => () => {},
  loadTerminalEngine: async () => {},
  requireTerminalEngine: () => ({
    ghostty: {},
    evidence: { engine: 'fake', ghosttyRevision: 'fake', sha256: 'fake', selfTestPassed: true, renderer: 'fake' },
  }),
}))
vi.mock('../../src/renderer/features/terminal/terminal-experience', () => ({
  attachTerminalExperience: () => () => {},
  terminalFontSize: () => 12,
}))
vi.mock('../../src/renderer/features/terminal/terminal-theme', () => ({
  subscribeTerminalTheme: () => () => {},
  getDocumentTerminalTheme: () => 'light',
}))

const { useTerminalViews } = await import('../../src/renderer/features/terminal/use-terminal-views')

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class { observe() {} disconnect() {} unobserve() {} } as unknown as typeof ResizeObserver
// jsdom has no layout; a connected host counts as visible.
HTMLElement.prototype.checkVisibility ??= function (this: HTMLElement) { return this.isConnected }

type Views = ReturnType<typeof useTerminalViews>
const automationContext = { groupId: 'group-a', tabId: 'tab_5' }

function Dock({ onViews }: { onViews: (views: Views) => void }) {
  const views = useTerminalViews({
    activeInstanceId: 'one',
    allowHomeDirectory: true,
    conversationId: 'conversation',
    isOpen: true,
    projectPath: '/project',
    retentionScope: 'dock',
    scopeId: 'scope',
    automationContext,
  })
  onViews(views)
  return <div data-testid="container" ref={views.getTerminalContainerRef('one')} />
}

function installTerminalApi() {
  const starts: unknown[] = []
  const stops: unknown[] = []
  window.browserShell = {
    terminal: {
      start: vi.fn(async (request: unknown) => {
        starts.push(request)
        return { success: true, snapshot: { id: 'pty-1', state: 'running', cols: 80, rows: 24 }, replayData: 'REPLAY', replayCursorToken: 'cursor' }
      }),
      onData: () => () => {},
      onState: () => () => {},
      resize: async () => ({ success: true }),
      write: async () => ({ success: true }),
      stop: vi.fn(async (request: unknown) => { stops.push(request) }),
      stopSession: vi.fn(async (request: unknown) => { stops.push(request) }),
      retireReplayCursor: () => {},
    },
  } as unknown as Window['browserShell']
  return { starts, stops }
}

async function mountDock() {
  const container = document.createElement('div'); document.body.append(container)
  const root = createRoot(container)
  let views: Views | null = null
  await act(async () => { root.render(<Dock onViews={(next) => { views = next }} />) })
  const mount = container.querySelector<HTMLDivElement>('[data-testid="container"]')!
  return { root, mount, views: () => views!, remove: () => container.remove() }
}

afterEach(() => { document.body.innerHTML = '' })

it('remounting a running session reattaches the same view without reset, restart or replay', async () => {
  const { starts, stops } = installTerminalApi()

  const first = await mountDock()
  expect(starts).toHaveLength(1)
  expect(starts[0]).toMatchObject({ automationContext, conversationId: 'conversation', scopeId: 'scope', terminalInstanceId: 'one' })
  expect(terminals).toHaveLength(1)
  const terminal = terminals[0]
  const host = first.mount.querySelector('.terminal-view-host')
  expect(host).not.toBeNull()
  expect(terminal.calls).toEqual(['open', 'write:REPLAY'])

  // Tab switch: the dock unmounts. The view is detached, not disposed.
  await act(async () => { first.root.unmount() })
  first.remove()
  expect(host!.isConnected).toBe(false)
  expect(terminal.calls).not.toContain('dispose')

  // Switch back: the same Ghostty view and host come back as they were.
  const second = await mountDock()
  expect(terminals).toHaveLength(1)
  expect(second.mount.querySelector('.terminal-view-host')).toBe(host)
  expect(starts).toHaveLength(1)
  expect(terminal.calls).toEqual(['open', 'write:REPLAY'])
  expect(stops).toHaveLength(0)

  // Closing the terminal tab releases the lease, and only then disposes the view.
  await act(async () => { second.views().stopTerminalInstance('one') })
  expect(stops).toEqual([{ terminalId: 'pty-1', ownerId: expect.any(String) }])
  expect(terminal.calls).toContain('dispose')
  await act(async () => { second.root.unmount() })
})
