import { describe, it, expect } from 'vitest'
import { claudeCodeAdapter } from '../claude-code'

describe('ClaudeCodeAdapter — Skill tool mappings', () => {
  describe('getToolKind', () => {
    it('maps "Skill" to "skill"', () => {
      expect(claudeCodeAdapter.getToolKind('Skill')).toBe('skill')
    })

    it('maps "Read" to "read"', () => {
      expect(claudeCodeAdapter.getToolKind('Read')).toBe('read')
    })

    it('maps "Edit" to "edit"', () => {
      expect(claudeCodeAdapter.getToolKind('Edit')).toBe('edit')
    })

    it('maps "Write" to "write"', () => {
      expect(claudeCodeAdapter.getToolKind('Write')).toBe('write')
    })

    it('maps "Grep" to "grep"', () => {
      expect(claudeCodeAdapter.getToolKind('Grep')).toBe('grep')
    })

    it('maps "Task" to "subagent"', () => {
      expect(claudeCodeAdapter.getToolKind('Task')).toBe('subagent')
    })

    it('maps "Bash" to "terminal"', () => {
      expect(claudeCodeAdapter.getToolKind('Bash')).toBe('terminal')
    })

    it('maps "WebFetch" to "browser"', () => {
      expect(claudeCodeAdapter.getToolKind('WebFetch')).toBe('browser')
    })

    it('maps "WebSearch" to "search"', () => {
      expect(claudeCodeAdapter.getToolKind('WebSearch')).toBe('search')
    })

    it('maps "Glob" to "ls"', () => {
      expect(claudeCodeAdapter.getToolKind('Glob')).toBe('ls')
    })

    it('maps "EnterPlanMode" to "plan"', () => {
      expect(claudeCodeAdapter.getToolKind('EnterPlanMode')).toBe('plan')
    })

    it('maps "ExitPlanMode" to "plan"', () => {
      expect(claudeCodeAdapter.getToolKind('ExitPlanMode')).toBe('plan')
    })
  })

  describe('getToolLabel', () => {
    it('returns "Reading skill" for Skill tool', () => {
      const kind = claudeCodeAdapter.getToolKind('Skill')
      expect(claudeCodeAdapter.getToolLabel('Skill', kind)).toBe('Reading skill')
    })

    it('returns "Reading" for Read tool', () => {
      const kind = claudeCodeAdapter.getToolKind('Read')
      expect(claudeCodeAdapter.getToolLabel('Read', kind)).toBe('Reading')
    })

    it('returns "Editing" for Edit tool', () => {
      const kind = claudeCodeAdapter.getToolKind('Edit')
      expect(claudeCodeAdapter.getToolLabel('Edit', kind)).toBe('Editing')
    })

    it('returns "Writing" for Write tool', () => {
      const kind = claudeCodeAdapter.getToolKind('Write')
      expect(claudeCodeAdapter.getToolLabel('Write', kind)).toBe('Writing')
    })

    it('returns "Running command" for Bash tool', () => {
      const kind = claudeCodeAdapter.getToolKind('Bash')
      expect(claudeCodeAdapter.getToolLabel('Bash', kind)).toBe('Running command')
    })

    it('returns "Running subtask" for Task tool', () => {
      const kind = claudeCodeAdapter.getToolKind('Task')
      expect(claudeCodeAdapter.getToolLabel('Task', kind)).toBe('Running subtask')
    })

    it('returns "Searching" for Grep tool', () => {
      const kind = claudeCodeAdapter.getToolKind('Grep')
      expect(claudeCodeAdapter.getToolLabel('Grep', kind)).toBe('Searching')
    })

    it('returns "Fetching page" for WebFetch tool', () => {
      const kind = claudeCodeAdapter.getToolKind('WebFetch')
      expect(claudeCodeAdapter.getToolLabel('WebFetch', kind)).toBe('Fetching page')
    })

    it('returns "Searching web" for WebSearch tool', () => {
      const kind = claudeCodeAdapter.getToolKind('WebSearch')
      expect(claudeCodeAdapter.getToolLabel('WebSearch', kind)).toBe('Searching web')
    })

    it('returns "Entering plan mode" for EnterPlanMode tool', () => {
      const kind = claudeCodeAdapter.getToolKind('EnterPlanMode')
      expect(claudeCodeAdapter.getToolLabel('EnterPlanMode', kind)).toBe('Entering plan mode')
    })

    it('returns "Exiting plan mode" for ExitPlanMode tool', () => {
      const kind = claudeCodeAdapter.getToolKind('ExitPlanMode')
      expect(claudeCodeAdapter.getToolLabel('ExitPlanMode', kind)).toBe('Exiting plan mode')
    })

    it('falls back to kind-based label for unknown tool name', () => {
      // Unknown tool name should fall through to kind-based label
      expect(claudeCodeAdapter.getToolLabel('SomeMysteryTool', 'read')).toBe('Reading')
    })

    it('falls back to "Running tool" for completely unknown tool', () => {
      expect(claudeCodeAdapter.getToolLabel('SomeMysteryTool', 'unknown')).toBe('Running tool')
    })
  })
})
