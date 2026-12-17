import assert from 'node:assert/strict'
import { chmod, lstat, mkdtemp, open, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { BROWSER_SHELL_READ_TEXT_FILE_MAX_BYTES } from '../../src/shared/files/contracts.ts'
import { createTextFileWriter, textFileRevision } from '../../src/main/lib/files/write-text-file.ts'
import type { FileSaveStorage } from '../../src/main/lib/files/file-save-storage.ts'

const nativePath = join(process.cwd(), 'native', 'macos-file-exchange', 'build', 'Release', 'file_exchange.node')
const native = process.platform === 'darwin' && existsSync(nativePath)
  ? createRequire(import.meta.url)(nativePath) as Pick<FileSaveStorage, 'exchangeFiles'> : null
const emulatedExchangeFiles: FileSaveStorage['exchangeFiles'] = async (source, target) => {
  const heldPath = `${source}.held`
  await rename(target, heldPath)
  await rename(source, target)
  await rename(heldPath, source)
}
const exchangeFiles = native?.exchangeFiles ?? emulatedExchangeFiles
const createWriter = (exchange = exchangeFiles) => createTextFileWriter({
  exchangeFiles: exchange,
  recoveryRoot: async (target) => join(dirname(target), '.recovery'),
})
const writeBrowserShellTextFile = createWriter()

async function recoveryPaths(path: string): Promise<string[]> {
  const root = join(dirname(path), '.recovery')
  return (await readdir(root)).map((entry) => join(root, entry, `previous-${basename(path)}`))
}

test('file saves preserve UTF-8, BOMs, UTF-16, CRLF and executable permissions', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'radius-edit-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const formats = [
    (text: string) => Buffer.from(text),
    (text: string) => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)]),
    (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]),
    (text: string) => Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, 'utf16le').swap16()]),
  ]
  for (const [index, encode] of formats.entries()) {
    const path = join(directory, `${index}.txt`)
    const original = encode('before\r\n')
    await writeFile(path, original)
    await chmod(path, 0o755)
    const result = await writeBrowserShellTextFile({ path, content: 'après 😀\r\n', expectedRevision: textFileRevision(original)! })
    assert.equal(result.success, true)
    const saved = await readFile(path)
    assert.deepEqual(saved, encode('après 😀\r\n'))
    assert.equal((await stat(path)).mode & 0o777, 0o755)
    if (result.success) {
      assert.equal(result.revision, textFileRevision(saved))
      assert.equal(result.sizeBytes, saved.length)
    }
  }
  assert.equal((await readdir(directory)).length, formats.length + 1)
  assert.equal((await readdir(join(directory, '.recovery'))).length, formats.length)
})

test('conflicts never overwrite external changes, including same-size edits', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'radius-edit-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'file.txt')
  await writeFile(path, 'other')
  const result = await writeBrowserShellTextFile({ path, content: 'mine', expectedRevision: textFileRevision(Buffer.from('first'))! })
  assert.equal(result.success, false)
  if (!result.success) assert.equal(result.conflict, true)
  assert.equal(await readFile(path, 'utf8'), 'other')
})

test('concurrent saves of one revision have exactly one winner', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'radius-edit-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'file.txt')
  await writeFile(path, 'original')
  const expectedRevision = textFileRevision(Buffer.from('original'))!
  const results = await Promise.all(['first', 'second'].map((content) => writeBrowserShellTextFile({ path, content, expectedRevision })))
  assert.equal(results.filter((result) => result.success).length, 1)
  assert.equal(results.filter((result) => !result.success && result.conflict).length, 1)
  assert.ok(['first', 'second'].includes(await readFile(path, 'utf8')))
  assert.deepEqual(await readdir(directory), ['.recovery', 'file.txt'])
  assert.equal((await recoveryPaths(path)).length, 1)
})

