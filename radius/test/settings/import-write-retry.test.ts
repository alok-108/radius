import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { app } from '../helpers/electron.ts'
import { ImportProgress } from '../../src/main/features/settings/import-data/progress'
import type { ImportBatch } from '../../src/main/features/settings/import-data/models'
import type { SettingsImportRuntimeDeps } from '../../src/main/features/settings/import-data/runtime'
import type { SpaceWriterDeps } from '../../src/main/features/settings/import-data/space-writer'
import { fixtureZIP } from './fixtures/import-zip'

// The real writer, Space writer and import runtime, loaded after the Electron
// stand-in. The destination session and the profile store are fakes.
const { bookmarkSaveWait, ChromiumDestinationWriter } = await import('../../src/main/features/settings/import-data/writer')
const { ensureImportedProfile } = await import('../../src/main/features/settings/import-data/space-writer')
const { createSettingsImportFlow } = await import('../../src/main/features/settings/import-data/runtime')

const bookmarkBatch: ImportBatch = { kind: 'bookmarks', entries: [
  { title: 'Empty folder', children: [] },
  { title: 'Research', children: [{ title: 'Example', url: 'https://example.invalid' }] },
] }
function writerFor(session: object) {
  return new ChromiumDestinationWriter(session as Electron.Session)
}

test('empty bookmark folders are reported without offering a duplicate-producing retry', async () => {
  let calls = 0
  const writer = writerFor({ async importBookmarks(entries: unknown, options: unknown) {
    calls++
    assert.equal(entries, bookmarkBatch.entries)
    assert.equal(options, undefined, 'do not imply the native writer honors conflictPolicy')
    return { success: true, counts: { bookmarkUrls: 1 }, warnings: [], skipped: [{ reason: 'empty-node', count: 1 }] }
  } })
  const progress = new ImportProgress()
  const run = () => progress.stage('bookmarks', async () => ({ label: 'Bookmarks', ...await writer.write(bookmarkBatch) }))
  assert.equal(await run(), true)
  assert.equal(await run(), true)
  assert.equal(calls, 1)
  const outcome = progress.result('Import')
  assert.equal(outcome.count, 1)
  assert.equal(outcome.skipped, 1)
  assert.equal(outcome.warnings.length, 0)
  assert.match(outcome.notes!.join(' '), /empty bookmark folders/)
  assert.equal(outcome.retryable, false)
})

for (const failure of ['partial', 'rejection', 'synchronous-throw'] as const) {
  test(`bookmark ${failure} is not replayed while another store resumes`, async () => {
    let bookmarks = 0, passwords = 0
    const writer = writerFor({ importBookmarks() {
      bookmarks++
      if (failure === 'synchronous-throw') throw new Error('Native transport closed after a write')
      if (failure === 'rejection') return Promise.reject(new Error('Native store interrupted'))
      return Promise.resolve({ success: false, counts: { bookmarks: 1 }, warnings: ['Partial write'], skipped: [] })
    } })
    const progress = new ImportProgress()
    const run = async () => {
      await progress.stage('bookmarks', async () => ({ label: 'Bookmarks', ...await writer.write(bookmarkBatch) }))
      await progress.stage('passwords', async () => ({ label: 'Passwords', count: ++passwords === 1 ? 0 : 1,
        warnings: passwords === 1 ? ['Try again'] : [] }))
    }
    await run()
    assert.equal(progress.result('Import').retryable, true)
    await run()
    assert.equal(bookmarks, 1)
    assert.equal(passwords, 2)
    assert.equal(progress.result('Import').retryable, false)
    assert.equal(progress.result('Import').count, failure === 'partial' ? 2 : 1)
  })
}

