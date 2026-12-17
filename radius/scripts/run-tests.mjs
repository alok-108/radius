#!/usr/bin/env node
// Runs the repository's tests. Files are discovered, never listed: every
// test file belongs to exactly one lane (scripts/lib/test-inventory.mjs), and
// this runner runs the lanes it is asked for. See TESTING.md.
//
//   node scripts/run-tests.mjs                     the default lanes (unit; on macOS also macos)
//   node scripts/run-tests.mjs settings            the files under radius/test/settings
//   node scripts/run-tests.mjs test/tabs/a.test.ts one file (paths may be relative to radius/ or the repository)
//   node scripts/run-tests.mjs --lane unit         one lane: unit, macos or vitest (repeatable)
//   node scripts/run-tests.mjs --changed           only the tests the import graph selects for the changes since origin/main
//   node scripts/run-tests.mjs --list              print the files instead of running them
//
// CI: RADIUS_TEST_SHARD=2/4 runs shard 2 of 4, balanced by test/ci-timings.json.
// RADIUS_TEST_RESULTS_FILE=<path> writes per-file results as JSON, and
// RADIUS_TEST_TIMINGS_FILE=<path> the seconds each group took.
// --shadow-base <ref> compares the run with what the import graph would have
// selected for the changes since <ref>, without changing what runs.

import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { balancedShard, stageTimings } from './lib/ci-timings.mjs'
import { createGraph, selectTests } from './lib/test-graph.mjs'
import { buildInventory, packageRootOf } from './lib/test-inventory.mjs'

const radiusRoot = fileURLToPath(new URL('..', import.meta.url))
const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const reporter = fileURLToPath(new URL('./lib/test-file-reporter.mjs', import.meta.url))
const tsx = join(radiusRoot, 'node_modules', '.bin', process.platform === 'win32' ? 'tsx.cmd' : 'tsx')
const VITEST_CONFIG = 'test/chat-surface/vitest.config.mjs'
// Lanes this runner starts. The others have their own commands (see
// radius/test/inventory.json).
const RUNNABLE = ['unit', 'macos', 'vitest']

export function parseArgs(argv) {
  const options = { lanes: [], selectors: [], list: false, changed: false, base: 'origin/main', shadowBase: null }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--lane') options.lanes.push(...argv[++index].split(','))
    else if (arg === '--list') options.list = true
    else if (arg === '--changed') options.changed = true
    else if (arg === '--base') options.base = argv[++index]
    else if (arg === '--shadow-base') options.shadowBase = argv[++index]
    else if (arg.startsWith('--')) throw new Error(`Unknown option ${arg}`)
    else options.selectors.push(arg)
  }
  return options
}

/** True when a selector names this file: a path prefix from radius/ or the repository, or a test directory's name. */
export function matches(selector, row) {
  const wanted = selector.replace(/\/+$/, '')
  const under = path => path === wanted || path.startsWith(`${wanted}/`)
  return under(row.file) || (row.file.startsWith('radius/') && under(row.file.slice('radius/'.length))) || row.group === `radius/test/${wanted}`
}

/**
 * The files a run covers, or an error naming what the arguments got wrong.
 * A selector that matches nothing is an error: a typo must not pass.
 */
export function plan(rows, { lanes, selectors }, platform = process.platform) {
  const unknownLanes = lanes.filter(lane => !RUNNABLE.includes(lane))
  if (unknownLanes.length) return { error: `Unknown lanes: ${unknownLanes.join(', ')} (this runner starts ${RUNNABLE.join(', ')})` }
  // With selectors and no lane, every runnable lane: naming a file is asking for it.
  const wanted = lanes.length ? lanes : selectors.length ? RUNNABLE : platform === 'darwin' ? ['unit', 'macos'] : ['unit']
  const inLanes = rows.filter(row => wanted.includes(row.lane))
  if (!selectors.length) return { files: inLanes }
  const unmatched = selectors.filter(selector => !inLanes.some(row => matches(selector, row)))
  if (unmatched.length) {
    const elsewhere = unmatched.filter(selector => rows.some(row => matches(selector, row)))
    const hint = elsewhere.length ? ` (${elsewhere.join(', ')}: only in lanes this runner does not start; see radius/test/inventory.json)` : ''
    return { error: `No test files match: ${unmatched.join(', ')}${hint}` }
  }
  return { files: inLanes.filter(row => selectors.some(selector => matches(selector, row))) }
}

function changedSince(base) {
  const git = (...args) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).split('\n').filter(Boolean)
  return [...new Set([...git('diff', '--name-only', `${base}...HEAD`), ...git('diff', '--name-only', 'HEAD'), ...git('ls-files', '--others', '--exclude-standard')])]
}

/** What the import graph selects among `rows` for the changes since `base`. */
function selection(rows, base) {
  const { paths } = JSON.parse(readFileSync(join(radiusRoot, 'tsconfig.test.json'), 'utf8')).compilerOptions
  const graph = createGraph({ repoRoot, radiusRoot, paths })
  const tests = Object.fromEntries(rows.map(row => [row.file, graph.inputsOf(row.file)]))
  const changed = changedSince(base)
  return { changed, ...selectTests(changed, tests) }
}

