import assert from 'node:assert/strict'
import test from 'node:test'
import { invoke, resetElectron, webContents } from '../helpers/electron.ts'
import { PreviewVisibilityWatcher } from '../../src/main/features/browser-harness/preview/agent-browser-preview-scheduler'
import * as contracts from '../../src/shared/browser-harness/preview-contracts'
import { waitForPreviewResume } from '../../src/main/features/browser-harness/preview/preview-resume-waiter'
import { AgentBrowserPreviewStore } from '../../src/renderer/features/browser-harness/agent-browser-preview-store'
import type { PreviewResumeIpcDeps } from '../../src/main/features/browser-harness/preview/preview-resume-ipc.ts'
import type { NativeBrowserShellPreviewResumeSnapshotDeps } from '../../src/main/features/native-shell/native-browser-shell.ts'

const { registerPreviewResumeHandler } = await import('../../src/main/features/browser-harness/preview/preview-resume-ipc.ts')
const { getNativeBrowserShellPreviewResumeSnapshot } = await import('../../src/main/features/native-shell/native-browser-shell.ts')

test('production resume snapshot requires visible chat and matching sender and resolves the current target owner', () => {
  const host = { id: 10, isDestroyed: () => false }, other = { id: 20, isDestroyed: () => false }
  let chatVisible = true, chatSender = host, targetOwner = 10
  const owner = (sender: typeof host) => ({ sender, state: { revision: 3 },
    latestGeometry: { nativeLayoutRevision: 4, sequence: 5 },
    sourceWindow: { isDestroyed: () => false, getBrowserTabs: () => sender.id === targetOwner ? [{ webContents: { id: 7 } }] : [],
      isVisible: () => true, isMinimized: () => false } })
  const owners = new Map([[10, owner(host)], [20, owner(other)]])
  let known: boolean | null = false
  const deps = {
    owners,
    getNativeBrowserShellCursorPresentation: () => ({ sender: chatSender, viewport: chatVisible ? {} : null }),
    ownerForSender: (sender: typeof host) => owners.get(sender.id),
    resolveNativeBrowserShellPreviewVisibility: () => known,
    activeProfileSpaceWindow: (window: unknown) => window,
    profileSpaceHost: (window: unknown) => window,
  } as unknown as NativeBrowserShellPreviewResumeSnapshotDeps
  const snapshot = () => getNativeBrowserShellPreviewResumeSnapshot(host as never, 100, [7], deps)
  chatVisible = false; assert.equal(snapshot(), null)
  chatVisible = true; chatSender = other; assert.equal(snapshot(), null)
  chatSender = host; assert.equal(snapshot()?.targets[0]?.targetVisible, false)
  known = null; assert.equal(snapshot()?.targets[0]?.targetVisible, null)
  known = true; targetOwner = 20
  assert.equal(snapshot()?.targets[0]?.targetVisible, true)
  assert.match(snapshot()!.revision!, /20:3:4:5/, 'revision identifies the current owner after a window move')
  targetOwner = 30; assert.equal(snapshot()?.targets[0]?.targetVisible, null, 'destroyed/missing target is not offscreen')
})

test('main resume IPC validates sender and watched conversation/turn/targets, and ends authorization with the turn', async () => {
  // Every stand-in invoke arrives from this page.
  const host = webContents.fromId(1)!, stranger = { id: 20 }
  let turnRenderer: unknown = host
  let reads = 0
  const live = new Set([7, 8])
  const store = new AgentBrowserPreviewStore()
  const watcher = new PreviewVisibilityWatcher({ isVisible: id => live.has(id) ? false : null,
    send: (_lease, event) => store.setTargetVisible(event), setInterval: () => 1, clearInterval: () => {} })
  const lease = { requestId: 'r', turnId: 't', token: 'secret' }
  for (const targetWebContentsId of live) {
    const frame = { conversationId: 'chat', requestId: 'r', turnId: 't', sequence: targetWebContentsId, targetWebContentsId,
      targetVisible: false, dataUrl: 'data:image/png;base64,eA==', width: 1, height: 1, title: '', url: '', capturedAt: 0 }
    watcher.noteFrame(lease, frame); store.pushFrame(frame)
  }
  resetElectron()
  registerPreviewResumeHandler({
    getBrowserHarnessTurnByTurnId: (id: string) => id === 't' ? { requestId: 'r', webContents: turnRenderer } : null,
    ownsAgentBrowserPreviewTargets: watcher.ownsTargets.bind(watcher),
    waitForPreviewResume,
    getNativeBrowserShellCursorPresentation: () => ({ sender: host }),
    subscribeNativeBrowserShellPresentation: () => () => {},
    getNativeBrowserShellPreviewResumeSnapshot: (_sender: unknown, chatId: number, targets: number[]) => {
      reads++; assert.equal(chatId, 100)
      return { revision: 'layout:7:sequence:9', targets: targets.map(targetWebContentsId => ({ targetWebContentsId, targetVisible: false })) }
    },
  } as unknown as PreviewResumeIpcDeps)
  const resume = (request: unknown) => invoke(contracts.BROWSER_HARNESS_PREVIEW_RESUME_CHANNEL, request)
  const fromStranger = async (request: unknown) => {
    turnRenderer = stranger
    try { return await resume(request) } finally { turnRenderer = host }
  }
  const request = { epoch: 1, conversationId: 'chat', requestId: 'r', turnId: 't', targets: [7], chatWebContentsId: 100 }
  assert.deepEqual(await resume(request), { epoch: 1, revision: 'layout:7:sequence:9', targets: [{ targetWebContentsId: 7, targetVisible: false }] })
  for (const override of [{ conversationId: 'foreign' }, { turnId: 'foreign' }, { requestId: 'foreign' }, { targets: [9] }, { epoch: -1 }, { targets: [] }]) {
    assert.equal(await resume({ ...request, ...override }), null)
  }
  assert.equal(await fromStranger(request), null)
  assert.equal(reads, 1, 'invalid requests never query native geometry')
  live.delete(7); watcher.poll()
  assert.equal(await resume(request), null, 'destroyed target loses authorization')
  assert.equal(await resume({ ...request, targets: [7, 8] }), null, 'mixed stale scope is still rejected')
  const targets = store.get('chat')!.tiles.map(tile => tile.targetWebContentsId)
  assert.deepEqual(targets, [8], 'trusted watcher retirement repaired the cached scope')
  assert.deepEqual(await resume({ ...request, targets }), {
    epoch: 1, revision: 'layout:7:sequence:9', targets: [{ targetWebContentsId: 8, targetVisible: false }],
  })
  assert.equal(await fromStranger({ ...request, targets }), null, 'retirement does not weaken the sender fence')
  assert.equal(await resume({ ...request, targets: [9], targetClosed: true }), null, 'a caller cannot claim retirement or ownership')
  assert.equal(reads, 2, 'only authorized live targets reach native geometry')
  watcher.end(lease)
  assert.equal(await resume({ ...request, targets }), null, 'ended turn cannot query the survivor')
  store.reset()
})
