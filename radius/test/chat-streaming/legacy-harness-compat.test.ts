import test from 'node:test'
import assert from 'node:assert/strict'

import {
  LEGACY_TOOL_NAME_TO_KIND,
  legacyToolKindForName,
  upgradeLegacyToolMetadata,
  legacyInterleavedModeForSource,
  legacySubagentBrandForToolName,
  resolveHarnessBrand,
} from '../../../packages/chat-core/src/agent/legacy-harness-compat.ts'
import type { ToolMetadata } from '../../../packages/chat-core/src/agent/types.ts'

test('legacy name table maps every journaled-era row identity', () => {
  assert.deepEqual(LEGACY_TOOL_NAME_TO_KIND, {
    task: 'subagent',
    agent: 'subagent',
    cursoragent: 'subagent',
    picompaction: 'compaction',
    compaction: 'compaction',
    skill: 'skill',
    enterplanmode: 'plan',
    exitplanmode: 'plan',
    askuserquestion: 'question',
  })
})

test('legacyToolKindForName is case-insensitive and undefined for ordinary tools', () => {
  assert.equal(legacyToolKindForName('Agent'), 'subagent')
  assert.equal(legacyToolKindForName('CursorAgent'), 'subagent')
  assert.equal(legacyToolKindForName('PiCompaction'), 'compaction')
  assert.equal(legacyToolKindForName('EnterPlanMode'), 'plan')
  assert.equal(legacyToolKindForName('Read'), undefined)
  assert.equal(legacyToolKindForName(undefined), undefined)
})

test('upgradeLegacyToolMetadata assigns the legacy kind and backfills provider', () => {
  const journaled: ToolMetadata = { kind: 'terminal', protocol: 'native', isExploreLike: false }
  const upgraded = upgradeLegacyToolMetadata('Agent', journaled, 'claude-code')
  assert.equal(upgraded?.kind, 'subagent')
  assert.equal(upgraded?.provider, 'claude-code')
})

test('upgradeLegacyToolMetadata mints metadata when the journaled event had none', () => {
  const upgraded = upgradeLegacyToolMetadata('task', undefined, 'pi')
  assert.deepEqual(upgraded, {
    kind: 'subagent',
    protocol: 'native',
    isExploreLike: false,
    provider: 'pi',
  })
})

test('upgradeLegacyToolMetadata never touches isExploreLike/background/protocol', () => {
  // Old OpenCode `task` rows are explore-like; journaled batch membership
  // must not change on upgrade.
  const journaled: ToolMetadata = {
    kind: 'search',
    protocol: 'opencode_wrapper',
    isExploreLike: true,
    background: true,
    command: 'noop',
  }
  const upgraded = upgradeLegacyToolMetadata('task', journaled, 'opencode')
  assert.equal(upgraded?.kind, 'subagent')
  assert.equal(upgraded?.isExploreLike, true)
  assert.equal(upgraded?.background, true)
  assert.equal(upgraded?.protocol, 'opencode_wrapper')
  assert.equal(upgraded?.command, 'noop')
})

test('upgradeLegacyToolMetadata is a no-op for kind-declared metadata', () => {
  const declared: ToolMetadata = {
    kind: 'subagent',
    protocol: 'native',
    isExploreLike: false,
    background: true,
    provider: 'cursor',
  }
  assert.equal(upgradeLegacyToolMetadata('CursorAgent', declared, 'cursor'), declared)
})

test('upgradeLegacyToolMetadata leaves ordinary tools alone apart from provider backfill', () => {
  const read: ToolMetadata = { kind: 'read', protocol: 'native', isExploreLike: true }
  const upgraded = upgradeLegacyToolMetadata('Read', read, 'claude-code')
  assert.equal(upgraded?.kind, 'read')
  assert.equal(upgraded?.provider, 'claude-code')
  // Already-stamped provider wins over the event source.
  const stamped: ToolMetadata = { ...read, provider: 'opencode' }
  assert.equal(upgradeLegacyToolMetadata('Read', stamped, 'claude-code'), stamped)
})

test('legacyInterleavedModeForSource mirrors the pre-capability adapter split', () => {
  for (const source of ['codex', 'codex-bridge', 'claude-code', 'opencode', 'pi']) {
    assert.equal(legacyInterleavedModeForSource(source), 'all')
  }
  assert.equal(legacyInterleavedModeForSource('cursor'), 'explore-and-edits')
  assert.equal(legacyInterleavedModeForSource('some-user-harness'), 'off')
  assert.equal(legacyInterleavedModeForSource(undefined), 'off')
})

test('legacySubagentBrandForToolName picks cursor only for the minted CursorAgent name', () => {
  assert.equal(legacySubagentBrandForToolName('CursorAgent'), 'cursor')
  assert.equal(legacySubagentBrandForToolName('Agent'), 'claude')
  assert.equal(legacySubagentBrandForToolName(undefined), 'claude')
})

test('resolveHarnessBrand: catalog brand wins for provenance-declared providers', () => {
  const catalog = (provider?: string) => (provider === 'claude-code' ? 'claude' : undefined)
  // Even a Cursor-looking name defers to the catalog once a provider exists.
  assert.equal(resolveHarnessBrand('claude-code', 'CursorAgent', catalog), 'claude')
})

test('resolveHarnessBrand: a provider the catalog has no brand for stays generic', () => {
  // The extensibility contract: an extension harness without a catalog brand
  // must resolve to undefined (generic mark), never fall into the legacy name
  // map — that map reads as Claude for almost any tool name.
  const catalog = (_provider?: string) => undefined
  assert.equal(resolveHarnessBrand('acme-harness', 'AcmeAgent', catalog), undefined)
  assert.equal(resolveHarnessBrand('acme-harness', 'AcmeAgent', undefined), undefined)
})

test('resolveHarnessBrand: provider-less rows keep the legacy name mapping', () => {
  assert.equal(resolveHarnessBrand(undefined, 'CursorAgent', () => undefined), 'cursor')
  assert.equal(resolveHarnessBrand(undefined, 'Task', () => undefined), 'claude')
})