function command(runner, cwd, files, resultsFile) {
  const report = ['--test-reporter=spec', '--test-reporter-destination=stdout', `--test-reporter=${pathToFileURL(reporter).href}`, `--test-reporter-destination=${resultsFile}`]
  const relativeFiles = files.map(file => relative(join(repoRoot, cwd), join(repoRoot, file)))
  if (runner === 'node') return [process.execPath, ['--test', ...report, ...relativeFiles]]
  const tsconfig = existsSync(join(repoRoot, cwd, 'tsconfig.test.json')) ? ['--tsconfig', 'tsconfig.test.json'] : []
  return [tsx, [...tsconfig, '--test', ...report, ...relativeFiles]]
}

// The path a reporter gives may sit behind a symlink; a file deleted during the run keeps the path it had.
function real(path) {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

// Product code keeps user state under the home directory (~/.radius holds the
// chat database). A test that forgets to point it elsewhere must land in a
// directory that is thrown away, never in the real one of whoever runs it.
function isolatedEnv(scratch) {
  const home = join(scratch, 'home')
  mkdirSync(join(home, '.radius'), { recursive: true })
  return { ...process.env, HOME: home, USERPROFILE: home, RADIUS_HOME: join(home, '.radius') }
}

function runGroup(group, rows, scratch) {
  const started = Date.now()
  const results = []
  let ok = true
  // One process tree per runner and working directory: a file runs in its own package.
  const buckets = new Map()
  for (const row of rows) {
    const key = `${row.runner}\0${packageRootOf(row.file, repoRoot)}`
    buckets.set(key, [...(buckets.get(key) ?? []), row.file])
  }
  for (const [key, files] of buckets) {
    const [runner, cwd] = key.split('\0')
    const resultsFile = join(scratch, `${results.length}-${Math.random().toString(36).slice(2)}.ndjson`)
    const [bin, args] = command(runner, cwd, files, resultsFile)
    const run = spawnSync(bin, args, { cwd: join(repoRoot, cwd), stdio: 'inherit', shell: process.platform === 'win32', env: isolatedEnv(scratch) })
    if (run.status !== 0) ok = false
    const reported = existsSync(resultsFile) ? readFileSync(resultsFile, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
    const byFile = new Map(reported.map(result => [relative(repoRoot, real(result.file)).split('\\').join('/'), result]))
    for (const file of files) {
      const result = byFile.get(file)
      // No report for a file means it never loaded a test: count it as failed only if the run failed.
      results.push(result ? { ...result, file } : { file, pass: 0, fail: run.status === 0 ? 0 : 1, skip: 0, ms: 0, failures: run.status === 0 ? [] : ['did not report (crashed or failed to load)'] })
    }
  }
  return { group, ok, seconds: Math.round((Date.now() - started) / 1000), results }
}

function runVitest(rows, scratch) {
  const started = Date.now()
  const files = rows.map(row => row.file)
  const run = spawnSync('pnpm', ['exec', 'vitest', 'run', '--config', VITEST_CONFIG, ...files], { cwd: radiusRoot, stdio: 'inherit', shell: process.platform === 'win32', env: { ...process.env, RADIUS_HOME: isolatedEnv(scratch).RADIUS_HOME } })
  return { group: 'vitest', ok: run.status === 0, seconds: Math.round((Date.now() - started) / 1000), results: [] }
}

function report(groups, shadow) {
  const results = groups.flatMap(group => group.results)
  const failedFiles = results.filter(result => result.fail)
  const idle = results.filter(result => !result.fail && !result.pass)
  const lines = ['', '=== Test results']
  for (const { group, ok, seconds, results: files } of groups) {
    const tests = files.reduce((sum, file) => sum + file.pass + file.fail, 0)
    lines.push(`${ok ? 'pass' : 'FAIL'}  ${group.padEnd(40)} ${String(files.length).padStart(4)} files ${String(tests).padStart(6)} tests ${String(seconds).padStart(5)}s`)
  }
  for (const file of failedFiles) lines.push(`\nFAILED ${file.file}`, ...file.failures.map(name => `  - ${name}`))
  if (idle.length) {
    lines.push(`\n${idle.length} file${idle.length === 1 ? '' : 's'} ran no test (every test skipped, or none defined):`, ...idle.slice(0, 40).map(file => `  - ${file.file}`))
    if (idle.length > 40) lines.push(`  ... and ${idle.length - 40} more`)
  }
  if (shadow) {
    const selected = new Set(shadow.selected)
    const misses = failedFiles.filter(file => !selected.has(file.file))
    lines.push('', shadow.mode === 'full'
      ? `Import-graph selection (advisory): would run every file (${shadow.reason})`
      : `Import-graph selection (advisory): would run ${results.filter(result => selected.has(result.file)).length} of ${results.length} files for ${shadow.changed.length} changed files`)
    for (const file of misses) lines.push(`  SELECTION MISS: ${file.file} failed but would not have been selected`)
  }
  const failedGroups = groups.filter(group => !group.ok)
  lines.push('', failedGroups.length ? `${failedGroups.length} of ${groups.length} groups failed` : `All ${groups.length} groups passed`)
  // In CI a file that ran nothing is a file CI does not cover while looking
  // green. It must run, or move to a lane that says why it cannot (TESTING.md).
  const idleFails = idle.length > 0 && Boolean(process.env.CI)
  if (idleFails) lines.push(`${idle.length} file${idle.length === 1 ? '' : 's'} ran no test: failing, because CI would report them as covered. Make them run here, or move them to the lane that can run them.`)
  console.log(lines.join('\n'))

  if (process.env.GITHUB_STEP_SUMMARY) {
    const summary = [
      `### Tests: ${failedGroups.length ? `${failedFiles.length} failing files` : 'all passed'}`,
      '', `${results.length} files, ${results.reduce((sum, file) => sum + file.pass, 0)} tests passed, ${results.reduce((sum, file) => sum + file.fail, 0)} failed, ${results.reduce((sum, file) => sum + file.skip, 0)} skipped.`,
      ...(failedFiles.length ? ['', '| Failing file | Failing tests |', '| --- | --- |', ...failedFiles.map(file => `| \`${file.file}\` | ${file.failures.map(name => name.replaceAll('|', '\\|')).join('<br>')} |`)] : []),
      ...(idle.length ? ['', `<details><summary>${idle.length} files ran no test</summary>`, '', ...idle.map(file => `- \`${file.file}\``), '', '</details>'] : []),
      '', '<details><summary>Slowest files</summary>', '', '| File | Seconds |', '| --- | --- |',
      ...[...results].sort((a, b) => b.ms - a.ms).slice(0, 15).map(file => `| \`${file.file}\` | ${(file.ms / 1000).toFixed(1)} |`), '', '</details>', '',
    ]
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary.join('\n')}\n`)
  }
  if (process.env.RADIUS_TEST_RESULTS_FILE) writeFileSync(process.env.RADIUS_TEST_RESULTS_FILE, `${JSON.stringify({ groups: groups.map(({ group, ok, seconds }) => ({ group, ok, seconds })), files: results }, null, 2)}\n`)
  if (process.env.RADIUS_TEST_TIMINGS_FILE) writeFileSync(process.env.RADIUS_TEST_TIMINGS_FILE, `${JSON.stringify(Object.fromEntries(groups.map(({ group, seconds }) => [group, seconds])), null, 2)}\n`)
  return failedGroups.length || idleFails ? 1 : 0
}

function main(argv) {
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    console.error(error.message)
    return 2
  }
  const inventory = buildInventory(repoRoot)
  const planned = plan(inventory.rows, options)
  if (planned.error) {
    console.error(planned.error)
    return 2
  }
  let files = planned.files
  if (options.changed) {
    const selected = selection(files.filter(row => row.lane !== 'vitest'), options.base)
    console.log(selected.mode === 'full' ? `Running every file: ${selected.reason}` : `${selected.selected.length} of ${files.length} files selected for ${selected.changed.length} changed files since ${options.base}`)
    const keep = new Set(selected.selected)
    files = files.filter(row => keep.has(row.file))
  }

  const nodeFiles = files.filter(row => row.lane !== 'vitest')
  const lane = options.lanes.length === 1 ? options.lanes[0] : 'unit'
  const timings = stageTimings(lane)
  const groups = balancedShard([...new Set(nodeFiles.map(row => row.group))].sort(), process.env.RADIUS_TEST_SHARD, group => timings[group])
  const inShard = nodeFiles.filter(row => groups.includes(row.group))
  // Vitest runs once, in the first shard.
  const vitestFiles = !process.env.RADIUS_TEST_SHARD || process.env.RADIUS_TEST_SHARD.startsWith('1/') ? files.filter(row => row.lane === 'vitest') : []

  if (options.list) {
    for (const row of [...inShard, ...vitestFiles]) console.log(`${row.lane}\t${row.runner}\t${row.file}`)
    return 0
  }
  // An empty file list would make `node --test` discover files on its own.
  if (!inShard.length && !vitestFiles.length) {
    console.log(options.changed ? 'No test is selected for these changes.' : 'No test files in this shard.')
    return 0
  }

  const shadow = options.shadowBase ? selection(nodeFiles, options.shadowBase) : null
  const scratch = mkdtempSync(join(tmpdir(), 'radius-tests-'))
  const done = []
  try {
    for (const group of groups) {
      console.log(`\n=== ${group}`)
      done.push(runGroup(group, inShard.filter(row => row.group === group), scratch))
    }
    if (vitestFiles.length) {
      console.log('\n=== vitest')
      done.push(runVitest(vitestFiles, scratch))
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
  return report(done, shadow)
}

// pathToFileURL escapes the path the way import.meta.url does, and
// realpathSync follows symlinks the way Node does when it loads the entry
// file. Without either the two never match for such paths, and a runner that
// skips main() exits 0 without running anything.
const invokedPath = process.argv[1] && realpathSync(process.argv[1])
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) process.exitCode = main(process.argv.slice(2))
