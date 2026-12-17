import assert from 'node:assert/strict'
import test from 'node:test'

import '../helpers/electron.ts'
import type { BrowserShellProfileRecord, ImportBrowserProfileInput } from '../../src/shared/profiles/contracts.ts'
import type { ProfileRegistry } from '../../src/main/features/profiles/registry/profile-registry.ts'
import type { ProfileCreationDeps } from '../../src/main/features/profiles/import/create-or-import-profile.ts'

// Dynamic, so the Electron stand-in is in place before the module loads.
const { importBrowserProfile } = await import('../../src/main/features/profiles/import/create-or-import-profile.ts')

// Importing a browser profile never replaces a profile that is already here,
// whether it has the same name as the source or the same reserved id.

const existing: BrowserShellProfileRecord = { id: 'personal', name: 'Personal', partition: 'persist:personal', createdAtMs: 1 }

function registryWith(profiles: BrowserShellProfileRecord[]) {
  const records = new Map(profiles.map(profile => [profile.id, structuredClone(profile)]))
  const refused = (name: string) => () => { throw new Error(`An import must not ${name} an existing profile`) }
  const registry = {
    hasProfile: (id: string) => records.has(id),
    listProfiles: () => [...records.values()],
    getProfile: (id: string) => records.get(id) ?? null,
    getDefaultProfileId: () => null,
    upsertProfile: (profile: BrowserShellProfileRecord) => {
      if (records.has(profile.id)) throw new Error(`An import must not overwrite existing profile ${profile.id}`)
      records.set(profile.id, profile)
      return profile
    },
    renameProfile: refused('rename'),
    setProfileColor: refused('recolor'),
    setDefaultProfile: refused('change the default to'),
    removeProfile: refused('remove'),
    markOpened: () => null,
  } satisfies ProfileRegistry
  return { registry, records }
}

const input: ImportBrowserProfileInput = {
  sourceBrowser: 'chrome', sourceProfilePath: '/fixture/Chrome/Default', sourceProfileName: 'Personal',
}

test('an import into a reserved destination that already exists is refused before anything is written', () => {
  const { registry, records } = registryWith([{ ...existing, id: 'import-reserved' }])
  const sessions: unknown[] = []
  const deps = { session: { createBrowserProfile: (options: unknown) => { sessions.push(options); throw new Error('no session in this test') } } } as unknown as ProfileCreationDeps
  assert.throws(
    () => importBrowserProfile(input, registry, { id: 'import-reserved', operationId: 'operation-1' }, deps),
    /already exists\. It was not overwritten/,
  )
  assert.deepEqual(sessions, [], 'no browser profile was created over it')
  assert.deepEqual([...records.values()], [{ ...existing, id: 'import-reserved' }])
})

test('an import whose source has the name of a profile already here gets its own profile beside it', () => {
  const { registry, records } = registryWith([existing])
  const created: Array<{ id: string; name: string }> = []
  const nothing = () => {}
  const deps = {
    session: { createBrowserProfile: (options: { id: string; name: string }) => { created.push({ id: options.id, name: options.name }); return {} } },
    registerDisplayMediaForSession: nothing,
    registerDownloadsForSession: nothing,
    registerWebAuthnAccountSelectionForSession: nothing,
    sanitizeImportedChromiumPreferences: nothing,
    startPreparingProfileBuiltIns: nothing,
    writeImportedTabsArchive: () => true,
    writeTabSessionProfileSnapshot: () => true,
  } as unknown as ProfileCreationDeps

  const imported = importBrowserProfile(input, registry, {}, deps)

  assert.equal(imported.name, 'Personal')
  assert.notEqual(imported.id, existing.id)
  assert.deepEqual(created, [{ id: imported.id, name: 'Personal' }])
  assert.deepEqual(records.get(existing.id), existing, 'the profile already here is unchanged')
  assert.equal(records.size, 2)
})
