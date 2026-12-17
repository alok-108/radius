import { searchQueryFromShellCommand, summarizeShellCommand } from '../../../../packages/chat-core/src/agent/shell-command-summary.ts'
import { CodexCanonicalEventNormalizer } from '../../../src/main/lib/codex/codex-canonical-events.ts'

const mode = process.argv[2]

async function main() {
  // Load the actual React view before announcing readiness. The deadline in
  // the parent measures synchronous label/render work, not module loading.
  const render = mode === 'ui'
    ? await Promise.all([
      import('react'),
      import('react-dom/server'),
      import('../../../../packages/chat-ui/src/agent-items/SharedInterleavedExploreView.tsx'),
    ])
    : undefined

  process.once('message', (message: { command: string }) => {
    const { command } = message
    const start = performance.now()
    let result: unknown
    if (mode === 'extract') {
      result = { query: searchQueryFromShellCommand(command), summary: summarizeShellCommand(command) }
    } else if (mode === 'ui' && render) {
      const [React, { renderToStaticMarkup }, { SharedInterleavedExploreView }] = render
      const tool = {
        kind: 'tool' as const, key: 'tool-1', runId: 'turn-1', callId: 'call-1',
        label: 'Running command', status: 'streaming' as const, toolName: 'Bash',
        tool: { kind: 'terminal' as const, protocol: 'bash' as const, isExploreLike: true, command },
        payload: { args: { command }, streamingOutput: 'matching output' },
      }
      result = { html: renderToStaticMarkup(React.createElement(SharedInterleavedExploreView, {
        item: { kind: 'interleaved-explore', key: 'work-1', runId: 'turn-1', isActive: true, items: [tool] },
        isStreaming: true,
      })) }
    } else {
      const normalizer = new CodexCanonicalEventNormalizer('turn-1')
      const item = {
        id: 'call-1', type: 'commandExecution', command, cwd: '/tmp',
        commandActions: [{ type: 'unknown', command }],
      }
      const events = [
        ...normalizer.normalize({ method: 'item/started', params: { item } }),
        ...normalizer.normalize({ method: 'item/commandExecution/outputDelta', params: { itemId: item.id, delta: 'matching output' } }),
        ...normalizer.normalize({ method: 'item/completed', params: { item: { ...item, status: 'completed', exitCode: 0, aggregatedOutput: 'matching output' } } }),
      ]
      // Another conversation uses the same worker event loop. A stall above
      // prevents this second turn from ever getting its started event.
      const otherTurn = new CodexCanonicalEventNormalizer('turn-2')
      const next = otherTurn.normalize({ method: 'item/started', params: { item: { id: 'call-2', type: 'commandExecution', command: 'printf ready' } } })
      result = { events, next }
    }
    process.send?.({ result, elapsedMs: performance.now() - start }, () => process.disconnect())
  })
  process.send?.({ ready: true })
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
  process.disconnect()
})
