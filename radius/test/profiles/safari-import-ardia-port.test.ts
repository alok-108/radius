import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { deflateRawSync } from 'node:zlib'
import '../helpers/electron.ts'
import { SAFARI_FILE_LIMITS, safariCrc32, safariZipFiles } from '../../src/main/features/profiles/import/safari-import-files'
import { parseSafariExportFiles, readSafariExport } from '../../src/main/features/profiles/import/safari-import-export'
import { parseBookmarksHtml, parsePasswordsCsv } from '../../src/main/features/profiles/import/safari-import-parsers'
import { discoverSafariDirectProfiles, parseSafariPlist, readSafariDirectProfile } from '../../src/main/features/profiles/import/safari-reader'
import { countSafariBookmarkLinks, isSafariNativeStoreWriter, writeSafariSessionStores, type SafariNativeStoreWriter } from '../../src/main/features/profiles/import/safari-import-writer'
import type { SafariBookmarkNode, SafariImportData } from '../../src/main/features/profiles/import/safari-import-model'
import type { SafariArchiveImportDeps } from '../../src/main/features/profiles/import/safari-archive-import.ts'

const { importSafariArchiveToProfile, importSafariDirectToProfile } = await import('../../src/main/features/profiles/import/safari-archive-import.ts')

function temporary(t: TestContext): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'radius-safari-fixture-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
const history = (url = 'https://same.test/') => JSON.stringify({ history: [{ url, title: 'first', time_usec: 1700000000000000 }, { url, title: 'second', time_usec: 1700000000001000 }] })
const bookmarkHtml = '<!DOCTYPE NETSCAPE-Bookmark-file-1><DL><DT><H3 PERSONAL_TOOLBAR_FOLDER="true">A &#x1f600;</H3><DL><DT><A HREF="https://same.test/?a=1&amp;b=2">one</A><DT><A HREF="https://same.test/?a=1&amp;b=2">two</A><DT><H3>empty</H3><DL></DL></DL></DL>'
const files = (entries: Array<[string, string]>) => entries.map(([name, content]) => ({ name, read: () => Buffer.from(content) }))

