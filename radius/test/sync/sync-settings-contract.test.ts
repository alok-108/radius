import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import '../helpers/electron.ts'
import { normalizeSettingsSection, getNativeToolbarItemIdForSection } from '../../src/shared/settings/registry'
import type { SyncSettingsActionDeps } from '../../src/main/features/sync/sync-settings.ts'

// Runs the real Sync settings actions. Only the OS dialogs and the sync
// service are fakes; the recovery file is really written and read.
const { handleSyncSettingsAction } = await import('../../src/main/features/sync/sync-settings.ts')

const recovery = { version: 1, account: 'workos:fixture', key: 'fixture-recovery-key' }

async function harness(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'radius-sync-settings-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, 'Radius Sync Recovery.radius-sync')
  const calls: unknown[][] = []
  const state = { exported: recovery as object, saveCanceled: false }
  const deps = {
    browserSync: {
      exportRecovery: async () => state.exported,
      recovery: async (mode: string, value?: unknown) => { calls.push(['recovery', mode, value]); return value ?? recovery },
      enroll: async (mode: string, value: unknown) => { calls.push(['enroll', mode, value]) },
    },
    dialog: {
      showMessageBox: async () => ({ response: 1 }),
      showSaveDialog: async () => ({ canceled: state.saveCanceled, filePath: file }),
      showOpenDialog: async (options: unknown) => { calls.push(['open', options]); return { canceled: false, filePaths: [file] } },
    },
  } as unknown as SyncSettingsActionDeps
  const run = (operation: 'create' | 'export' | 'join') => handleSyncSettingsAction({ type: 'browser-sync', operation }, deps)
  return { file, calls, state, run }
}

test('Sync has a native settings pane, and old Devices links open it', () => {
  assert.equal(normalizeSettingsSection('sync'), 'sync')
  assert.equal(normalizeSettingsSection('devices'), 'sync')
  assert.equal(getNativeToolbarItemIdForSection('sync'), 'sync')
})

test('the recovery file is readable only by the user and never replaces an existing one', async t => {
  const h = await harness(t)
  await h.run('export')
  assert.deepEqual(JSON.parse(await readFile(h.file, 'utf8')), recovery)
  assert.equal((await stat(h.file)).mode & 0o777, 0o600)

  h.state.exported = { ...recovery, key: 'another-recovery-key' }
  await assert.rejects(h.run('export'), { code: 'EEXIST' })
  assert.deepEqual(JSON.parse(await readFile(h.file, 'utf8')), recovery, 'the first key is still the one on disk')
})

test('turning sync on enrolls only once the recovery file has been saved', async t => {
  const h = await harness(t)
  h.state.saveCanceled = true
  await h.run('create')
  assert.deepEqual(h.calls, [['recovery', 'create', undefined]], 'no enrollment without a saved recovery file')
  await assert.rejects(stat(h.file), { code: 'ENOENT' })

  h.state.saveCanceled = false
  h.calls.length = 0
  await h.run('create')
  assert.deepEqual(JSON.parse(await readFile(h.file, 'utf8')), recovery)
  assert.deepEqual(h.calls, [['recovery', 'create', undefined], ['enroll', 'create', recovery]])
})

test('joining reads the one recovery file the user chose and rejects anything that is not one', async t => {
  const h = await harness(t)
  await writeFile(h.file, JSON.stringify(recovery))
  await h.run('join')
  const [open, ...rest] = h.calls
  assert.deepEqual((open[1] as { properties: string[] }).properties, ['openFile'], 'one file: no folders, no multiple selection')
  assert.deepEqual(rest, [['recovery', 'join', recovery], ['enroll', 'join', recovery]])

  for (const contents of ['not a recovery file', JSON.stringify({ ...recovery, padding: 'x'.repeat(4096) })]) {
    h.calls.length = 0
    await writeFile(h.file, contents)
    await assert.rejects(h.run('join'), /Invalid recovery file/)
    assert.deepEqual(h.calls.map(call => call[0]), ['open'], 'nothing reaches the sync service')
  }
})
