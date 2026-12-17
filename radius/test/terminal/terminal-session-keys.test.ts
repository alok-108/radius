import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildDockTerminalAutomationContext,
  buildNewtabTerminalScopeId,
} from '../../src/renderer/features/terminal/terminal-session-keys.ts'

test('a new-tab or chat terminal is scoped to its browser tab, so a remount finds the same PTYs', () => {
  assert.equal(buildNewtabTerminalScopeId(42, 'newtab-terminal-mount-a'), 'newtab-terminal-tab-42')
  assert.equal(
    buildNewtabTerminalScopeId(42, 'newtab-terminal-mount-b'),
    buildNewtabTerminalScopeId(42, 'newtab-terminal-mount-a'),
    'two mounts of the same tab share a scope',
  )
  assert.equal(buildNewtabTerminalScopeId(0, 'fallback'), 'newtab-terminal-tab-0', 'tab id 0 is a real tab')
  assert.notEqual(buildNewtabTerminalScopeId(7, 'x'), buildNewtabTerminalScopeId(8, 'x'))
  assert.equal(buildNewtabTerminalScopeId(null, 'fallback'), 'fallback')
  assert.equal(buildNewtabTerminalScopeId(undefined, 'fallback'), 'fallback')
})

test('a dock terminal tells main which tab and group own it, for the radius CLI', () => {
  assert.deepEqual(buildDockTerminalAutomationContext({ browserTabId: 12, groupId: 'group-a' }), { groupId: 'group-a', tabId: 'tab_12' })
  assert.deepEqual(buildDockTerminalAutomationContext({ browserTabId: 0 }), { tabId: 'tab_0' })
  assert.deepEqual(buildDockTerminalAutomationContext({ groupId: 'group-a' }), { groupId: 'group-a' })
  assert.deepEqual(buildDockTerminalAutomationContext({ browserTabId: 3, groupId: null }), { tabId: 'tab_3' })
  assert.equal(buildDockTerminalAutomationContext({}), undefined)
  assert.equal(buildDockTerminalAutomationContext({ groupId: '' }), undefined)
})
