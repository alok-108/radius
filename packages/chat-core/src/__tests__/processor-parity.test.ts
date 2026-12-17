/**
 * Processor parity tests
 *
 * Originally written against `AgentRunProcessor.buildAgentItems` (a stateless
 * functional rebuild). After unifying on `IncrementalAgentProcessor`, these
 * cases now exercise the `buildAgentItemsOnce` wrapper which spins up a
 * throwaway processor instance per call. Identical output is expected — this
 * suite is the parity gate that justifies removing the duplicate processor.
 */
import { describe, it, expect } from 'vitest'
import { buildAgentItemsOnce as buildAgentItems, IncrementalAgentProcessor } from '../IncrementalAgentProcessor'
import type { AgentThinkingEvent, AgentToolCallEvent, AgentAssistantEvent, AgentEvent } from '../agent/types'
import type { ThinkingItem, AssistantItem, InterleavedExploreItem } from '../agent/output-types'

describe('processor parity (buildAgentItemsOnce vs IncrementalAgentProcessor)', () => {
  describe('buildAgentItemsOnce', () => {
    it('creates thinking item with isComplete=false for started subtype', () => {
      const events: AgentThinkingEvent[] = [
        {
          type: 'thinking',
          subtype: 'started',
          runId: 'run-1',
          text: '',
        },
      ]

      const items = buildAgentItems(events, { isStreaming: true })

      expect(items).toHaveLength(1)
      expect(items[0]).toMatchObject({
        kind: 'thinking',
        runId: 'run-1',
        text: '',
        isComplete: false,
      })
    })

    it('accumulates text from delta events', () => {
      const events: AgentThinkingEvent[] = [
        {
          type: 'thinking',
          subtype: 'started',
          runId: 'run-1',
          text: '',
        },
        {
          type: 'thinking',
          subtype: 'delta',
          runId: 'run-1',
          text: 'Hello ',
        },
        {
          type: 'thinking',
          subtype: 'delta',
          runId: 'run-1',
          text: 'world',
        },
      ]

      const items = buildAgentItems(events, { isStreaming: true })

      expect(items).toHaveLength(1)
      expect(items[0]).toMatchObject({
        kind: 'thinking',
        runId: 'run-1',
        text: 'Hello world',
        isComplete: false,
      })
    })

    it('carries memory citations onto assistant items', () => {
      const events: AgentAssistantEvent[] = [
        {
          type: 'assistant',
          runId: 'run-1',
          text: 'Here is the answer.',
          modelCallId: 'assistant-1',
          isFinal: true,
          memoryCitation: {
            entries: [
              {
                path: 'MEMORY.md',
                lineStart: 10,
                lineEnd: 12,
                note: 'workspace preference',
              },
            ],
            threadIds: ['scope:session'],
            basePath: '/tmp/memories',
          },
        },
      ]

      const items = buildAgentItems(events, { isStreaming: false })
      const assistantItems = items.filter(i => i.kind === 'assistant') as AssistantItem[]

      expect(assistantItems).toHaveLength(1)
      expect(assistantItems[0].memoryCitation).toEqual(events[0].memoryCitation)
    })

    it('marks thinking as complete on completed subtype', () => {
      const events: AgentThinkingEvent[] = [
        {
          type: 'thinking',
          subtype: 'started',
          runId: 'run-1',
          text: '',
        },
        {
          type: 'thinking',
          subtype: 'delta',
          runId: 'run-1',
          text: 'Thinking...',
        },
        {
          type: 'thinking',
          subtype: 'completed',
          runId: 'run-1',
          text: '',
        },
      ]

      const items = buildAgentItems(events)

      expect(items).toHaveLength(1)
      expect(items[0]).toMatchObject({
        kind: 'thinking',
        runId: 'run-1',
        text: 'Thinking...',
        isComplete: true,
      })
    })

    it('creates interleaved-explore for tool calls (codex only)', () => {
      // When codex sends tool calls, they should be grouped into an interleaved-explore item
      // This behavior is specific to the codex adapter
      const events: AgentEvent[] = [
        {
          type: 'tool_call',
          subtype: 'started',
          runId: 'run-1',
          callId: 'tool-1',
          toolName: 'Read',
          toolLabel: 'Reading file',
          args: { path: 'test.ts' },
        } as AgentToolCallEvent,
        {
          type: 'tool_call',
          subtype: 'completed',
          runId: 'run-1',
          callId: 'tool-1',
          toolName: 'Read',
          toolLabel: 'Reading file',
          result: { success: { content: 'file content' } },
        } as AgentToolCallEvent,
      ]

      const items = buildAgentItems(events, { isStreaming: true, adapterId: 'codex' })

      // Should have an interleaved-explore item with the tool inside
      const interleavedItems = items.filter((i) => i.kind === 'interleaved-explore')
      expect(interleavedItems).toHaveLength(1)

      const interleaved = interleavedItems[0] as InterleavedExploreItem
      expect(interleaved.items).toBeDefined()
      expect(interleaved.items.length).toBeGreaterThan(0)
      expect(interleaved.items.some(i => i.kind === 'tool')).toBe(true)
    })

    it('interleaves thinking and tool calls (codex only)', () => {
      // When thinking and tools arrive interleaved, they should be combined
      // into a single interleaved-explore item in chronological order
      // This behavior is specific to the codex adapter
      const events: AgentEvent[] = [
        {
          type: 'thinking',
          subtype: 'started',
          runId: 'run-1',
          text: '',
        } as AgentThinkingEvent,
        {
          type: 'thinking',
          subtype: 'delta',
          runId: 'run-1',
          text: 'Let me read that file',
        } as AgentThinkingEvent,
        {
          type: 'tool_call',
          subtype: 'started',
          runId: 'run-1',
          callId: 'tool-1',
          toolName: 'Read',
          toolLabel: 'Reading file',
          args: { path: 'test.ts' },
        } as AgentToolCallEvent,
        {
          type: 'tool_call',
          subtype: 'completed',
          runId: 'run-1',
          callId: 'tool-1',
          toolName: 'Read',
          toolLabel: 'Reading file',
          result: { success: { content: 'file content' } },
        } as AgentToolCallEvent,
      ]

      const items = buildAgentItems(events, { isStreaming: true, adapterId: 'codex' })

      // Should have an interleaved-explore item with both thinking segments and tools
      const interleavedItems = items.filter((i) => i.kind === 'interleaved-explore')
      expect(interleavedItems).toHaveLength(1)

      const interleaved = interleavedItems[0] as InterleavedExploreItem
      expect(interleaved.items).toBeDefined()
      // Should have both thinking segment and tool
      expect(interleaved.items.some(i => i.kind === 'thinking-segment')).toBe(true)
      expect(interleaved.items.some(i => i.kind === 'tool')).toBe(true)
      // Thinking should contain the text
      const thinkingSegment = interleaved.items.find(i => i.kind === 'thinking-segment')
      expect(thinkingSegment).toBeDefined()
      if (thinkingSegment && thinkingSegment.kind === 'thinking-segment') {
        expect(thinkingSegment.text).toBe('Let me read that file')
      }
    })

    // ========================================================================
    // ensureAssistant segment finalization (text stuttering fix)
    // ========================================================================

    it('finalizes previous assistant segment when modelCallId changes and text exists', () => {
      const events: AgentEvent[] = [
        {
          type: 'assistant',
          runId: 'run-1',
          text: 'First segment text',
          modelCallId: 'call-1',
          isFinal: false,
        } as AgentAssistantEvent,
        {
          type: 'tool_call',
          subtype: 'started',
          runId: 'run-1',
          callId: 'tool-1',
          toolName: 'Read',
          toolLabel: 'Reading',
          args: { path: 'file.ts' },
        } as AgentToolCallEvent,
        {
          type: 'tool_call',
          subtype: 'completed',
          runId: 'run-1',
          callId: 'tool-1',
          toolName: 'Read',
          toolLabel: 'Reading',
          result: { success: { content: 'data' } },
        } as AgentToolCallEvent,
        {
          type: 'assistant',
          runId: 'run-1',
          text: 'Second segment text',
          modelCallId: 'call-2',
          isFinal: false,
        } as AgentAssistantEvent,
      ]

      const items = buildAgentItems(events, { isStreaming: true })

      const assistantItems = items.filter(i => i.kind === 'assistant') as AssistantItem[]
      expect(assistantItems.length).toBeGreaterThanOrEqual(2)

      const first = assistantItems.find(a => a.segmentId === 'call-1')
      const second = assistantItems.find(a => a.segmentId === 'call-2')
      expect(first).toBeDefined()
      expect(second).toBeDefined()
      expect(first!.isFinal).toBe(true)
      expect(first!.text).toBe('First segment text')
      expect(second!.text).toBe('Second segment text')
    })

    it('remaps segmentId without finalization when active item has no text', () => {
      const events: AgentEvent[] = [
        {
          type: 'assistant',
          runId: 'run-1',
          text: '',
          modelCallId: 'call-a',
          isFinal: false,
        } as AgentAssistantEvent,
        {
          type: 'assistant',
          runId: 'run-1',
          text: 'Actual text',
          modelCallId: 'call-b',
          isFinal: false,
        } as AgentAssistantEvent,
      ]

      const items = buildAgentItems(events, { isStreaming: true })

      const assistantItems = items.filter(i => i.kind === 'assistant') as AssistantItem[]
      // Empty-text assistant event with different modelCallId should remap, not create two
      expect(assistantItems).toHaveLength(1)
      expect(assistantItems[0].segmentId).toBe('call-b')
      expect(assistantItems[0].text).toBe('Actual text')
    })

    it('returns existing item when modelCallId stays the same', () => {
      const events: AgentEvent[] = [
        {
          type: 'assistant',
          runId: 'run-1',
          text: 'Hello',
          modelCallId: 'call-x',
          isFinal: false,
        } as AgentAssistantEvent,
        {
          type: 'assistant',
          runId: 'run-1',
          text: 'Hello world',
          modelCallId: 'call-x',
          isFinal: false,
        } as AgentAssistantEvent,
      ]

      const items = buildAgentItems(events, { isStreaming: true })

      const assistantItems = items.filter(i => i.kind === 'assistant') as AssistantItem[]
      expect(assistantItems).toHaveLength(1)
      expect(assistantItems[0].segmentId).toBe('call-x')
      expect(assistantItems[0].text).toBe('Hello world')
    })

    // ========================================================================
    // Plan mode tool exclusion from interleaved batches
    // ========================================================================

    it('EnterPlanMode renders as standalone tool, not in interleaved-explore (claude-code)', () => {
      const events: AgentEvent[] = [
        {
          type: 'tool_call',
          subtype: 'started',
          runId: 'run-1',
          callId: 'tool-plan-1',
          toolName: 'EnterPlanMode',
          toolLabel: 'Entering plan mode',
          args: {},
        } as AgentToolCallEvent,
        {
          type: 'tool_call',
          subtype: 'completed',
          runId: 'run-1',
          callId: 'tool-plan-1',
          toolName: 'EnterPlanMode',
          toolLabel: 'Entering plan mode',
          result: { success: { message: 'Entered plan mode' } },
        } as AgentToolCallEvent,
      ]

      const items = buildAgentItems(events, { isStreaming: true, adapterId: 'claude-code' })

      // Should NOT appear in interleaved-explore
      const interleavedItems = items.filter(i => i.kind === 'interleaved-explore')
      const hasEnterPlanInInterleaved = interleavedItems.some(i => {
        const ie = i as InterleavedExploreItem
        return ie.items.some(sub => sub.kind === 'tool' && sub.toolName === 'EnterPlanMode')
      })
      expect(hasEnterPlanInInterleaved).toBe(false)

      // Should exist as a standalone tool item
      const toolItems = items.filter(i => i.kind === 'tool')
      expect(toolItems.some(t => t.toolName === 'EnterPlanMode')).toBe(true)
    })

    it('ExitPlanMode renders as standalone tool, not in interleaved-explore (claude-code)', () => {
      const events: AgentEvent[] = [
        {
          type: 'tool_call',
          subtype: 'started',
          runId: 'run-1',
          callId: 'tool-plan-2',
          toolName: 'ExitPlanMode',
          toolLabel: 'Exiting plan mode',
          args: { plan: 'Refactor auth' },
        } as AgentToolCallEvent,
        {
          type: 'tool_call',
          subtype: 'completed',
          runId: 'run-1',
          callId: 'tool-plan-2',
          toolName: 'ExitPlanMode',
          toolLabel: 'Exiting plan mode',
          result: { success: { message: 'Exited plan mode' } },
        } as AgentToolCallEvent,
      ]

      const items = buildAgentItems(events, { isStreaming: true, adapterId: 'claude-code' })

      const interleavedItems = items.filter(i => i.kind === 'interleaved-explore')
      const hasExitPlanInInterleaved = interleavedItems.some(i => {
        const ie = i as InterleavedExploreItem
        return ie.items.some(sub => sub.kind === 'tool' && sub.toolName === 'ExitPlanMode')
      })
      expect(hasExitPlanInInterleaved).toBe(false)

      const toolItems = items.filter(i => i.kind === 'tool')
      expect(toolItems.some(t => t.toolName === 'ExitPlanMode')).toBe(true)
    })

    it('explore tools (Read, Grep) are grouped in interleaved-explore (claude-code)', () => {
      const events: AgentEvent[] = [
        {
          type: 'tool_call',
          subtype: 'started',
          runId: 'run-1',
          callId: 'tool-read-1',
          toolName: 'Read',
          toolLabel: 'Reading',
          args: { path: 'index.ts' },
        } as AgentToolCallEvent,
        {
          type: 'tool_call',
          subtype: 'completed',
          runId: 'run-1',
          callId: 'tool-read-1',
          toolName: 'Read',
          toolLabel: 'Reading',
          result: { success: { content: 'file data' } },
        } as AgentToolCallEvent,
        {
          type: 'tool_call',
          subtype: 'started',
          runId: 'run-1',
          callId: 'tool-grep-1',
          toolName: 'Grep',
          toolLabel: 'Searching',
          args: { pattern: 'foo' },
        } as AgentToolCallEvent,
        {
          type: 'tool_call',
          subtype: 'completed',
          runId: 'run-1',
          callId: 'tool-grep-1',
          toolName: 'Grep',
          toolLabel: 'Searching',
          result: { success: { matches: [] } },
        } as AgentToolCallEvent,
      ]

      const items = buildAgentItems(events, { isStreaming: true, adapterId: 'claude-code' })

      const interleavedItems = items.filter(i => i.kind === 'interleaved-explore') as InterleavedExploreItem[]
      expect(interleavedItems.length).toBeGreaterThanOrEqual(1)

      const allToolsInBatches = interleavedItems.flatMap(ie => ie.items.filter(sub => sub.kind === 'tool'))
      expect(allToolsInBatches.some(t => t.toolName === 'Read')).toBe(true)
      expect(allToolsInBatches.some(t => t.toolName === 'Grep')).toBe(true)
    })

    it('edit tools are grouped in interleaved-explore (claude-code)', () => {
      const events: AgentEvent[] = [
        {
          type: 'tool_call',
          subtype: 'started',
          runId: 'run-1',
          callId: 'tool-edit-1',
          toolName: 'Edit',
          toolLabel: 'Editing',
          args: { path: 'index.ts', old_string: 'before', new_string: 'after' },
          tool: { kind: 'edit', protocol: 'native', isExploreLike: false },
        } as AgentToolCallEvent,
        {
          type: 'tool_call',
          subtype: 'completed',
          runId: 'run-1',
          callId: 'tool-edit-1',
          toolName: 'Edit',
          toolLabel: 'Editing',
          result: { success: { path: 'index.ts', diffString: '@@\n-before\n+after\n' } },
          tool: { kind: 'edit', protocol: 'native', isExploreLike: false },
        } as AgentToolCallEvent,
      ]

      const items = buildAgentItems(events, { isStreaming: true, adapterId: 'claude-code' })
      const interleavedItems = items.filter(i => i.kind === 'interleaved-explore') as InterleavedExploreItem[]
      const allToolsInBatches = interleavedItems.flatMap(ie => ie.items.filter(sub => sub.kind === 'tool'))

      expect(allToolsInBatches.some(t => t.toolName === 'Edit')).toBe(true)
      expect(items.some(i => i.kind === 'tool' && i.toolName === 'Edit')).toBe(false)
    })

    // ========================================================================
    // Bash tool rendering: hidden until command is known (flash fix)
    // ========================================================================

    it('Bash tool with no command is not rendered (explore-and-edits grouping)', () => {
      const events: AgentEvent[] = [
        {
          type: 'tool_call',
          subtype: 'started',
          runId: 'run-1',
          callId: 'bash-1',
          toolName: 'Bash',
          toolLabel: 'Running command',
          args: {},
        } as AgentToolCallEvent,
      ]

      const items = buildAgentItems(events, { isStreaming: true, interleavedToolGrouping: 'explore-and-edits' })

      const hasBashTool = items.some(
        i => i.kind === 'tool' && i.toolName === 'Bash'
      )
      expect(hasBashTool).toBe(false)

      const hasBashInInterleaved = items
        .filter(i => i.kind === 'interleaved-explore')
        .some(i => {
          const ie = i as InterleavedExploreItem
          return ie.items.some(sub => sub.kind === 'tool' && sub.toolName === 'Bash')
        })
      expect(hasBashInInterleaved).toBe(false)
    })

    it('Bash explore command is absorbed into interleaved batch (claude-code)', () => {
      const events: AgentEvent[] = [
        {
          type: 'tool_call',
          subtype: 'started',
          runId: 'run-1',
          callId: 'bash-1',
          toolName: 'Bash',
          toolLabel: 'Running command',
          args: {},
        } as AgentToolCallEvent,
        {
          type: 'tool_call',
          subtype: 'started',
          runId: 'run-1',
          callId: 'bash-1',
          toolName: 'Bash',
          toolLabel: 'Running command',
          args: { command: 'cat file.txt' },
        } as AgentToolCallEvent,
        {
          type: 'tool_call',
          subtype: 'completed',
          runId: 'run-1',
          callId: 'bash-1',
          toolName: 'Bash',
          toolLabel: 'Running command',
          result: { success: { output: 'file contents' } },
        } as AgentToolCallEvent,
      ]

      const items = buildAgentItems(events, { isStreaming: true, adapterId: 'claude-code' })

      const interleavedItems = items.filter(i => i.kind === 'interleaved-explore') as InterleavedExploreItem[]
      const hasBashInInterleaved = interleavedItems.some(ie =>
        ie.items.some(sub => sub.kind === 'tool' && sub.toolName === 'Bash')
      )
      expect(hasBashInInterleaved).toBe(true)

      const standaloneBash = items.some(
        i => i.kind === 'tool' && i.toolName === 'Bash'
      )
      expect(standaloneBash).toBe(false)
    })

    it('non-explore Bash command renders as standalone terminal (explore-and-edits grouping)', () => {
      const events: AgentEvent[] = [
        {
          type: 'tool_call',
          subtype: 'started',
          runId: 'run-1',
          callId: 'bash-1',
          toolName: 'Bash',
          toolLabel: 'Running command',
          args: {},
        } as AgentToolCallEvent,
        {
          type: 'tool_call',
          subtype: 'started',
          runId: 'run-1',
          callId: 'bash-1',
          toolName: 'Bash',
          toolLabel: 'Running command',
          args: { command: 'npm run build' },
        } as AgentToolCallEvent,
        {
          type: 'tool_call',
          subtype: 'completed',
          runId: 'run-1',
          callId: 'bash-1',
          toolName: 'Bash',
          toolLabel: 'Running command',
          result: { success: { output: 'built' } },
        } as AgentToolCallEvent,
      ]

      const items = buildAgentItems(events, { isStreaming: true, interleavedToolGrouping: 'explore-and-edits' })

      const standaloneBash = items.filter(
        i => i.kind === 'tool' && i.toolName === 'Bash'
      )
      expect(standaloneBash).toHaveLength(1)

      const hasBashInInterleaved = items
        .filter(i => i.kind === 'interleaved-explore')
        .some(i => {
          const ie = i as InterleavedExploreItem
          return ie.items.some(sub => sub.kind === 'tool' && sub.toolName === 'Bash')
        })
      expect(hasBashInInterleaved).toBe(false)
    })

    it('non-explore Bash command joins the interleaved batch (claude-code)', () => {
      const events: AgentEvent[] = [
        {
          type: 'tool_call',
          subtype: 'started',
          runId: 'run-1',
          callId: 'bash-1',
          toolName: 'Bash',
          toolLabel: 'Running command',
          args: {},
        } as AgentToolCallEvent,
        {
          type: 'tool_call',
          subtype: 'started',
          runId: 'run-1',
          callId: 'bash-1',
          toolName: 'Bash',
          toolLabel: 'Running command',
          args: { command: 'npm run build' },
        } as AgentToolCallEvent,
        {
          type: 'tool_call',
          subtype: 'completed',
          runId: 'run-1',
          callId: 'bash-1',
          toolName: 'Bash',
          toolLabel: 'Running command',
          result: { success: { output: 'built' } },
        } as AgentToolCallEvent,
      ]

      const items = buildAgentItems(events, { isStreaming: true, adapterId: 'claude-code' })

      const interleavedItems = items.filter(i => i.kind === 'interleaved-explore') as InterleavedExploreItem[]
      const hasBashInInterleaved = interleavedItems.some(ie =>
        ie.items.some(sub => sub.kind === 'tool' && sub.toolName === 'Bash')
      )
      expect(hasBashInInterleaved).toBe(true)

      const standaloneBash = items.some(
        i => i.kind === 'tool' && i.toolName === 'Bash'
      )
      expect(standaloneBash).toBe(false)
    })

    it('Bash explore command alongside Read tools shares the same batch (claude-code)', () => {
      const events: AgentEvent[] = [
        {
          type: 'tool_call',
          subtype: 'started',
          runId: 'run-1',
          callId: 'tool-read-1',
          toolName: 'Read',
          toolLabel: 'Reading',
          args: { path: 'index.ts' },
        } as AgentToolCallEvent,
        {
          type: 'tool_call',
          subtype: 'completed',
          runId: 'run-1',
          callId: 'tool-read-1',
          toolName: 'Read',
          toolLabel: 'Reading',
          result: { success: { content: 'data' } },
        } as AgentToolCallEvent,
        {
          type: 'tool_call',
          subtype: 'started',
          runId: 'run-1',
          callId: 'bash-1',
          toolName: 'Bash',
          toolLabel: 'Running command',
          args: {},
        } as AgentToolCallEvent,
        {
          type: 'tool_call',
          subtype: 'started',
          runId: 'run-1',
          callId: 'bash-1',
          toolName: 'Bash',
          toolLabel: 'Running command',
          args: { command: 'ls -la /path' },
        } as AgentToolCallEvent,
        {
          type: 'tool_call',
          subtype: 'completed',
          runId: 'run-1',
          callId: 'bash-1',
          toolName: 'Bash',
          toolLabel: 'Running command',
          result: { success: { output: 'dir listing' } },
        } as AgentToolCallEvent,
      ]

      const items = buildAgentItems(events, { isStreaming: true, adapterId: 'claude-code' })

      const interleavedItems = items.filter(i => i.kind === 'interleaved-explore') as InterleavedExploreItem[]
      expect(interleavedItems).toHaveLength(1)

      const batch = interleavedItems[0]
      const toolsInBatch = batch.items.filter(sub => sub.kind === 'tool')
      expect(toolsInBatch.some(t => t.toolName === 'Read')).toBe(true)
      expect(toolsInBatch.some(t => t.toolName === 'Bash')).toBe(true)
    })
  })

  // ========================================================================
  // Text-before-thinking ordering (promoteBeforeKey fix)
  // ========================================================================

  describe('text-before-thinking ordering', () => {
    it('text-before-thinking renders thinking first (opencode)', () => {
      const events: AgentEvent[] = [
        { type: 'assistant', runId: 'run-1', text: '\n\n', isFinal: false } as AgentAssistantEvent,
        { type: 'thinking', subtype: 'started', runId: 'run-1', text: '' } as AgentThinkingEvent,
        { type: 'thinking', subtype: 'delta', runId: 'run-1', text: 'reasoning about the problem' } as AgentThinkingEvent,
        { type: 'assistant', runId: 'run-1', text: 'Here is the response text that is long enough to close', isFinal: false } as AgentAssistantEvent,
      ]

      const items = buildAgentItems(events, { isStreaming: true, adapterId: 'opencode' })
      const kinds = items.map(i => i.kind)

      const exploreIdx = kinds.indexOf('interleaved-explore')
      const assistantIdx = kinds.indexOf('assistant')
      expect(exploreIdx).toBeGreaterThanOrEqual(0)
      expect(assistantIdx).toBeGreaterThan(exploreIdx)
    })

    it('text-before-thinking renders thinking first (claude-code)', () => {
      const events: AgentEvent[] = [
        { type: 'assistant', runId: 'run-1', text: '\n\n', isFinal: false } as AgentAssistantEvent,
        { type: 'thinking', subtype: 'started', runId: 'run-1', text: '' } as AgentThinkingEvent,
        { type: 'thinking', subtype: 'delta', runId: 'run-1', text: 'reasoning about the problem' } as AgentThinkingEvent,
        { type: 'assistant', runId: 'run-1', text: 'Here is the response text that is long enough to close', isFinal: false } as AgentAssistantEvent,
      ]

      const items = buildAgentItems(events, { isStreaming: true, adapterId: 'claude-code' })
      const kinds = items.map(i => i.kind)

      const exploreIdx = kinds.indexOf('interleaved-explore')
      const assistantIdx = kinds.indexOf('assistant')
      expect(exploreIdx).toBeGreaterThanOrEqual(0)
      expect(assistantIdx).toBeGreaterThan(exploreIdx)
    })

    it('normal order (thinking first) still works (opencode)', () => {
      const events: AgentEvent[] = [
        { type: 'thinking', subtype: 'started', runId: 'run-1', text: '' } as AgentThinkingEvent,
        { type: 'thinking', subtype: 'delta', runId: 'run-1', text: 'reasoning about the problem' } as AgentThinkingEvent,
        { type: 'assistant', runId: 'run-1', text: 'Here is the response text that is long enough to close', isFinal: false } as AgentAssistantEvent,
      ]

      const items = buildAgentItems(events, { isStreaming: true, adapterId: 'opencode' })
      const kinds = items.map(i => i.kind)

      expect(kinds[0]).toBe('interleaved-explore')
      expect(kinds[1]).toBe('assistant')
    })
  })

  // ========================================================================
  // Active-assistant finalization on new tool (jumbled-text regression)
  // ========================================================================

  describe('active-assistant finalization on new tool', () => {
    // Regression: OpenCode and Claude Code adapters emit assistant text events
    // WITHOUT a modelCallId across all chunks of a single turn. Without
    // finalizing the active assistant when a new tool arrives, post-tool
    // assistant deltas append to the SAME pre-tool item (lower key) and
    // visually render above the tools. Reproduces the event shape observed
    // in production logs that produced the jumbled "all text first, all
    // tools after" rendering.
    it('finalizes pre-tool assistant when new tool arrives (opencode)', () => {
      const events: AgentEvent[] = [
        // First chunk of assistant text — no modelCallId, like real OpenCode.
        { type: 'assistant', runId: 'run-1', text: 'Let me check the supporting pieces.', isFinal: false } as AgentAssistantEvent,
        // First tool — non-explore so it renders standalone (closes batch).
        { type: 'tool_call', subtype: 'started', runId: 'run-1', callId: 'tool-1', toolName: 'Write', toolLabel: 'Writing file', args: { filePath: 'a.ts', content: 'x' } } as AgentToolCallEvent,
        { type: 'tool_call', subtype: 'completed', runId: 'run-1', callId: 'tool-1', toolName: 'Write', toolLabel: 'Writing file', result: { success: { wrote: true } } } as AgentToolCallEvent,
        // Post-tool text continuation — without finalization this would
        // concatenate into the pre-tool assistant item.
        { type: 'assistant', runId: 'run-1', text: 'Now wire the home page.', isFinal: false } as AgentAssistantEvent,
        // Second tool — same pattern.
        { type: 'tool_call', subtype: 'started', runId: 'run-1', callId: 'tool-2', toolName: 'Write', toolLabel: 'Writing file', args: { filePath: 'b.ts', content: 'y' } } as AgentToolCallEvent,
        { type: 'tool_call', subtype: 'completed', runId: 'run-1', callId: 'tool-2', toolName: 'Write', toolLabel: 'Writing file', result: { success: { wrote: true } } } as AgentToolCallEvent,
        // Final text after the second tool.
        { type: 'assistant', runId: 'run-1', text: 'Done.', isFinal: false } as AgentAssistantEvent,
      ]

      const items = buildAgentItems(events, { isStreaming: true, adapterId: 'opencode' })

      // Three distinct assistant items, one per text chunk.
      const assistantItems = items.filter(i => i.kind === 'assistant') as AssistantItem[]
      expect(assistantItems.length).toBe(3)
      expect(assistantItems[0].text).toBe('Let me check the supporting pieces.')
      expect(assistantItems[1].text).toBe('Now wire the home page.')
      expect(assistantItems[2].text).toBe('Done.')

      // Tool items appear BETWEEN the assistant items in the final list,
      // not all bunched at the end after a concatenated mega-text.
      const kinds = items.map(i => i.kind)
      const firstAssistantIdx = kinds.indexOf('assistant')
      const lastAssistantIdx = kinds.lastIndexOf('assistant')
      const firstToolOrBatchIdx = kinds.findIndex(
        k => k === 'tool' || k === 'interleaved-explore'
      )
      expect(firstToolOrBatchIdx).toBeGreaterThan(firstAssistantIdx)
      expect(firstToolOrBatchIdx).toBeLessThan(lastAssistantIdx)
    })

    it('finalizes pre-tool assistant when new tool arrives (claude-code)', () => {
      const events: AgentEvent[] = [
        { type: 'assistant', runId: 'run-1', text: 'Reading the relevant files.', isFinal: false } as AgentAssistantEvent,
        { type: 'tool_call', subtype: 'started', runId: 'run-1', callId: 'cc-tool-1', toolName: 'Read', toolLabel: 'Reading', args: { path: 'a.ts' } } as AgentToolCallEvent,
        { type: 'tool_call', subtype: 'completed', runId: 'run-1', callId: 'cc-tool-1', toolName: 'Read', toolLabel: 'Reading', result: { success: { content: 'data' } } } as AgentToolCallEvent,
        { type: 'assistant', runId: 'run-1', text: 'Now editing one of them.', isFinal: false } as AgentAssistantEvent,
        { type: 'tool_call', subtype: 'started', runId: 'run-1', callId: 'cc-tool-2', toolName: 'Edit', toolLabel: 'Editing', args: { path: 'a.ts', old_string: 'x', new_string: 'y' } } as AgentToolCallEvent,
        { type: 'tool_call', subtype: 'completed', runId: 'run-1', callId: 'cc-tool-2', toolName: 'Edit', toolLabel: 'Editing', result: { success: { ok: true } } } as AgentToolCallEvent,
        { type: 'assistant', runId: 'run-1', text: 'Done.', isFinal: false } as AgentAssistantEvent,
      ]

      const items = buildAgentItems(events, { isStreaming: true, adapterId: 'claude-code' })

      const assistantItems = items.filter(i => i.kind === 'assistant') as AssistantItem[]
      expect(assistantItems.length).toBe(3)
      expect(assistantItems[0].text).toBe('Reading the relevant files.')
      expect(assistantItems[1].text).toBe('Now editing one of them.')
      expect(assistantItems[2].text).toBe('Done.')
    })

    // Radius native tools (screenshot, navigate, scroll) must render as
    // standalone chat items, not get sucked into an interleaved-explore batch
    // alongside MCP tool calls. For codex/opencode adapters every non-edit
    // non-task non-plan tool is normally added to the current batch, so this
    // exception has to fire explicitly.
    it('Radius native tools render standalone, not bundled into explore (opencode)', () => {
      const events: AgentEvent[] = [
        // A normal MCP tool to open an explore batch.
        { type: 'tool_call', subtype: 'started', runId: 'run-1', callId: 'mcp-1', toolName: 'CallMcpTool', toolLabel: 'Calling MCP', args: { server: 's', toolName: 't' } } as AgentToolCallEvent,
        { type: 'tool_call', subtype: 'completed', runId: 'run-1', callId: 'mcp-1', toolName: 'CallMcpTool', toolLabel: 'Calling MCP', result: { success: 'ok' } } as AgentToolCallEvent,
        // Now a Radius native tool — should close the batch and render standalone.
        { type: 'tool_call', subtype: 'started', runId: 'run-1', callId: 'shot-1', toolName: 'mcp__inspector__screenshot', toolLabel: 'Taking screenshot', args: {} } as AgentToolCallEvent,
        { type: 'tool_call', subtype: 'completed', runId: 'run-1', callId: 'shot-1', toolName: 'mcp__inspector__screenshot', toolLabel: 'Taking screenshot', result: { success: { image: 'b64' } } } as AgentToolCallEvent,
      ]

      const items = buildAgentItems(events, { isStreaming: true, adapterId: 'opencode' })

      // Screenshot should NOT live inside any interleaved-explore.
      const interleavedItems = items.filter(i => i.kind === 'interleaved-explore') as InterleavedExploreItem[]
      const screenshotInBatch = interleavedItems.some(ie =>
        ie.items.some(sub => sub.kind === 'tool' && sub.toolName === 'mcp__inspector__screenshot')
      )
      expect(screenshotInBatch).toBe(false)

      // It should appear as a standalone tool item.
      const standaloneScreenshot = items.some(
        i => i.kind === 'tool' && i.toolName === 'mcp__inspector__screenshot'
      )
      expect(standaloneScreenshot).toBe(true)
    })

    it('Radius navigate tool renders standalone (codex)', () => {
      const events: AgentEvent[] = [
        { type: 'tool_call', subtype: 'started', runId: 'run-1', callId: 'nav-1', toolName: 'mcp__inspector__navigate', toolLabel: 'Navigating', args: { url: 'https://example.com' } } as AgentToolCallEvent,
        { type: 'tool_call', subtype: 'completed', runId: 'run-1', callId: 'nav-1', toolName: 'mcp__inspector__navigate', toolLabel: 'Navigating', result: { success: { url: 'https://example.com' } } } as AgentToolCallEvent,
      ]

      const items = buildAgentItems(events, { isStreaming: true, adapterId: 'codex' })

      const interleavedItems = items.filter(i => i.kind === 'interleaved-explore') as InterleavedExploreItem[]
      const navigateInBatch = interleavedItems.some(ie =>
        ie.items.some(sub => sub.kind === 'tool' && sub.toolName === 'mcp__inspector__navigate')
      )
      expect(navigateInBatch).toBe(false)

      const standaloneNavigate = items.some(
        i => i.kind === 'tool' && i.toolName === 'mcp__inspector__navigate'
      )
      expect(standaloneNavigate).toBe(true)
    })

    // Regression guard: the old AgentRunProcessor only finalized when the
    // active assistant had non-empty text. Preserve that — an empty active
    // assistant should not be prematurely finalized when a tool arrives,
    // otherwise empty bubbles accumulate.
    it('does NOT finalize an empty active assistant when a new tool arrives', () => {
      const events: AgentEvent[] = [
        // Empty-text assistant event — this is a no-op; ensureAssistant returns
        // early before allocating an item, so the active map stays empty.
        { type: 'assistant', runId: 'run-1', text: '', isFinal: false } as AgentAssistantEvent,
        { type: 'tool_call', subtype: 'started', runId: 'run-1', callId: 'tool-1', toolName: 'Read', toolLabel: 'Reading', args: { path: 'a.ts' } } as AgentToolCallEvent,
        { type: 'tool_call', subtype: 'completed', runId: 'run-1', callId: 'tool-1', toolName: 'Read', toolLabel: 'Reading', result: { success: { content: 'data' } } } as AgentToolCallEvent,
        { type: 'assistant', runId: 'run-1', text: 'Now I see it.', isFinal: false } as AgentAssistantEvent,
      ]

      const items = buildAgentItems(events, { isStreaming: true, adapterId: 'opencode' })

      // Only ONE assistant item (the post-tool one) — no empty bubble was
      // created for the leading empty-text event.
      const assistantItems = items.filter(i => i.kind === 'assistant') as AssistantItem[]
      expect(assistantItems.length).toBe(1)
      expect(assistantItems[0].text).toBe('Now I see it.')
    })
  })

  // ========================================================================
  // Cross-processor consistency
  // ========================================================================

  describe('cross-processor consistency', () => {
    it('both processors produce the same ordering for text-before-thinking', () => {
      const events: AgentEvent[] = [
        { type: 'assistant', runId: 'run-1', text: '\n\n', isFinal: false } as AgentAssistantEvent,
        { type: 'thinking', subtype: 'started', runId: 'run-1', text: '' } as AgentThinkingEvent,
        { type: 'thinking', subtype: 'delta', runId: 'run-1', text: 'reasoning about the problem' } as AgentThinkingEvent,
        { type: 'assistant', runId: 'run-1', text: 'Here is the response text that is long enough to close', isFinal: false } as AgentAssistantEvent,
      ]

      const arpItems = buildAgentItems(events, { isStreaming: true, adapterId: 'opencode' })
      const arpKinds = arpItems.map(i => i.kind)

      const processor = new IncrementalAgentProcessor()
      const iapResult = processor.processEvents(events, { adapterId: 'opencode', isStreaming: true })
      const iapKinds = iapResult.items.map(i => i.kind)

      expect(arpKinds).toEqual(iapKinds)
    })

    it('both processors produce the same ordering for normal thinking-first', () => {
      const events: AgentEvent[] = [
        { type: 'thinking', subtype: 'started', runId: 'run-1', text: '' } as AgentThinkingEvent,
        { type: 'thinking', subtype: 'delta', runId: 'run-1', text: 'reasoning about the problem' } as AgentThinkingEvent,
        { type: 'assistant', runId: 'run-1', text: 'Here is the response text that is long enough to close', isFinal: false } as AgentAssistantEvent,
      ]

      const arpItems = buildAgentItems(events, { isStreaming: true, adapterId: 'opencode' })
      const arpKinds = arpItems.map(i => i.kind)

      const processor = new IncrementalAgentProcessor()
      const iapResult = processor.processEvents(events, { adapterId: 'opencode', isStreaming: true })
      const iapKinds = iapResult.items.map(i => i.kind)

      expect(arpKinds).toEqual(iapKinds)
    })
  })
})