test('failure before calling a missing native bookmark API remains safe to retry', async () => {
  const session: { importBookmarks?: () => Promise<object> } = {}
  const writer = writerFor(session)
  const progress = new ImportProgress()
  const run = () => progress.stage('bookmarks', async () => ({ label: 'Bookmarks', ...await writer.write(bookmarkBatch) }))
  assert.equal(await run(), false)
  assert.equal(progress.result('Import').retryable, true)
  session.importBookmarks = async () => ({ success: true, counts: { bookmarks: 1 } })
  assert.equal(await run(), true)
  assert.equal(progress.result('Import').count, 1)
})

function fileRuntime(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'radius-import-file-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  t.mock.method(console, 'info', () => {})
  let profiles = 0, bookmarkCalls = 0, passwordCalls = 0, chosen = ''
  const partitions: string[] = []
  const native = {
    async importBookmarks() {
      bookmarkCalls++
      return { success: false, counts: { bookmarkUrls: 1 }, warnings: ['Partial native bookmark write'] }
    },
    async importPasswords() {
      passwordCalls++
      return { success: passwordCalls > 1, counts: { passwords: passwordCalls > 1 ? 1 : 0 }, warnings: passwordCalls === 1 ? ['Permission denied'] : [] }
    },
  }
  const existing = { id: 'existing', name: 'Existing', partition: 'persist:existing', avatar: '', createdAtMs: 1 }
  const spaceWriter = {
    createProfile({ name }: { name: string }) {
      const id = `profile-${++profiles}`
      return { id, name, partition: `persist:${id}`, avatar: '', createdAtMs: 1 }
    },
    runBrowserImport() { assert.fail('File import must not run live-browser import') },
    getProfileRegistry() { assert.fail('Empty profilePath is not a reusable source identity') },
    recordedSpaceImportProfile() { assert.fail('A file has no recorded source destination') },
  } as unknown as SpaceWriterDeps
  const flow = createSettingsImportFlow({
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [chosen] }) },
    ensureImportedProfile: job => ensureImportedProfile(job, spaceWriter),
    getProfileRegistry: () => ({ getProfile: () => existing, listProfiles: () => [existing] }),
    session: { fromPartition(partition: string) { partitions.push(partition); return native } },
  } as unknown as SettingsImportRuntimeDeps)
  const act = (operation: Parameters<typeof flow.handle>[0]['operation'], extra: object = {}) =>
    flow.handle({ type: 'import-data', operation, ...extra })
  return { flow, act, partitions,
    file(name: string, contents: string | Buffer) { chosen = join(root, name); writeFileSync(chosen, contents) },
    profiles: () => profiles, bookmarks: () => bookmarkCalls, passwords: () => passwordCalls }
}
const safariExport = () => fixtureZIP({
  'Export/Bookmarks.html': '<DL><DT><H3>Research</H3><DL><DT><A HREF="https://example.invalid">Example</A></DL></DL>',
  'Export/Passwords.csv': 'URL,Username,Password\nhttps://example.invalid,synthetic,fixture',
})

test('Safari archive creates an empty destination and resumes without duplicating bookmarks or profiles', async t => {
  const f = fileRuntime(t)
  await f.act('source', { kind: 'browser', source: 'safari' })
  f.file('export.zip', safariExport())
  await f.act('file')
  await f.act('start')
  const [task] = f.flow.tasks
  assert.equal(task.outcome!.count, 1)
  assert.equal(task.outcome!.retryable, true)
  assert.equal(task.status, 'failed')
  await f.act('retry')
  assert.equal(task.outcome!.count, 2)
  assert.equal(task.outcome!.retryable, false)
  assert.equal(f.profiles(), 1)
  assert.equal(f.bookmarks(), 1)
  assert.equal(f.passwords(), 2)
  assert.deepEqual(f.partitions, ['persist:profile-1', 'persist:profile-1'])
  await f.act('source', { kind: 'browser', source: 'safari' })
  f.file('other.zip', safariExport())
  await f.act('file')
  await f.act('start')
  assert.equal(f.profiles(), 2, 'another archive must not reuse an empty source path')
})

