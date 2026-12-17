import assert from 'node:assert/strict'
import test from 'node:test'
import '../helpers/electron.ts'
import type { BrowserImportRecoveryDeps } from '../../src/main/features/profiles/import/browser-import-recovery.ts'

const { chooseBrowserImportRecovery } = await import('../../src/main/features/profiles/import/browser-import-recovery.ts')

function harness(previous: { operationId: string; state: string; recoveryRequired: boolean; matchesPlan?: boolean } | null, response = 0) {
  const dialogs: Array<{ buttons: string[]; detail: string; cancelId: number }> = []
  const deps = {
    dialog: { showMessageBox: async (options: typeof dialogs[number]) => { dialogs.push(options); return { response } } },
    findMatchingBrowserImport: () => previous ? { matchesPlan: true, ...previous } : null,
  } as unknown as BrowserImportRecoveryDeps
  return { dialogs, run: () => chooseBrowserImportRecovery({ profiles: [] }, deps) }
}

test('fresh import has no retry prompt; matching committed import requires an explicit reuse/copy/cancel choice', async () => {
  const fresh = harness(null)
  assert.equal((await fresh.run())?.operationId, undefined)
  assert.equal(fresh.dialogs.length, 0)
  for (const choice of [0, 1, 2]) {
    const h = harness({ operationId: 'saved-operation', state: 'complete', recoveryRequired: false }, choice)
    const result = await h.run()
    assert.equal(result?.operationId, choice === 0 ? 'saved-operation' : undefined)
    assert.equal(result === null, choice === 2)
    assert.equal(h.dialogs[0].cancelId, 2)
    assert.match(h.dialogs[0].detail, /does not replace or remove/)
  }
})

test('ambiguous writes are explained before a user elects to continue safe accounts', async () => {
  const h = harness({ operationId: 'saved-operation', state: 'attention', recoveryRequired: true })
  assert.equal((await h.run())?.operationId, 'saved-operation')
  assert.match(h.dialogs[0].detail, /unfinished writes will be skipped/)
  assert.equal(h.dialogs[0].buttons[0], 'Continue safe accounts')
})

test('changed source selections cannot resume or silently create duplicate accounts', async () => {
  for (const choice of [0, 1]) {
    const h = harness({ operationId: 'old-operation', state: 'complete', recoveryRequired: false, matchesPlan: false }, choice)
    const result = await h.run()
    assert.equal(result?.operationId, undefined)
    assert.equal(result === null, choice === 1)
    assert.equal(h.dialogs[0].cancelId, 1)
    assert.match(h.dialogs[0].detail, /cannot safely resume or merge/)
  }
})
