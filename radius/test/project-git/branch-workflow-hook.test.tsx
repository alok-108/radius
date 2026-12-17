// @vitest-environment jsdom
// useProjectGitBranchWorkflow drives the newtab and chat-page branch control
// through injected callbacks. Responses arrive asynchronously over IPC, so it
// must drop answers that belong to another project or that a pending checkout
// has made stale.
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { ProjectGitStatusResponse } from '../../src/shared/project-git/contracts'
import {
  type ProjectGitBranchWorkflowMetadata,
  useProjectGitBranchWorkflow,
} from '../../src/renderer/features/project-git/hooks/use-project-git-branch-workflow'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

function status(projectPath: string, currentBranch: string, metadata?: ProjectGitBranchWorkflowMetadata): ProjectGitStatusResponse {
  return {
    success: true, projectPath, isGitRepository: true, currentBranch, defaultBranch: 'main', dirtyFileCount: 0,
    branches: ['main', 'feature', 'dev'].map(name => ({ name, isCurrent: name === currentBranch, uncommittedFileCount: 0 })),
    ...metadata,
  }
}

let cleanup: (() => Promise<void>) | null = null
afterEach(async () => {
  await cleanup?.()
  cleanup = null
})

async function mount(projectPath: string) {
  const refreshes: Array<{ projectPath: string; metadata: ProjectGitBranchWorkflowMetadata }> = []
  const checkouts: Array<{ branchName: string; metadata: ProjectGitBranchWorkflowMetadata }> = []
  let workflow!: ReturnType<typeof useProjectGitBranchWorkflow>
  const rendered: Array<{ path: string; currentBranch: string | null }> = []
  // Stable callbacks, as the real callers memoize them.
  let currentPath = projectPath
  const callbacks = {
    onRefreshBranches: (metadata: ProjectGitBranchWorkflowMetadata) => { refreshes.push({ projectPath: currentPath, metadata }) },
    onCheckoutBranch: (branchName: string, metadata: ProjectGitBranchWorkflowMetadata) => { checkouts.push({ branchName, metadata }) },
    onCreateAndCheckoutBranch: () => {},
    onCommitAndCheckoutBranch: () => {},
  }
  function Harness({ path }: { path: string }) {
    currentPath = path
    workflow = useProjectGitBranchWorkflow({ projectPath: path, ...callbacks })
    rendered.push({ path, currentBranch: workflow.currentBranch })
    return null
  }
  vi.spyOn(console, 'debug').mockImplementation(() => {})
  const root = createRoot(document.createElement('div'))
  await act(async () => root.render(<Harness path={projectPath} />))
  cleanup = () => act(async () => root.unmount())
  return {
    refreshes, checkouts, rendered, get: () => workflow,
    setProject: (path: string) => act(async () => root.render(<Harness path={path} />)),
    respond: async (payload: ProjectGitStatusResponse) => {
      let result!: ReturnType<typeof workflow.handleStatusResponse>
      await act(async () => { result = workflow.handleStatusResponse(payload) })
      return result
    },
  }
}

it('a response for the previous project neither shows its branch nor lands in the new project', async () => {
  const view = await mount('/a')
  expect(view.refreshes.map(refresh => refresh.projectPath)).toEqual(['/a'])
  await view.respond(status('/a', 'feature', view.refreshes[0].metadata))
  expect(view.get().currentBranch).toBe('feature')

  // A second refresh for /a is in flight when the user switches to /b.
  await act(async () => { view.get().refreshBranches() })
  const staleRefresh = view.refreshes.at(-1)!
  expect(staleRefresh.projectPath).toBe('/a')
  await view.setProject('/b')
  // The cached /a status is not shown for /b, not even for the one render
  // before the switch resets it.
  expect(view.rendered.filter(render => render.path === '/b').map(render => render.currentBranch)).not.toContain('feature')
  expect(view.get().currentBranch).toBeNull()
  expect(view.get().hasResolvedBranchStatus).toBe(false)

  // The late /a answer is dropped, even if it reports the new path.
  expect(await view.respond(status('/a', 'feature', staleRefresh.metadata))).toEqual({ kind: 'ignored' })
  expect(await view.respond(status('/b', 'feature', staleRefresh.metadata))).toEqual({ kind: 'ignored' })
  expect(view.get().currentBranch).toBeNull()

  // /b's own refresh applies.
  const ownRefresh = view.refreshes.at(-1)!
  expect(ownRefresh.projectPath).toBe('/b')
  await view.respond(status('/b', 'dev', ownRefresh.metadata))
  expect(view.get().currentBranch).toBe('dev')
})

it('while a checkout is pending, refreshes and duplicate answers are dropped; the checkout answer applies once', async () => {
  const view = await mount('/repo')
  await view.respond(status('/repo', 'main', view.refreshes[0].metadata))

  // A refresh goes out, then the user picks a branch before it answers.
  await act(async () => { view.get().refreshBranches() })
  const refresh = view.refreshes.at(-1)!.metadata
  let selected!: ReturnType<typeof view.get>['selectBranch'] extends (...args: never[]) => infer R ? R : never
  await act(async () => { selected = view.get().selectBranch('dev') })
  expect(selected).toEqual({ kind: 'requested' })
  expect(view.checkouts.map(checkout => checkout.branchName)).toEqual(['dev'])
  expect(view.get().pendingBranchName).toBe('dev')
  expect(view.get().isSwitchingBranch).toBe(true)
  // A second pick while switching is refused.
  await act(async () => { selected = view.get().selectBranch('feature') })
  expect(selected).toEqual({ kind: 'noop' })

  // The older refresh reports the old branch: ignored, still switching.
  expect(await view.respond(status('/repo', 'main', refresh))).toEqual({ kind: 'ignored' })
  expect(view.get().isSwitchingBranch).toBe(true)
  expect(view.get().currentBranch).toBe('main')

  // The checkout's own answer applies and ends the switch.
  const checkout = view.checkouts[0].metadata
  expect(await view.respond(status('/repo', 'dev', checkout))).toEqual({ kind: 'handled', currentBranchMissing: false })
  expect(view.get().isSwitchingBranch).toBe(false)
  expect(view.get().currentBranch).toBe('dev')
  // A duplicate delivery of it is dropped.
  expect(await view.respond(status('/repo', 'main', checkout))).toEqual({ kind: 'ignored' })
  expect(view.get().currentBranch).toBe('dev')
})
