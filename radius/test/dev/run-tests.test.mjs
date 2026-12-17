import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { matches, parseArgs, plan } from '../../scripts/run-tests.mjs'

const radiusRoot = path.resolve(import.meta.dirname, '../..')
const runner = path.join(radiusRoot, 'scripts', 'run-tests.mjs')
// Without this an inner test runner reports to this one and skips its own reporters.
// A CI shard setting would make the runner under test pick only its shard's files.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'NODE_TEST_CONTEXT' && key !== 'RADIUS_TEST_SHARD'))

const row = (file, lane = 'unit') => ({ file, lane, group: file.split('/').slice(0, 3).join('/') })
const ROWS = [
  row('radius/test/settings/a.test.ts'),
  row('radius/test/settings-sync/b.test.ts'),
  row('radius/test/tabs/c-electron.test.mjs', 'macos'),
  row('radius/test/tabs/d-radius-e2e.test.mjs', 'e2e'),
  row('packages/chat-ui/tests/e.test.tsx', 'vitest'),
]
const files = planned => planned.files.map(file => file.file)

test('with no arguments the default lanes run: unit everywhere, macOS files on macOS', () => {
  const options = parseArgs([])
  assert.deepEqual(files(plan(ROWS, options, 'linux')), ['radius/test/settings/a.test.ts', 'radius/test/settings-sync/b.test.ts'])
  assert.deepEqual(files(plan(ROWS, options, 'darwin')), ['radius/test/settings/a.test.ts', 'radius/test/settings-sync/b.test.ts', 'radius/test/tabs/c-electron.test.mjs'])
})

test('a selector is a directory name or a path prefix, from radius/ or the repository', () => {
  const select = (...selectors) => files(plan(ROWS, parseArgs(selectors)))
  assert.deepEqual(select('settings'), ['radius/test/settings/a.test.ts'], 'a name matches that directory only, not settings-sync')
  assert.deepEqual(select('test/settings/a.test.ts'), ['radius/test/settings/a.test.ts'])
  assert.deepEqual(select('radius/test/settings/'), ['radius/test/settings/a.test.ts'])
  assert.deepEqual(select('packages/chat-ui'), ['packages/chat-ui/tests/e.test.tsx'])
  assert.equal(matches('test/sett', ROWS[0]), false, 'a prefix ends at a path separator')
})

test('arguments that would run nothing are errors, not empty passing runs', () => {
  assert.match(plan(ROWS, parseArgs(['no-such-dir'])).error, /No test files match: no-such-dir/)
  assert.match(plan(ROWS, parseArgs(['--lane', 'e2e'])).error, /Unknown lanes: e2e/)
  // The file exists, but in a lane with its own command: say so.
  assert.match(plan(ROWS, parseArgs(['test/tabs/d-radius-e2e.test.mjs'])).error, /only in lanes this runner does not start/)
  assert.throws(() => parseArgs(['--lanes', 'unit']), /Unknown option --lanes/)
})

test('the runner exits non-zero for a selector that matches nothing, even through a symlinked path', () => {
  // The entry check compares this file with the invoked path; a mismatch
  // skips main() and exits 0 having run nothing.
  const dir = mkdtempSync(path.join(tmpdir(), 'radius runner '))
  try {
    const link = path.join(dir, 'run-tests.mjs')
    symlinkSync(runner, link)
    const result = spawnSync(process.execPath, [link, 'no-such-dir'], { encoding: 'utf8', env })
    assert.equal(result.status, 2, 'a runner that skips main() exits 0 without running anything')
    assert.match(result.stderr, /No test files match: no-such-dir/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a run reports each file: passes, failures by name, and files that ran nothing', (t) => {
  const dir = mkdtempSync(path.join(radiusRoot, 'test', 'tmp-run-tests-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const out = mkdtempSync(path.join(tmpdir(), 'run-tests-'))
  t.after(() => rmSync(out, { recursive: true, force: true }))
  writeFileSync(path.join(dir, 'passes.test.mjs'), "import test from 'node:test'\ntest('one', () => {})\ntest('two', () => {})\n")
  writeFileSync(path.join(dir, 'fails.test.mjs'), "import test from 'node:test'\ntest('ok', () => {})\ntest('broken thing', () => { throw new Error('x') })\n")
  writeFileSync(path.join(dir, 'idle.test.mjs'), "import test from 'node:test'\ntest('skipped', { skip: 'not here' }, () => {})\n")
  const results = path.join(out, 'results.json')
  const selector = path.relative(radiusRoot, dir)
  const run = spawnSync(process.execPath, [runner, '--lane', 'unit', selector], { encoding: 'utf8', env: { ...env, RADIUS_TEST_RESULTS_FILE: results } })
  assert.equal(run.status, 1, run.stdout + run.stderr)
  const byName = Object.fromEntries(JSON.parse(readFileSync(results, 'utf8')).files.map(file => [path.basename(file.file), file]))
  assert.deepEqual([byName['passes.test.mjs'].pass, byName['passes.test.mjs'].fail], [2, 0])
  assert.deepEqual([byName['fails.test.mjs'].pass, byName['fails.test.mjs'].failures], [1, ['broken thing']])
  assert.deepEqual([byName['idle.test.mjs'].pass, byName['idle.test.mjs'].skip], [0, 1])
  assert.match(run.stdout, /FAILED radius\/test\/tmp-run-tests-[^/]+\/fails\.test\.mjs\n {2}- broken thing/)
  assert.match(run.stdout, /1 file ran no test/)

  // Outside CI an idle file is reported; in CI it fails the run even when nothing else does.
  const idleOnly = `${selector}/idle.test.mjs`
  const { CI: _ci, ...local } = env
  assert.equal(spawnSync(process.execPath, [runner, '--lane', 'unit', idleOnly], { encoding: 'utf8', env: local }).status, 0)
  const inCi = spawnSync(process.execPath, [runner, '--lane', 'unit', idleOnly], { encoding: 'utf8', env: { ...env, CI: 'true' } })
  assert.equal(inCi.status, 1, inCi.stdout)
  assert.match(inCi.stdout, /1 file ran no test: failing, because CI would report them as covered/)
})