function zip(entries: Array<{ name: string; content: string; flags?: number; mode?: number; method?: number; size?: number; crc?: number }>): Buffer {
  const locals: Buffer[] = []
  const directory: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name)
    const plain = Buffer.from(entry.content)
    const method = entry.method ?? 8
    const body = method === 8 ? deflateRawSync(plain) : plain
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50)
    local.writeUInt16LE(entry.flags ?? 0x800, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(entry.crc ?? safariCrc32(plain), 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(entry.size ?? plain.length, 22)
    local.writeUInt16LE(name.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50)
    central.writeUInt16LE(0x314, 4)
    central.writeUInt16LE(entry.flags ?? 0x800, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(entry.crc ?? safariCrc32(plain), 16)
    central.writeUInt32LE(body.length, 20)
    central.writeUInt32LE(entry.size ?? plain.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(((entry.mode ?? 0o100600) * 65536) >>> 0, 38)
    central.writeUInt32LE(offset, 42)
    locals.push(local, name, body)
    directory.push(central, name)
    offset += local.length + name.length + body.length
  }
  const dir = Buffer.concat(directory)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(dir.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, dir, end])
}

function plist(value: unknown): string {
  const encode = (value: unknown): string => {
    if (Array.isArray(value)) return `<array>${value.map(encode).join('')}</array>`
    if (value && typeof value === 'object') return `<dict>${Object.entries(value).map(([key, v]) => `<key>${key}</key>${encode(v)}`).join('')}</dict>`
    if (typeof value === 'boolean') return `<${value}/>`
    if (typeof value === 'number') return `<real>${value}</real>`
    return `<string>${String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;')}</string>`
  }
  return `<?xml version="1.0"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0">${encode(value)}</plist>`
}

test('Safari inline Netscape HTML retains folders, roles, Unicode and duplicate URLs in source order', () => {
  const tree = parseBookmarksHtml(bookmarkHtml)
  assert.equal(tree.length, 1)
  assert.equal(tree[0].type, 'folder')
  if (tree[0].type !== 'folder') return
  assert.equal(tree[0].title, 'A 😀')
  assert.equal(tree[0].role, 'toolbar')
  assert.deepEqual(tree[0].children.map(n => n.title), ['one', 'two', 'empty'])
  assert.notEqual(tree[0].children[0].sourceId, tree[0].children[1].sourceId)
})

test('Safari CSV preserves credential whitespace, quoted newlines and duplicates, rejects malformed input', () => {
  const rows = parsePasswordsCsv('\ufeffTitle,URL,Username,Password\r\n"a","https://same.test"," user "," p,""q""\nend "\r\na,https://same.test,other,other\r\n')
  assert.equal(rows[0].username, ' user ')
  assert.equal(rows[0].password, ' p,"q"\nend ')
  assert.equal(rows.length, 2)
  assert.throws(() => parsePasswordsCsv('URL,Password\nhttps://test,"open'), /Unterminated/)
  assert.throws(() => parsePasswordsCsv('URL,Password\nhttps://test,p,extra'), /column/)
  assert.throws(() => parsePasswordsCsv('other,columns'), /needs/)
})

test('Safari export preserves named-file and duplicate entry identities; no name/URL merging', () => {
  const data = parseSafariExportFiles(files([['History - Work.json', history()], ['History - Work.json', history()], ['sub/History_Work.json', history()]]), { sourceId: 'fixture', stores: { history: true } })
  assert.equal(data.profiles.length, 3)
  assert.equal(new Set(data.profiles.map(p => p.sourceId)).size, 3)
  assert.deepEqual(data.profiles.map(p => p.name), ['Work', 'Work', 'Work'])
  assert.equal(data.profiles[0].history.length, 2)
  assert.equal(data.profiles[0].history[0].visitTime, 1700000000000)
})

test('Safari export only groups explicitly represented profile IDs, keeping directory namespaces isolated', () => {
  const json = JSON.stringify({ metadata: { profile_id: 'same-id', profile_name: 'Work', data_type: 'history' }, history: JSON.parse(history()).history })
  const data = parseSafariExportFiles(files([['a/History_1.json', json], ['a/History_2.json', json], ['b/History_1.json', json]]), { sourceId: 'fixture', stores: { history: true } })
  assert.equal(data.profiles.length, 2)
  assert.deepEqual(data.profiles.map(p => p.history.length), [4, 2])
})

test('Safari named and separately nested credential/bookmark files never collapse account identities', () => {
  const data = parseSafariExportFiles(files([
    ['Passwords - Work.csv', 'URL,Username,Password\nhttps://same.test,user,synthetic-a'],
    ['Passwords - Work.csv', 'URL,Username,Password\nhttps://same.test,user,synthetic-b'],
    ['a/Bookmarks.html', bookmarkHtml], ['b/Bookmarks.html', bookmarkHtml],
  ]), { sourceId: 'fixture', stores: { bookmarks: true, passwords: true } })
  assert.equal(data.passwords.length, 0)
  assert.equal(data.bookmarks.length, 0)
  assert.equal(data.profiles.length, 4)
  assert.equal(new Set(data.profiles.map(p => p.sourceId)).size, 4)
  assert.equal(data.profiles[0].passwords?.[0].password, 'synthetic-a')
  assert.equal(data.profiles[1].passwords?.[0].password, 'synthetic-b')
})

test('Safari arbitrary export files are not opened under another kind consent', () => {
  let read = false
  const data = parseSafariExportFiles([...files([['History.json', history()]]), { name: 'Unknown.json', read: () => { read = true; return Buffer.from('{"payment_cards":[]}') } }], { sourceId: 'fixture', stores: { history: true } })
  assert.equal(read, false)
  assert.ok(data.warnings.some(w => w.code === 'unsupported'))
})

test('Safari consent skips password/card payload reads; malformed kinds retain other data with warnings', () => {
  let reads = 0
  const data = parseSafariExportFiles([
    ...files([['Bookmarks.html', bookmarkHtml], ['History.json', '{bad']]),
    { name: 'Passwords.csv', read: () => { reads++; throw new Error('should not read') } },
    { name: 'PaymentCards.json', read: () => { reads++; throw new Error('should not read') } },
  ], { sourceId: 'fixture', stores: { bookmarks: true, history: true, creditCards: true } })
  assert.equal(reads, 0)
  assert.equal(data.bookmarks.length, 1)
  assert.equal(data.passwords.length, 0)
  assert.ok(data.warnings.some(w => w.kind === 'history' && w.code === 'unreadable'))
  assert.ok(data.warnings.some(w => w.kind === 'creditCards' && w.code === 'unsupported'))
})

test('Safari unknown/invalid source schemas and selected missing kinds never silently succeed', () => {
  const data = parseSafariExportFiles(files([['History.json', '{"history":[{"url":"javascript:bad"}]}'], ['Bookmarks.html', 'not a bookmark file'], ['Tabs.json', '{}']]), { sourceId: 'fixture', stores: { bookmarks: true, history: true, tabs: true, passwords: true, cookies: true } })
  for (const kind of ['bookmarks', 'history', 'tabs', 'passwords', 'cookies']) assert.ok(data.warnings.some(w => w.kind === kind))
  assert.throws(() => parseSafariExportFiles(files([['unknown.json', '{}']]), { sourceId: 'fixture', stores: { history: true } }), /No recognized/)
})

test('Safari ZIP validates CRC, expansion and encrypted entries without extracting files', () => {
  const archive = zip([{ name: 'export/History.json', content: history() }, { name: 'export/History.json', content: history(), method: 0 }])
  const entries = safariZipFiles(archive)
  assert.equal(entries.length, 2)
  assert.equal(entries[0].read().toString(), history())
  assert.equal(entries[1].read().toString(), history())
  assert.throws(() => safariZipFiles(zip([{ name: 'History.json', content: history(), crc: 0 }]))[0].read(), /checksum/)
  assert.throws(() => safariZipFiles(zip([{ name: 'Verlauf.json', content: history(), crc: 0 }]))[0].inspectJsonType!(), /checksum/)
  assert.throws(() => safariZipFiles(zip([{ name: 'Verlauf.json', content: history(), flags: 1 }]))[0].inspectJsonType!(), /Encrypted/)
  assert.throws(() => safariZipFiles(zip([{ name: 'History.json', content: 'x'.repeat(1000), size: 1 }]))[0].read())
  assert.throws(() => safariZipFiles(zip([{ name: 'History.json', content: '', size: SAFARI_FILE_LIMITS.entryBytes + 1 }])), /limit/)
  const encrypted = parseSafariExportFiles(safariZipFiles(zip([{ name: 'History.json', content: history(), flags: 1 }])), { sourceId: 'fixture', stores: { history: true } })
  assert.equal(encrypted.profiles.length, 0)
  assert.ok(encrypted.warnings.some(w => w.kind === 'history' && w.code === 'unreadable'))
})

test('Safari ZIP rejects traversal, absolute paths, Windows paths and symlink/special entries', () => {
  for (const name of ['../History.json', '/History.json', 'C:/History.json', 'a\\..\\History.json', 'a/../../History.json', 'a/./History.json']) assert.throws(() => safariZipFiles(zip([{ name, content: '{}' }])), /unsafe path/)
  for (const mode of [0o120777, 0o010600]) assert.throws(() => safariZipFiles(zip([{ name: 'History.json', content: '{}', mode }])), /links and special/)
  const mismatch = zip([{ name: 'History.json', content: history() }])
  mismatch[30] = 'X'.charCodeAt(0)
  assert.throws(() => safariZipFiles(mismatch), /Inconsistent/)
})

test('Safari ZIP rejects truncation, ZIP64, split archives and excess entries', () => {
  const valid = zip([{ name: 'History.json', content: history() }])
  assert.throws(() => safariZipFiles(valid.subarray(0, valid.length - 2)))
  for (const edit of [(b: Buffer) => b.writeUInt16LE(1, b.length - 18), (b: Buffer) => b.writeUInt16LE(0xffff, b.length - 12), (b: Buffer) => b.writeUInt16LE(SAFARI_FILE_LIMITS.entries + 1, b.length - 12)]) {
    const bad = Buffer.from(valid); edit(bad); assert.throws(() => safariZipFiles(bad))
  }
})

test('Safari directory and ZIP exports are supported; linked directories/files never escape selected root', t => {
  const dir = temporary(t)
  const exportDir = join(dir, 'export'); mkdirSync(exportDir)
  writeFileSync(join(exportDir, 'History.json'), history())
  assert.equal(readSafariExport({ sourcePath: exportDir, stores: { history: true } }).profiles[0].history.length, 2)
  const archive = join(dir, 'export.zip'); writeFileSync(archive, zip([{ name: 'History.json', content: history() }]))
  assert.equal(readSafariExport({ sourcePath: archive, stores: { history: true } }).profiles[0].history.length, 2)
  symlinkSync(dir, join(exportDir, 'escape'))
  assert.throws(() => readSafariExport({ sourcePath: exportDir, stores: { history: true } }), /symbolic/)
})

test('Safari direct profile discovery isolates directories and LastSession retains duplicate tabs and window selection', t => {
  const root = temporary(t)
  const safari = join(root, 'Safari'); mkdirSync(safari)
  const p = join(safari, 'Profiles', 'identity-one'); mkdirSync(p, { recursive: true })
  const session = { SessionWindows: [{ SelectedTabIndex: 1, TabStates: [{ TabURL: 'https://same.test', TITLE: 'one' }, { TabURL: 'https://same.test', TITLE: 'two', IsPinned: true }] }, { SelectedTabIndex: 0, TabStates: [{ TabURL: 'https://same.test', TITLE: 'three' }] }] }
  writeFileSync(join(safari, 'LastSession.plist'), plist(session))
  writeFileSync(join(p, 'LastSession.plist'), plist(session))
  const discovery = discoverSafariDirectProfiles({ safariDirectory: safari })
  assert.equal(discovery.profiles.length, 2)
  assert.notEqual(discovery.profiles[0].sourceId, discovery.profiles[1].sourceId)
  const data = readSafariDirectProfile({ sourceProfilePath: p, stores: { tabs: true } })
  assert.equal(data.profiles.length, 1)
  assert.equal(data.profiles[0].tabs.length, 3)
  assert.deepEqual(data.profiles[0].tabs.map(tab => [tab.windowIndex, tab.sourceIndex, tab.active]), [[0, 0, false], [0, 1, true], [1, 0, true]])
  assert.equal(new Set(data.profiles[0].tabs.map(tab => tab.sourceId)).size, 3)
  assert.equal(data.profiles[0].tabs[1].pinned, true)
})

test('Safari XML and binary plists preserve empty folders, duplicate bookmarks and reading-list roles', t => {
  const root = temporary(t)
  const content = plist({ Children: [{ WebBookmarkType: 'WebBookmarkTypeList', Title: 'Reading', WebBookmarkIdentifier: 'com.apple.ReadingList', Children: [{ WebBookmarkType: 'WebBookmarkTypeLeaf', URLString: 'https://same.test', URIDictionary: { title: 'one' } }, { WebBookmarkType: 'WebBookmarkTypeLeaf', URLString: 'https://same.test', URIDictionary: { title: 'two' } }] }, { WebBookmarkType: 'WebBookmarkTypeList', Title: 'empty', Children: [] }] })
  const path = join(root, 'Bookmarks.plist'); writeFileSync(path, content)
  if (process.platform === 'darwin') execFileSync('/usr/bin/plutil', ['-convert', 'binary1', path])
  const data = readSafariDirectProfile({ sourceProfilePath: root, stores: { bookmarks: true } })
  assert.equal(data.warnings.length, 0)
  assert.equal(data.profiles[0].bookmarks.length, 2)
  const folder = data.profiles[0].bookmarks[0]
  assert.equal(folder.type, 'folder')
  if (folder.type === 'folder') { assert.equal(folder.role, 'readingList'); assert.equal(folder.children.length, 2) }
  assert.throws(() => parseSafariPlist(Buffer.from('<plist><dict><key>x</key><string>open</dict></plist>')), /Malformed/)
  assert.throws(() => parseSafariPlist(Buffer.from('<!DOCTYPE plist [<!ENTITY x SYSTEM "file:///secret">]><plist><string>&x;</string></plist>')), /entity/)
})

test('Safari direct history uses synthetic SQLite snapshot, preserves repeated visits and fractional Cocoa timestamps', { skip: !existsSync('/usr/bin/sqlite3') }, t => {
  const root = temporary(t)
  const db = join(root, 'History.db')
  execFileSync('/usr/bin/sqlite3', [db, "CREATE TABLE history_items(id INTEGER PRIMARY KEY,url TEXT,visit_count INTEGER); CREATE TABLE history_visits(id INTEGER PRIMARY KEY,history_item INTEGER,title TEXT,visit_time REAL); INSERT INTO history_items VALUES(1,'https://same.test',2); INSERT INTO history_visits VALUES(7,1,'first',1.5),(8,1,'second',2.25);"])
  const before = readFileSync(db)
  const data = readSafariDirectProfile({ sourceProfilePath: root, stores: { history: true } })
  assert.deepEqual(data.profiles[0].history.map(e => e.visitTime), [978307201500, 978307202250])
  assert.equal(data.profiles[0].history.length, 2)
  assert.equal(data.warnings.length, 0)
  assert.deepEqual(readFileSync(db), before)
})

test('Safari direct reads reject linked history and linked WAL files without following them', t => {
  const root = temporary(t)
  const outside = join(root, 'outside'); mkdirSync(outside)
  const source = join(root, 'source'); mkdirSync(source)
  writeFileSync(join(outside, 'History.db'), 'synthetic-only')
  symlinkSync(join(outside, 'History.db'), join(source, 'History.db'))
  const data = readSafariDirectProfile({ sourceProfilePath: source, stores: { history: true } })
  assert.equal(data.profiles[0].history.length, 0)
  assert.ok(data.warnings.some(w => w.kind === 'history' && w.code === 'unreadable'))
  rmSync(join(source, 'History.db'))
  writeFileSync(join(source, 'History.db'), 'synthetic-only')
  symlinkSync(join(outside, 'History.db'), join(source, 'History.db-wal'))
  assert.ok(readSafariDirectProfile({ sourceProfilePath: source, stores: { history: true } }).warnings.some(w => w.code === 'unreadable'))
})

test('Safari direct history includes committed WAL data from a still-open synthetic database', { skip: !existsSync('/usr/bin/sqlite3'), timeout: 15000 }, async t => {
  const root = temporary(t)
  const db = join(root, 'History.db')
  const child = spawn('/usr/bin/sqlite3', [db], { stdio: ['pipe', 'pipe', 'pipe'] })
  t.after(() => child.kill())
  let stdout = ''
  const ready = new Promise<void>((resolve, reject) => {
    child.stdout.on('data', chunk => { stdout += String(chunk); if (stdout.includes('READY')) resolve() })
    child.once('error', reject)
    child.once('exit', () => reject(new Error('Synthetic SQLite fixture exited before READY.')))
  })
  child.stdin.write("PRAGMA journal_mode=WAL;\nPRAGMA wal_autocheckpoint=0;\nCREATE TABLE history_items(id INTEGER PRIMARY KEY,url TEXT,visit_count INTEGER);\nCREATE TABLE history_visits(id INTEGER PRIMARY KEY,history_item INTEGER,title TEXT,visit_time REAL);\nINSERT INTO history_items VALUES(1,'https://wal.test',1);\nINSERT INTO history_visits VALUES(3,1,'wal-only',4.5);\nSELECT 'READY';\n")
  await ready
  assert.ok(existsSync(`${db}-wal`))
  const data = readSafariDirectProfile({ sourceProfilePath: root, stores: { history: true } })
  assert.equal(data.profiles[0].history.length, 1)
  assert.equal(data.profiles[0].history[0].title, 'wal-only')
  assert.equal(data.warnings.length, 0)
  const exited = once(child, 'exit')
  child.stdin.end('.exit\n')
  await exited
})

test('Safari direct absent/unsupported schemas are warnings, no secret access or cross-profile fallback', t => {
  const root = temporary(t)
  writeFileSync(join(root, 'BrowserState.db'), 'unsupported fixture')
  writeFileSync(join(root, 'LastSession.plist'), plist({ WrongSchema: [] }))
  const data = readSafariDirectProfile({ sourceProfilePath: root, stores: { bookmarks: true, history: true, tabs: true, cookies: true, passwords: true, creditCards: true, extensions: true } })
  for (const kind of ['bookmarks', 'history', 'tabs', 'cookies', 'passwords', 'creditCards', 'extensions']) assert.ok(data.warnings.some(w => w.kind === kind))
  assert.deepEqual(data.passwords, [])
  assert.deepEqual(data.profiles[0].tabs, [])
  const controller = new AbortController(); controller.abort()
  assert.throws(() => readSafariDirectProfile({ sourceProfilePath: root, stores: {}, signal: controller.signal }), /abort/i)
  assert.equal(readSafariDirectProfile({ sourceProfilePath: root, stores: {} }).warnings.length, 0)
})

test('Safari native writes place toolbar children in native toolbar, require acknowledgements, and never inflate counts', async () => {
  const bookmarks = parseBookmarksHtml(bookmarkHtml)
  let actual: unknown
  let parentId: string | undefined
  const result = await writeSafariSessionStores({ writer: { importBookmarks: async (nodes, options) => { actual = nodes; parentId = options.parentId; return { success: true, imported: ['bookmarks'] } }, importHistory: async () => ({ success: true, counts: { history: 999 } }), flushProfileStores: async () => {} }, bookmarks, history: [{ url: 'https://same.test' }] })
  assert.equal(parentId, '1')
  assert.equal(bookmarks[0].type, 'folder')
  if (bookmarks[0].type === 'folder') assert.deepEqual(actual, bookmarks[0].children)
  assert.equal(result.counts.bookmarks, 0)
  assert.equal(result.counts.history, 0)
  assert.deepEqual(result.imported, [])
  assert.ok(result.warnings.every(w => /acknowledge/.test(w)))
})

function bookmarkRootsFixture(): SafariBookmarkNode[] {
  const link = (sourceId: string): SafariBookmarkNode => ({ type: 'bookmark', title: sourceId, sourceId, url: 'https://same.test' })
  return [{ type: 'folder', role: 'root', title: 'Source Root', children: [
    { type: 'folder', role: 'toolbar', title: 'Bookmarks Bar', children: [link('toolbar-one'), link('toolbar-two')] },
    { type: 'folder', role: 'menu', title: 'Bookmarks Menu', children: [link('menu')] },
    { type: 'folder', role: 'readingList', title: 'Reading List', children: [link('reading')] },
    { type: 'folder', title: 'Toolbar', children: [link('custom')] },
    { type: 'folder', role: 'other', title: 'Other', children: [link('other')] },
    { type: 'folder', role: 'mobile', title: 'Mobile', children: [link('mobile')] },
  ] }]
}

test('Safari native bookmark batches unwrap system roots but preserve menus, reading lists and custom folders whole', async () => {
  const bookmarks = bookmarkRootsFixture()
  const before = structuredClone(bookmarks)
  const calls: Array<{ parentId: string; nodes: SafariBookmarkNode[] }> = []
  let flushes = 0
  const writer: SafariNativeStoreWriter = {
    async importBookmarks(nodes, { parentId }) {
      assert.equal(this, writer)
      calls.push({ parentId, nodes })
      return { counts: { bookmarkUrls: countSafariBookmarkLinks(nodes) } }
    },
    async flushProfileStores() { flushes++ },
  }
  const result = await writeSafariSessionStores({ writer, bookmarks })
  assert.deepEqual(calls.map(call => call.parentId), ['1', '2', '3'])
  assert.deepEqual(calls[0].nodes.map(node => node.sourceId), ['toolbar-one', 'toolbar-two'])
  assert.deepEqual(calls[1].nodes.map(node => node.title), ['Bookmarks Menu', 'Reading List', 'Toolbar', 'other'])
  assert.deepEqual(calls[1].nodes.map(node => node.type), ['folder', 'folder', 'folder', 'bookmark'])
  assert.deepEqual(calls[2].nodes.map(node => node.sourceId), ['mobile'])
  assert.deepEqual(bookmarks, before)
  assert.equal(result.counts.bookmarks, 7)
  assert.deepEqual(result.imported, ['bookmarks'])
  assert.deepEqual(result.warnings, [])
  assert.equal(flushes, 1)
})

test('Safari bookmark destination batch failure retains prior acknowledgements and attempts later roots', async () => {
  const parents: string[] = []
  const result = await writeSafariSessionStores({
    bookmarks: bookmarkRootsFixture(),
    writer: {
      async importBookmarks(nodes, { parentId }) {
        parents.push(parentId)
        if (parentId === '2') throw new Error('Synthetic Other Bookmarks failure')
        return { counts: { bookmarkUrls: countSafariBookmarkLinks(nodes) } }
      },
      async flushProfileStores() {},
    },
  })
  assert.deepEqual(parents, ['1', '2', '3'])
  assert.equal(result.counts.bookmarks, 3)
  assert.deepEqual(result.imported, ['bookmarks'])
  assert.ok(result.warnings.some(warning => /parent 2 failed/.test(warning)))
})

test('Safari bookmark batches aggregate only each destination native acknowledgement', async () => {
  const result = await writeSafariSessionStores({
    bookmarks: bookmarkRootsFixture(),
    writer: {
      async importBookmarks(_nodes, { parentId }) {
        if (parentId === '1') return { success: false, counts: { bookmarkUrls: 1 }, skipped: [{ surface: 'bookmarks', reason: 'synthetic rejected row', count: 1 }] }
        if (parentId === '2') return { success: true, imported: ['bookmarks'] }
        return { success: true, counts: { bookmarkUrls: 1 } }
      },
      async flushProfileStores() {},
    },
  })
  assert.equal(result.counts.bookmarks, 2)
  assert.deepEqual(result.imported, ['bookmarks'])
  assert.ok(result.warnings.some(warning => /acknowledged 1 of 2/.test(warning)))
  assert.ok(result.warnings.some(warning => /did not acknowledge/.test(warning)))
})

test('Safari native partial failures preserve earlier counts and still attempt independent stores', async () => {
  let chunks = 0
  const writer: SafariNativeStoreWriter = { importBookmarks: async () => { throw new Error('synthetic') }, importHistory: async entries => { if (++chunks === 2) throw new Error('synthetic'); return { success: true, counts: { history: entries.length } } }, flushProfileStores: async () => { throw new Error('synthetic') } }
  const result = await writeSafariSessionStores({ writer, bookmarks: parseBookmarksHtml(bookmarkHtml), history: Array.from({ length: 501 }, () => ({ url: 'https://same.test' })) })
  assert.equal(chunks, 2)
  assert.deepEqual(result.counts, { bookmarks: 0, history: 250 })
  assert.deepEqual(result.imported, ['history'])
  assert.ok(result.warnings.some(w => /durability/.test(w)))
})

test('Safari writer unavailable APIs and empty stores report zero, never success-by-input-size', async () => {
  const result = await writeSafariSessionStores({ writer: {}, bookmarks: parseBookmarksHtml(bookmarkHtml), history: [{ url: 'https://same.test' }] })
  assert.deepEqual(result.counts, { bookmarks: 0, history: 0 })
  assert.equal(result.warnings.length, 2)
  const empty = await writeSafariSessionStores({ writer: {}, bookmarks: [], history: [] })
  assert.deepEqual(empty.warnings, [])
})

test('Safari session boundary rejects malformed capabilities and history keeps its native receiver', async () => {
  for (const invalid of [null, undefined, 'session', { importHistory: 1 }, { importBookmarks: null }, { flushProfileStores: true }]) assert.equal(isSafariNativeStoreWriter(invalid), false)
  assert.equal(isSafariNativeStoreWriter({}), true)
  const writer: SafariNativeStoreWriter = {
    async importHistory(entries) {
      assert.equal(this, writer)
      return { counts: { history: entries.length } }
    },
    async flushProfileStores() { assert.equal(this, writer) },
  }
  assert.equal(isSafariNativeStoreWriter(writer), true)
  const result = await writeSafariSessionStores({ writer, history: [{ url: 'https://synthetic.test' }] })
  assert.equal(result.counts.history, 1)
  assert.deepEqual(result.warnings, [])
})

function archiveHarness(data: SafariImportData) {
  const written: unknown[] = []
  const passwords: unknown[] = []
  const deps = {
    captureBrowserImportFailure: () => {},
    captureBrowserImportStage: () => {},
    importPasswordEntriesToProfile: async (_profile: unknown, entries: unknown[]) => { passwords.push(...entries); return { importedCount: entries.length, skippedCount: 0, warnings: [] } },
    readSafariDirectProfile: () => data,
    readSafariExport: () => data,
    session: { fromPartition: () => ({ importHistory: async (entries: unknown[]) => { written.push(...entries); return { counts: { history: entries.length } } }, flushProfileStores: async () => {} }) },
  } as unknown as SafariArchiveImportDeps
  return {
    importArchive: (options: Parameters<typeof importSafariArchiveToProfile>[0]) => importSafariArchiveToProfile(options, deps),
    importDirect: (options: Parameters<typeof importSafariDirectToProfile>[0]) => importSafariDirectToProfile(options, deps),
    written, passwords,
  }
}

test('Safari archive apply refuses ambiguous source profiles; selected history and passwords use actual writers', async () => {
  const data = parseSafariExportFiles(files([['History - Work.json', history()], ['History - Work.json', history()], ['Passwords.csv', 'URL,Username,Password\nhttps://same.test,user,synthetic']]), { sourceId: 'fixture', stores: { history: true, passwords: true } })
  const h = archiveHarness(data)
  const profile = { partition: 'fixture-only' } as Parameters<typeof importSafariArchiveToProfile>[0]['profile']
  const ambiguous = await h.importArchive({ archivePath: '/synthetic', profile, stores: { history: true } })
  assert.equal(ambiguous.counts.history, 0)
  assert.equal(h.written.length, 0)
  assert.ok(ambiguous.warnings.some(w => /multiple source profiles/.test(w)))
  const selected = await h.importArchive({ archivePath: '/synthetic', profile, sourceProfileId: data.profiles[1].sourceId, stores: { history: true, passwords: true } })
  assert.equal(selected.counts.history, 2)
  assert.equal(selected.counts.passwords, 1)
  assert.equal(h.passwords.length, 1)
})

test('Safari direct apply never writes passwords/cookies; native history API is used', async () => {
  const data: SafariImportData = { sourceId: 'fixture', bookmarks: [], passwords: [{ origin: 'https://same.test', username: 'user', password: 'synthetic' }], profiles: [{ sourceId: 'fixture', sourcePath: '/synthetic', bookmarks: [], tabs: [], extensions: [], history: [{ url: 'https://same.test' }] }], warnings: [] }
  const h = archiveHarness(data)
  const result = await h.importDirect({ sourceProfilePath: '/synthetic', profile: { partition: 'fixture-only' } as Parameters<typeof importSafariDirectToProfile>[0]['profile'], stores: { history: true, passwords: true, cookies: true } })
  assert.equal(result.counts.history, 1)
  assert.equal(h.passwords.length, 0)
})