test('a standalone bookmark file that was partly written is not written again by Try Again', async t => {
  const f = fileRuntime(t)
  f.file('bookmarks.html', '<DL><DT><A HREF="https://example.invalid">Example</A></DL>')
  await f.act('source', { kind: 'bookmarks', source: 'bookmark-file' })
  await f.act('start')
  for (let i = 0; i < 2; i++) {
    const [task] = f.flow.tasks
    assert.equal(task.outcome!.count, 1)
    assert.equal(task.outcome!.retryable, false)
    assert.equal(task.status, 'partial')
    await f.act('retry')
  }
  assert.equal(f.bookmarks(), 1)
  assert.equal(f.profiles(), 0)
  assert.deepEqual(f.partitions, ['persist:existing'])
})

test('bringing bookmarks in again adds what is new into the folders already here', async t => {
  const root = mkdtempSync(join(tmpdir(), 'radius-bookmark-merge-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'Bookmarks'), JSON.stringify({ roots: {
    bookmark_bar: { id: '1', name: 'Bookmarks bar', type: 'folder', children: [] },
    other: { id: '2', name: 'Other bookmarks', type: 'folder', children: [
      { id: '10', name: 'Bookmarks bar', type: 'folder', children: [
        { id: '11', name: 'Example', type: 'url', url: 'https://example.invalid/' },
        { id: '12', name: 'Research', type: 'folder', children: [{ id: '13', name: 'Paper', type: 'url', url: 'https://paper.invalid/' }] },
      ] },
    ] },
  } }))
  const calls: Array<{ titles: string[]; parentId?: string }> = []
  const writer = writerFor({
    getStoragePath: () => root,
    async importBookmarks(nodes: Array<{ title: string }>, options?: { parentId?: string }) {
      calls.push({ titles: nodes.map(node => node.title), parentId: options?.parentId })
      return { success: true, counts: { bookmarkUrls: nodes.length }, warnings: [], skipped: [] }
    },
  })
  const result = await writer.write({ kind: 'bookmarks', entries: [
    { title: 'Bookmarks bar', children: [
      { title: 'Example', url: 'https://example.invalid/' },
      { title: 'Added since', url: 'https://added.invalid/' },
      { title: 'Research', children: [
        { title: 'Paper', url: 'https://paper.invalid/' },
        { title: 'Second paper', url: 'https://second.invalid/' },
      ] },
      { title: 'New folder', children: [{ title: 'Inside', url: 'https://inside.invalid/' }] },
    ] },
    { title: 'Other bookmarks', children: [{ title: 'Loose', url: 'https://loose.invalid/' }] },
  ] })
  assert.equal(JSON.stringify(calls), JSON.stringify([
    { titles: ['Second paper'], parentId: '12' },
    { titles: ['Added since', 'New folder'], parentId: '10' },
    { titles: ['Other bookmarks'] },
  ]), 'no second “Bookmarks bar” or “Research” folder is created')
  assert.equal(result.warnings.length, 0)
  assert.match(result.notes!.join(' '), /2 bookmarks were already here/)
  assert.equal(result.retryable, false)
})

test('bookmarks that are all here already make no native call', async t => {
  const root = mkdtempSync(join(tmpdir(), 'radius-bookmark-merge-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'Bookmarks'), JSON.stringify({ roots: { other: { id: '2', name: 'Other bookmarks', type: 'folder', children: [
    { id: '10', name: 'Research', type: 'folder', children: [{ id: '11', name: 'Example', type: 'url', url: 'https://example.invalid' }] },
  ] } } }))
  const writer = writerFor({ getStoragePath: () => root, importBookmarks() { assert.fail('Nothing is new') } })
  const result = await writer.write({ kind: 'bookmarks', entries: [bookmarkBatch.entries[1]] })
  assert.equal(result.count, 0)
  assert.equal(result.warnings.length, 0)
  assert.match(result.notes!.join(' '), /1 bookmarks were already here/)
})

