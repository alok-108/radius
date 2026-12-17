import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { importedTabsSnapshotToTabSessionSnapshot } from '../../src/shared/profiles/imported-tabs-session'
import { contentViewRuntimeProfileOptions } from '../../src/renderer/features/tabs/runtime/content-view-runtime-profile-options'

const ts: typeof import('typescript') = createRequire(import.meta.url)('typescript')
const code = ts.transpileModule(readFileSync(new URL(
  '../../src/renderer/features/tabs/hooks/use-browser-tab-runtime.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

test('empty imported Spaces never inherit the profile-wide pending import snapshot', () => {
  const archive = { version: 1, tabs: [{ url: 'https://one.test' }, { url: 'https://two.test' }], groups: [], activeTabIndex: 0 }
  const profile = { id: 'imported-arc', partition: 'persist:profile-imported-arc', pendingImportedTabsSnapshot: archive }
  const inputs: Array<Record<string, unknown>> = []
  let consumed = 0
  const modules: Record<string, unknown> = {
    react: { useMemo: (fn: () => unknown) => fn(), useCallback: (fn: unknown) => fn },
    '@renderer/features/chat/host/hooks/use-agent-auth-statuses': { useAgentAuthStatuses: () => ({ statuses: [] }) },
    '@renderer/features/chat/tab-restore/use-chat-tab-restore': { useChatTabRestore: () => ({}) },
    '@renderer/features/profiles/hooks/use-current-profile': { useCurrentProfile: () => profile },
    '@renderer/features/profiles/lib/profile-window-actions': { consumePendingImportedTabs: () => { consumed++ } },
    '@renderer/features/settings/hooks/use-settings-preferences-snapshot': { useSettingsPreferencesSnapshot: () => ({}) },
    '@renderer/features/tabs/runtime/content-view-runtime-profile-options': { contentViewRuntimeProfileOptions },
    '@renderer/features/tabs/runtime/newtab-presentation-seed': { buildNewtabPresentationSeed: () => null },
    '@shared/profiles/imported-tabs-session': { importedTabsSnapshotToTabSessionSnapshot },
    '@shared/internal-pages/urls': { NEWTAB_URL: 'radius://chat/' },
    './use-contentview-runtime': { useContentViewRuntime: (input: Record<string, unknown>) => { inputs.push(input); return {} } },
  }
  const exports: { useBrowserTabRuntime?: () => unknown } = {}
  runInNewContext(code, { exports, window: { browserShell: { hasPendingTabTearOut: () => false } },
    require: (id: string) => { assert.ok(id in modules, id); return modules[id] } })
  // Two same-profile windows and a restarted renderer all have the same
  // archive, but only constructor-owned native sessions may restore tabs.
  for (let run = 0; run < 3; run++) exports.useBrowserTabRuntime?.()
  assert.equal(inputs.length, 3)
  for (const input of inputs) {
    assert.equal(input.enabled, true)
    assert.equal(input.partition, profile.partition)
    assert.equal(input.restoreSnapshot, undefined)
    assert.equal(typeof input.onRestoreSnapshotConsumed, 'function')
  }
  assert.equal(consumed, 0)
  assert.equal(profile.pendingImportedTabsSnapshot, archive)
  // A successful native adoption must still acknowledge the pending import,
  // so opening a later window cannot replay it. Empty startup does not call it.
  ;(inputs[0].onRestoreSnapshotConsumed as () => void)()
  assert.equal(consumed, 1)
})
