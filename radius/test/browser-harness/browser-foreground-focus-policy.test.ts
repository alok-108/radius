import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { RADIUS_AUTOMATION_CAPABILITIES } from '@sandbox-technologies/radius-cli/protocol'

import {
  AGENT_FOREGROUND_FOCUS_ERROR,
  automationCapabilitiesForAccess,
  isAgentForegroundCommand,
} from '../../src/main/features/automation/automation-access-policy.ts'
import { createBrowserMetaFacade } from '../../src/main/features/browser-harness/user-runtime/facades/browser.ts'

const repoRoot = join(import.meta.dirname, '../../..')

test('agent automation capabilities omit every foreground focus command', () => {
  const capabilities = automationCapabilitiesForAccess(RADIUS_AUTOMATION_CAPABILITIES, 'agent')

  assert.equal(capabilities['tabs.focus'], undefined)
  assert.equal(capabilities['windows.focus'], undefined)
  assert.equal(capabilities['tabs.open'], 1)
})

test('user automation capabilities preserve foreground focus commands', () => {
  const capabilities = automationCapabilitiesForAccess(RADIUS_AUTOMATION_CAPABILITIES, 'user')

  assert.equal(capabilities['tabs.focus'], 1)
  assert.equal(capabilities['windows.focus'], 1)
})

test('agent focus policy rejects tab and window focus without blocking page focus', () => {
  assert.equal(isAgentForegroundCommand({ resource: 'tab', verb: 'focus' }), true)
  assert.equal(isAgentForegroundCommand({ resource: 'window', verb: 'focus' }), true)
  assert.equal(isAgentForegroundCommand({ resource: 'tab', verb: 'open' }), true)
  assert.equal(isAgentForegroundCommand({
    resource: 'tab',
    verb: 'open',
    options: { background: true },
  }), false)
  assert.equal(isAgentForegroundCommand({ resource: 'tab', verb: 'navigate' }), false)
  assert.match(AGENT_FOREGROUND_FOCUS_ERROR, /cannot bring tabs or windows to the foreground/)
})

test('browser_run does not expose a tab foreground-focus primitive', () => {
  const { browser } = createBrowserMetaFacade({
    wc: {} as never,
    context: undefined,
    currentTab: { tabId: 'tab_1' },
    agentTabs: {
      open: async () => ({ ok: true, requestId: 'open', tab: null }),
      claim: async () => ({ ok: true, requestId: 'claim', tab: null }),
      release: async () => ({ ok: true, requestId: 'release', tab: null }),
      list: async () => ({ ok: true, requestId: 'list', tabs: [] }),
    },
  })
  const tabs = browser.tabs as Record<string, unknown>

  assert.equal('focus' in tabs, false)
  assert.equal(typeof tabs.claim, 'function')
  assert.equal(typeof tabs.release, 'function')
})

test('the browser harness skill tells agents they cannot foreground tabs', async () => {
  const skill = await readFile(join(repoRoot, 'radius/assets/default-skills/radius-browser-harness/SKILL.md'), 'utf8')

  assert.match(skill, /Browser-use agents cannot foreground tabs/)
})