function cookieSession(existing: object[], reject: (name: string) => boolean = () => false) {
  const set: string[] = []
  return { set, session: { cookies: {
    async get(filter: object) { assert.equal(Object.keys(filter).length, 0, 'the whole jar, partitioned cookies included'); return existing },
    async set(details: { name: string }) { if (reject(details.name)) throw new Error('Failed to parse cookie'); set.push(details.name) },
    async flushStore() {},
  } } }
}
const cookie = (name: string, extra: object = {}) => ({ url: 'https://example.invalid/', name, value: 'source', path: '/', ...extra })

test('sign-ins fill in what is missing and never replace a cookie this profile already has', async () => {
  const { session, set } = cookieSession([
    { name: 'session', domain: 'example.invalid', hostOnly: true, path: '/', value: 'newer-here' },
    { name: 'wide', domain: '.example.invalid', hostOnly: false, path: '/', value: 'newer-here' },
    { name: 'embedded', domain: 'example.invalid', hostOnly: true, path: '/', partitionKey: { topLevelSite: 'https://top.invalid' } },
  ])
  const result = await writerFor(session).write({ kind: 'cookies', entries: [
    cookie('session'),
    cookie('wide', { domain: '.example.invalid' }),
    cookie('wide'), // host-only: a different cookie from the domain one above
    cookie('embedded', { partitionKey: { topLevelSite: 'https://top.invalid' } }),
    cookie('embedded', { partitionKey: { topLevelSite: 'https://other.invalid' } }),
    cookie('embedded'),
    cookie('new'),
    cookie('session', { path: '/account' }),
  ] } as ImportBatch)
  assert.deepEqual(set, ['wide', 'embedded', 'embedded', 'new', 'session'])
  assert.equal(result.count, 5)
  assert.equal(result.skipped, 0)
  assert.equal(result.warnings.length, 0)
  assert.match(result.notes!.join(' '), /3 sign-ins were already here/)
})

test('refused cookies are a terminal partial result; an unfinished save can be retried', async () => {
  const refused = cookieSession([], name => name === 'bad')
  const partial = await writerFor(refused.session).write({ kind: 'cookies', entries: [cookie('good'), cookie('bad')] } as ImportBatch)
  assert.equal(partial.count, 1)
  assert.equal(partial.skipped, 1)
  assert.equal(partial.warnings.join('|'), 'Some sign-ins were rejected by the browser.')
  assert.equal(partial.retryable, false)
  const unsaved = cookieSession([])
  unsaved.session.cookies.flushStore = async () => { throw new Error('disk') }
  const retry = await writerFor(unsaved.session).write({ kind: 'cookies', entries: [cookie('good')] } as ImportBatch)
  assert.equal(retry.retryable, undefined)
  assert.match(retry.warnings.join(' '), /Try again/)
  const unreadable = { cookies: { async get() { throw new Error('store closed') }, async set() { assert.fail('never write blind') }, async flushStore() {} } }
  await assert.rejects(writerFor(unreadable).write({ kind: 'cookies', entries: [cookie('good')] } as ImportBatch), /store closed/)
})

test('each cookie store call listens for a network service crash only while it waits', async () => {
  // One listener left behind per cookie would be thousands on the app per import.
  const listening: number[] = []
  const session = { cookies: {
    async get() { listening.push(app.listenerCount('child-process-gone')); return [] },
    async set(details: { name: string }) {
      listening.push(app.listenerCount('child-process-gone'))
      if (details.name === 'bad') throw new Error('Failed to parse cookie')
    },
    async flushStore() { listening.push(app.listenerCount('child-process-gone')) },
  } }
  const result = await writerFor(session).write({ kind: 'cookies', entries: [cookie('good'), cookie('bad')] } as ImportBatch)
  assert.equal(result.count, 1)
  assert.deepEqual(listening, [1, 1, 1, 1])
  assert.equal(app.listenerCount('child-process-gone'), 0)

  // The listener is what turns a network service crash into a retryable stop.
  let crashed = false
  const crashing = { cookies: {
    async get() { return [] },
    set() {
      crashed = true
      app.emit('child-process-gone', {}, { type: 'Utility', serviceName: 'network.mojom.NetworkService' })
      return new Promise<void>(() => {})
    },
    async flushStore() {},
  } }
  const stopped = await writerFor(crashing).write({ kind: 'cookies', entries: [cookie('good')] } as ImportBatch)
  assert.ok(crashed)
  assert.match(stopped.warnings.join(' '), /stopped responding.*Try again/)
  assert.equal(app.listenerCount('child-process-gone'), 0)
})