test('saving a symlink updates its target without replacing the link', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'radius-edit-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const target = join(directory, 'target.txt')
  const path = join(directory, 'link.txt')
  await writeFile(target, 'original')
  await symlink(target, path)
  const result = await writeBrowserShellTextFile({ path, content: 'saved', expectedRevision: textFileRevision(Buffer.from('original'))! })
  assert.equal(result.success, true)
  assert.equal((await lstat(path)).isSymbolicLink(), true)
  assert.equal(await readFile(target, 'utf8'), 'saved')
})

test('rejects missing, non-regular, oversized, invalid text and incomplete requests', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'radius-edit-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'file.txt')
  const expectedRevision = textFileRevision(Buffer.from('original'))!
  await writeFile(path, 'original')
  for (const request of [
    { path: 'relative.txt', content: '', expectedRevision },
    { path, content: 'save', expectedRevision: '' },
    { path: directory, content: 'save', expectedRevision },
    { path: join(directory, 'missing'), content: 'save', expectedRevision },
    { path, content: '\0', expectedRevision },
    { path, content: '\ud800', expectedRevision },
    { path, content: 'é'.repeat(BROWSER_SHELL_READ_TEXT_FILE_MAX_BYTES), expectedRevision },
  ]) {
    assert.equal((await writeBrowserShellTextFile(request)).success, false)
    assert.equal(await readFile(path, 'utf8'), 'original')
  }
  const oversized = Buffer.alloc(BROWSER_SHELL_READ_TEXT_FILE_MAX_BYTES + 1, 'a')
  await writeFile(path, oversized)
  assert.equal((await writeBrowserShellTextFile({ path, content: 'truncated', expectedRevision: textFileRevision(oversized)! })).success, false)
  assert.deepEqual(await readFile(path), oversized)
})

test('only lossless text snapshots receive editable revisions', () => {
  assert.ok(textFileRevision(Buffer.alloc(0)))
  assert.ok(textFileRevision(Buffer.from('hello 😀')))
  assert.equal(textFileRevision(Buffer.from([0xc3, 0x28])), null)
  assert.equal(textFileRevision(Buffer.from([0, 1, 2])), null)
  assert.equal(textFileRevision(Buffer.from([0xff, 0xfe, 0x61])), null)
})

test('external writes in the final check/exchange window are preserved and reported as conflicts', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'radius-edit-race-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'file.txt')
  await writeFile(path, 'original')
  const writer = createWriter(async (source, target) => {
    execFileSync(process.execPath, ['-e', 'require("node:fs").writeFileSync(process.argv[1], "external editor update")', target])
    await exchangeFiles(source, target)
  })
  const result = await writer({ path, content: 'Radius draft', expectedRevision: textFileRevision(Buffer.from('original'))! })
  assert.equal(result.success, false)
  if (result.success) return
  assert.equal(result.conflict, true)
  assert.ok(result.recoveryPath)
  assert.equal(await readFile(result.recoveryPath, 'utf8'), 'external editor update')
  assert.equal(await readFile(path, 'utf8'), 'Radius draft')
  const record = JSON.parse(await readFile(join(dirname(result.recoveryPath), 'record.json'), 'utf8'))
  assert.equal(record.path, path)
  assert.equal((await stat(dirname(result.recoveryPath))).mode & 0o777, 0o700)
})

test('an atomic external replacement just before exchange preserves the actual displaced inode', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'radius-edit-race-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'file.txt')
  await writeFile(path, 'original')
  const writer = createWriter(async (source, target) => {
    const externalPath = join(directory, 'external.tmp')
    await writeFile(externalPath, 'external replacement')
    await rename(externalPath, target)
    await exchangeFiles(source, target)
  })
  const result = await writer({ path, content: 'Radius draft', expectedRevision: textFileRevision(Buffer.from('original'))! })
  assert.equal(result.success, false)
  if (result.success) return
  assert.equal(result.conflict, true)
  assert.equal(await readFile(result.recoveryPath!, 'utf8'), 'external replacement')
})

