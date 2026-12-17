import assert from 'node:assert/strict'
import test from 'node:test'
import {
  resetTerminalDockTabs,
  updateTerminalDockTabs,
  type TerminalDockTabsEntry,
} from '../../src/renderer/features/terminal/terminal-dock-store'
import {
  buildRendererTerminalSessionKey,
  buildTerminalDockTabsKey,
  buildTerminalPageTabsKey,
} from '../../src/renderer/features/terminal/terminal-session-keys'

function readDockTabs(tabsKey: string): TerminalDockTabsEntry {
  let current: TerminalDockTabsEntry | null = null
  updateTerminalDockTabs(tabsKey, (entry) => {
    current = entry
    return entry
  })
  assert.ok(current)
  return current
}

test('split handoff resets the source dock to one fresh terminal without touching other docks', () => {
  const sourceKey = buildTerminalDockTabsKey({ scopeId: 'scope', conversationId: 'source', projectPath: '/repo' })
  const otherKey = buildTerminalDockTabsKey({ scopeId: 'scope', conversationId: 'other', projectPath: '/repo' })
  const movedTabs: TerminalDockTabsEntry = {
    tabs: [{ instanceId: 'moved-a', ordinal: 1 }, { instanceId: 'moved-b', ordinal: 2 }],
    activeInstanceId: 'moved-b',
    nextOrdinal: 3,
  }
  updateTerminalDockTabs(sourceKey, () => movedTabs)
  updateTerminalDockTabs(otherKey, () => movedTabs)

  resetTerminalDockTabs(sourceKey, 'fresh')

  assert.deepEqual(readDockTabs(sourceKey), {
    tabs: [{ instanceId: 'fresh', ordinal: 1 }],
    activeInstanceId: 'fresh',
    nextOrdinal: 2,
  })
  assert.equal(readDockTabs(otherKey), movedTabs)

  readDockTabs(sourceKey).tabs.push({ instanceId: 'leaked', ordinal: 2 })
  resetTerminalDockTabs(otherKey, 'fresh')
  assert.deepEqual(readDockTabs(otherKey).tabs, [{ instanceId: 'fresh', ordinal: 1 }],
    'a reset entry is not shared with a dock that was reset to the same instance id')
})

test('a split terminal page keys its tab list by the dock it came from and its own instance', () => {
  const dock = { scopeId: 'scope', conversationId: 'conversation', projectPath: '/repo' }
  const dockKey = buildTerminalDockTabsKey(dock)

  assert.equal(buildTerminalPageTabsKey({ ...dock, terminalInstanceId: 'term-1' }), `terminal-page:${dockKey}:term-1`)
  assert.notEqual(
    buildTerminalPageTabsKey({ ...dock, terminalInstanceId: 'term-1' }),
    buildTerminalPageTabsKey({ ...dock, terminalInstanceId: 'term-2' }),
  )
  assert.notEqual(buildTerminalPageTabsKey({ ...dock, terminalInstanceId: 'term-1' }), dockKey)
  assert.equal(buildRendererTerminalSessionKey({ ...dock, terminalInstanceId: 'term-1' }), `${dockKey}:term-1`)
  assert.equal(
    buildTerminalDockTabsKey({ scopeId: 'scope', conversationId: 'conversation', projectPath: '  ' }),
    buildTerminalDockTabsKey({ scopeId: 'scope', conversationId: 'conversation' }),
    'a dock without a project shares the home key',
  )
})