test('the two partitions of one top-level site are different sign-ins', async () => {
  const top = 'https://top.invalid'
  const { session, set } = cookieSession([
    { name: 'embedded', domain: 'example.invalid', hostOnly: true, path: '/', partitionKey: { topLevelSite: top, hasCrossSiteAncestor: false } },
  ])
  const result = await writerFor(session).write({ kind: 'cookies', entries: [
    cookie('embedded', { partitionKey: { topLevelSite: top, hasCrossSiteAncestor: false } }),
    cookie('embedded', { partitionKey: { topLevelSite: top, hasCrossSiteAncestor: true } }),
    cookie('embedded', { partitionKey: { topLevelSite: top } }), // absent means true: the same cookie as the one above
  ] } as ImportBatch)
  assert.equal(set.length, 1, 'the cross-site-ancestor partition is new; the other two are already here')
  assert.equal(result.count, 1)
  assert.match(result.notes!.join(' '), /2 sign-ins were already here/)
})

test('bookmarks are planned against the saved file only once it holds everything the profile has', async t => {
  const root = mkdtempSync(join(tmpdir(), 'radius-bookmark-merge-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const folder = { id: '10', guid: 'AAAAAAAA-0000-4000-8000-000000000001', name: 'Research', type: 'folder', children: [] as object[] }
  const link = { id: '11', guid: 'aaaaaaaa-0000-4000-8000-000000000002', name: 'Example', type: 'url', url: 'https://example.invalid' }
  const write = (children: object[]) => writeFileSync(join(root, 'Bookmarks'), JSON.stringify({ roots: {
    bookmark_bar: { id: '1', guid: 'root-bar', name: 'Bookmarks bar', type: 'folder', children: [] },
    other: { id: '2', guid: 'root-other', name: 'Other bookmarks', type: 'folder', children },
  } }))
  // The first import has finished in the model; its file write is still pending.
  write([])
  const live = [{ id: folder.guid.toLowerCase(), parent: 'other', index: 0, title: 'Research', url: '' },
    { id: link.guid, parent: folder.guid.toLowerCase(), index: 0, title: 'Example', url: link.url }]
  const calls: Array<{ titles: string[]; parentId?: string }> = []
  let reads = 0
  const wait = { ...bookmarkSaveWait }
  t.after(() => Object.assign(bookmarkSaveWait, wait))
  bookmarkSaveWait.pollMs = 5
  const session = {
    getStoragePath: () => root,
    async syncBookmarks() { if (++reads === 1) setTimeout(() => write([{ ...folder, children: [link] }]), 20); return live },
    async importBookmarks(nodes: Array<{ title: string }>, options?: { parentId?: string }) {
      calls.push({ titles: nodes.map(node => node.title), parentId: options?.parentId })
      return { success: true, counts: { bookmarkUrls: nodes.length }, warnings: [], skipped: [] }
    },
  }
  const entries = [{ title: 'Research', children: [{ title: 'Example', url: link.url }, { title: 'New', url: 'https://new.invalid' }] }]
  const result = await new ChromiumDestinationWriter(session as never).write({ kind: 'bookmarks', entries })
  assert.equal(JSON.stringify(calls), JSON.stringify([{ titles: ['New'], parentId: '10' }]), 'waited for the file instead of adding the folder again')
  assert.match(result.notes!.join(' '), /1 bookmarks were already here/)

  // A file that never catches up: nothing is written, and the step can be repeated.
  write([])
  calls.length = 0
  bookmarkSaveWait.totalMs = 30
  const stale = await new ChromiumDestinationWriter({ ...session, async syncBookmarks() { return live } } as never).write({ kind: 'bookmarks', entries })
  assert.equal(calls.length, 0)
  assert.match(stale.warnings.join(' '), /still being saved/)
  assert.notEqual(stale.retryable, false)

  // A profile with no bookmarks is a plain first import, whatever is on disk.
  const empty = await new ChromiumDestinationWriter({ ...session, async syncBookmarks() { return [] } } as never).write({ kind: 'bookmarks', entries })
  assert.equal(JSON.stringify(calls), JSON.stringify([{ titles: ['Research'] }]))
  assert.equal(empty.warnings.length, 0)
})

test('bookmarks are planned against what the profile holds now, not what its saved file last recorded', async t => {
  const root = mkdtempSync(join(tmpdir(), 'radius-bookmark-merge-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const guid = (n: number) => `aaaaaaaa-0000-4000-8000-00000000000${n}`
  // The file still has the folder under its old name, with a link that has
  // since been moved out of it and one whose address has since changed.
  writeFileSync(join(root, 'Bookmarks'), JSON.stringify({ roots: {
    bookmark_bar: { id: '1', guid: 'root-bar', name: 'Bookmarks bar', type: 'folder', children: [] },
    other: { id: '2', guid: 'root-other', name: 'Other bookmarks', type: 'folder', children: [
      { id: '10', guid: guid(1), name: 'Research', type: 'folder', children: [
        { id: '11', guid: guid(2), name: 'Paper', type: 'url', url: 'https://paper.invalid/' },
        { id: '12', guid: guid(3), name: 'Moved', type: 'url', url: 'https://moved.invalid/' },
        { id: '13', guid: guid(4), name: 'Edited', type: 'url', url: 'https://before-edit.invalid/' },
      ] },
    ] },
  } }))
  const live = [
    { id: guid(1), parent: 'other', index: 0, title: 'Work', url: '' },
    { id: guid(2), parent: guid(1), index: 0, title: 'Paper', url: 'https://paper.invalid/' },
    { id: guid(3), parent: 'other', index: 1, title: 'Moved', url: 'https://moved.invalid/' },
    { id: guid(4), parent: guid(1), index: 1, title: 'Edited', url: 'https://after-edit.invalid/' },
  ]
  const calls: Array<{ titles: string[]; parentId?: string }> = []
  const writer = writerFor({
    getStoragePath: () => root,
    async syncBookmarks() { return live },
    async importBookmarks(nodes: Array<{ title: string }>, options?: { parentId?: string }) {
      calls.push({ titles: nodes.map(node => node.title), parentId: options?.parentId })
      return { success: true, counts: { bookmarkUrls: nodes.length }, warnings: [], skipped: [] }
    },
  })
  const result = await writer.write({ kind: 'bookmarks', entries: [
    // No folder is called Research any more: this is a new folder, not more links for "Work".
    { title: 'Research', children: [{ title: 'Paper', url: 'https://paper.invalid/' }] },
    { title: 'Work', children: [
      { title: 'Paper', url: 'https://paper.invalid/' },
      { title: 'Moved', url: 'https://moved.invalid/' },
      { title: 'Edited', url: 'https://after-edit.invalid/' },
      { title: 'Edited', url: 'https://before-edit.invalid/' },
    ] },
    { title: 'Moved', url: 'https://moved.invalid/' },
  ] })
  assert.equal(JSON.stringify(calls), JSON.stringify([
    { titles: ['Moved', 'Edited'], parentId: '10' },
    { titles: ['Research'] },
  ]), 'folder names, links and nesting are the live ones; the file only gave the folder its numeric id')
  assert.match(result.notes!.join(' '), /3 bookmarks were already here/)
})

