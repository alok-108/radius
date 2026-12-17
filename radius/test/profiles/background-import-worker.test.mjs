// Build the main bundle first: this tests the shipped worker, not a mock reader.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createCipheriv } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import * as fixtures from '../../../packages/profile-extractor/test/chromium-reader-fixtures.ts'
import { readImportInBackground } from '../../src/main/features/profiles/import/background-import-task.ts'

const bundle = { bundleDirectory: () => fileURLToPath(new URL('../../out/main', import.meta.url)) }
const read = (task, context) => readImportInBackground(task, context, bundle)

test('a locked source database does not stop main-thread timers', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'radius-worker-heartbeat-'))
  const path = join(directory, 'History')
  execFileSync('sqlite3', [path, `CREATE TABLE urls(url,title,visit_count,typed_count,last_visit_time,hidden);
    INSERT INTO urls VALUES('https://example.invalid','Fixture',1,0,13300000000000000,0);`])
  const child = spawn('sqlite3', [path], { stdio: ['pipe', 'pipe', 'pipe'] })
  const closed = once(child, 'close')
  let heartbeat
  let release
  try {
    const ready = new Promise((resolve, reject) => {
      child.stdout.on('data', chunk => { if (chunk.toString().includes('READY')) resolve() })
      child.once('error', reject)
      child.once('exit', () => reject(new Error('Lock fixture exited early')))
    })
    child.stdin.write('BEGIN EXCLUSIVE;\n.print READY\n')
    await ready
    let ticks = 0
    heartbeat = setInterval(() => ticks++, 10)
    const result = read({ kind: 'chromium', source: 'chrome', profilePath: directory, store: 'history' })
    release = setTimeout(() => child.stdin.end('COMMIT;\n.quit\n'), 300)
    const data = await result
    assert.ok(ticks >= 10, `main loop remained responsive (${ticks} ticks)`)
    assert.equal(data.batch.entries[0].url, 'https://example.invalid')
    assert.equal(data.skipped, 0)
  } finally {
    clearInterval(heartbeat)
    clearTimeout(release)
    if (!child.stdin.writableEnded) child.stdin.end('ROLLBACK;\n.quit\n')
    await closed
    rmSync(directory, { recursive: true, force: true })
  }
})

test('worker requests the shared key and decrypts without modifying it', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'radius-worker-key-'))
  const key = Buffer.alloc(16, 7)
  const cipher = createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 32))
  const encrypted = Buffer.concat([Buffer.from('v10'), cipher.update('synthetic-password'), cipher.final()])
  try {
    execFileSync('sqlite3', [join(directory, 'Login Data'), `
      CREATE TABLE logins(origin_url,username_value,password_value,blacklisted_by_user);
      INSERT INTO logins VALUES('https://example.invalid','fixture',x'${encrypted.toString('hex')}',0);`])
    let requests = 0
    const result = await read({ kind: 'chromium', source: 'chrome', profilePath: directory, store: 'passwords' },
      { key: async source => { assert.equal(source, 'chrome'); requests++; return key } })
    assert.equal(requests, 1)
    assert.equal(result.batch.entries[0].password, 'synthetic-password')
    assert.ok(key.every(byte => byte === 7), 'shared context retains ownership of its key')
    await assert.rejects(read({ kind: 'chromium', source: 'chrome', profilePath: directory, store: 'passwords' }),
      /Source access was not granted/)
  } finally {
    key.fill(0)
    rmSync(directory, { recursive: true, force: true })
  }
})

test('encrypted Chrome tabs reuse the authorized key in a worker without changing the caller key', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'radius-worker-session-'))
  const key = Buffer.alloc(16, 7)
  try {
    mkdirSync(join(directory, 'Sessions_Encrypted'))
    const encrypted = [...fixtures.tab(1), fixtures.marker()].map(record => {
      const cipher = createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 32))
      return Buffer.concat([Buffer.from('v10'), cipher.update(record), cipher.final()])
    })
    writeFileSync(join(directory, 'Sessions_Encrypted', 'Session_9007199254740993'), fixtures.session(encrypted, 5))
    const profile = { id: 'synthetic', browser: 'chrome', browserName: 'Chrome', profileName: 'Fixture',
      profilePath: directory, supportedSurfaces: ['tabs'], availability: [], warnings: ['chromium-session-locked'] }
    let requests = 0
    const result = await read({ kind: 'chromium-session', profile }, { key: async source => {
      assert.equal(source, 'chrome'); requests++; return key
    } })
    assert.equal(requests, 1)
    assert.equal(result.pendingImportedTabsSnapshot.tabs[0].url, 'https://duplicate.example/')
    assert.equal(result.warnings.some(warning => warning.includes('chromium-session-locked')), false)
    assert.ok(key.every(byte => byte === 7))
    await assert.rejects(read({ kind: 'chromium-session', profile }), /Source access was not granted/)
    await assert.rejects(read({ kind: 'chromium-session', profile }, { key: async () => { throw new Error('denied') } }),
      /selected browser data could not be read/)
  } finally {
    key.fill(0)
    rmSync(directory, { recursive: true, force: true })
  }
})

test('worker reads Dia tab artwork for a dia-favicons task without a Chromium store', async () => {
  const root = mkdtempSync(join(tmpdir(), 'radius-worker-dia-favicons-'))
  try {
    const userDataPath = join(root, 'Dia', 'User Data')
    const profilePath = join(userDataPath, 'Default')
    mkdirSync(profilePath, { recursive: true })
    mkdirSync(join(root, 'Dia', 'Favicons'))
    const png = Buffer.alloc(33)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png)
    png.writeUInt32BE(13, 8)
    png.write('IHDR', 12, 'latin1')
    png.writeUInt32BE(64, 16)
    png.writeUInt32BE(64, 20)
    // md5("content_11111111-2222-4333-8444-555555555555"), as Dia names it.
    writeFileSync(join(root, 'Dia', 'Favicons', 'ed73c06f09802885cf61385ec4a63dbe'), png)
    const icons = await read({ kind: 'dia-favicons', profilePath, userDataPath, tabs: [
      { url: 'https://calendar.google.com', sourceId: '11111111-2222-4333-8444-555555555555' },
      { url: 'https://missing.example/' },
    ] })
    assert.deepEqual(icons, [`data:image/png;base64,${png.toString('base64')}`, null])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