test('writes through an already-open descriptor remain recoverable even after a successful save', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'radius-edit-race-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'file.txt')
  await writeFile(path, 'original')
  const externalHandle = await open(path, 'r+')
  try {
    const result = await writeBrowserShellTextFile({ path, content: 'Radius draft', expectedRevision: textFileRevision(Buffer.from('original'))! })
    assert.equal(result.success, true)
    await externalHandle.write('external', 0, 'utf8')
    const [recoveryPath] = await recoveryPaths(path)
    assert.equal(await readFile(recoveryPath, 'utf8'), 'external')
    assert.equal(await readFile(path, 'utf8'), 'Radius draft')
  } finally {
    await externalHandle.close()
  }
})

test('a write after exchange is not rolled back or overwritten during conflict handling', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'radius-edit-race-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'file.txt')
  await writeFile(path, 'original')
  const writer = createWriter(async (source, target) => {
    await exchangeFiles(source, target)
    await writeFile(target, 'newer external content')
  })
  const result = await writer({ path, content: 'Radius draft', expectedRevision: textFileRevision(Buffer.from('original'))! })
  assert.equal(result.success, false)
  if (result.success) return
  assert.equal(result.conflict, true)
  assert.equal(await readFile(result.recoveryPath!, 'utf8'), 'original')
  assert.equal(await readFile(path, 'utf8'), 'newer external content')
})

test('post-exchange validation failures retain the recovery file and report its location', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'radius-edit-race-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'file.txt')
  await writeFile(path, 'original')
  const writer = createWriter(async (source, target) => {
    await writeFile(target, Buffer.alloc(BROWSER_SHELL_READ_TEXT_FILE_MAX_BYTES + 1, 'x'))
    await exchangeFiles(source, target)
  })
  const result = await writer({ path, content: 'Radius draft', expectedRevision: textFileRevision(Buffer.from('original'))! })
  assert.equal(result.success, false)
  if (result.success) return
  assert.equal(result.conflict, true)
  assert.match(result.error, /could not be verified/)
  assert.equal((await stat(result.recoveryPath!)).size, BROWSER_SHELL_READ_TEXT_FILE_MAX_BYTES + 1)
})

test('unsupported exchanges leave the target alone and retain the candidate for inspection', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'radius-edit-race-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'record.json')
  await writeFile(path, 'original')
  const writer = createWriter(async () => { throw new Error('Operation not supported') })
  const result = await writer({ path, content: 'Radius draft', expectedRevision: textFileRevision(Buffer.from('original'))! })
  assert.equal(result.success, false)
  assert.equal(await readFile(path, 'utf8'), 'original')
  if (result.success) return
  assert.equal(await readFile(result.recoveryPath!, 'utf8'), 'Radius draft')
  assert.equal((await writeBrowserShellTextFile({ path, content: 'saved', expectedRevision: textFileRevision(Buffer.from('original'))! })).success, true)
})

test('an ambiguous exchange error never deletes a potentially displaced version', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'radius-edit-race-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'file.txt')
  await writeFile(path, 'original')
  const writer = createWriter(async (source, target) => {
    await exchangeFiles(source, target)
    throw new Error('Uncertain exchange outcome')
  })
  const result = await writer({ path, content: 'Radius draft', expectedRevision: textFileRevision(Buffer.from('original'))! })
  assert.equal(result.success, false)
  if (result.success) return
  assert.equal(await readFile(result.recoveryPath!, 'utf8'), 'original')
  assert.equal(await readFile(path, 'utf8'), 'Radius draft')
})

test('native macOS exchange swaps existing files and never creates a missing destination', { skip: !native && 'Build the macos-file-exchange addon to exercise the OS primitive' }, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'radius-native-exchange-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const source = join(directory, 'source')
  const target = join(directory, 'target')
  await writeFile(source, 'draft')
  await writeFile(target, 'external')
  await native!.exchangeFiles(source, target)
  assert.equal(await readFile(source, 'utf8'), 'external')
  assert.equal(await readFile(target, 'utf8'), 'draft')
  await assert.rejects(native!.exchangeFiles(source, join(directory, 'missing')))
  assert.equal(await readFile(source, 'utf8'), 'external')
  assert.throws(() => native!.exchangeFiles('relative', target), /absolute/)
})
