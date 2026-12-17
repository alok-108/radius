import assert from 'node:assert/strict'
import test from 'node:test'

import { buildInventory, frameworkOf, groupOf, runnerOf } from '../../scripts/lib/test-inventory.mjs'

// A small repository described in memory: sources by path, the two checked-in
// lists, and the workflow text.
const NODE_TEST = "import test from 'node:test'\ntest('x', () => {})\n"
const WORKFLOW = 'run: node scripts/run-tests.mjs --lane unit\nrun: vitest --config test/chat-surface/vitest.config.mjs\nrun: node scripts/run-tests.mjs --lane macos\n'

function inventory({ sources, macos = [], e2e = [], sourceText = [], workflow = WORKFLOW, lanes } = {}) {
  const manifest = {
    lanes: lanes ?? {
      unit: { workflow: 'ci.yml', mirrors: ['node scripts/run-tests.mjs --lane unit'] },
      vitest: { workflow: 'ci.yml', mirrors: ['vitest --config test/chat-surface/vitest.config.mjs'] },
      macos: { workflow: 'ci.yml', mirrors: ['node scripts/run-tests.mjs --lane macos'] },
      e2e: { manual: 'run by hand' },
      rampart: { include: ['radius/test/rampart/'], manual: 'on demand' },
    },
    sourceText,
    macos: new Set(macos),
    e2e: new Set(e2e),
  }
  return buildInventory('/repo', { files: Object.keys(sources).sort(), manifest, readSource: file => sources[file], readWorkflow: () => workflow })
}
const lanesOf = result => Object.fromEntries(result.rows.map(row => [row.file, row.lane]))
const kinds = result => result.problems.map(problem => problem.kind)

test('a new test file is collected by its lane with nothing to register', () => {
  const result = inventory({
    sources: {
      'radius/test/tabs/a.test.ts': NODE_TEST,
      'radius/src/main/b.test.ts': NODE_TEST,
      'packages/chat-ui/src/__tests__/c.test.tsx': "import { expect, test } from 'vitest'\n",
      '.github/scripts/d.test.mjs': NODE_TEST,
      'radius/test/tabs/e-electron.test.mjs': NODE_TEST,
      'radius/test/tabs/f-radius-e2e.test.mjs': NODE_TEST,
      'radius/test/rampart/g.test.ts': NODE_TEST,
    },
    macos: ['radius/test/tabs/e-electron.test.mjs', 'radius/test/tabs/f-radius-e2e.test.mjs'],
    e2e: ['radius/test/tabs/f-radius-e2e.test.mjs'],
  })
  assert.deepEqual(result.problems, [])
  assert.deepEqual(lanesOf(result), {
    '.github/scripts/d.test.mjs': 'unit',
    'packages/chat-ui/src/__tests__/c.test.tsx': 'vitest',
    'radius/src/main/b.test.ts': 'unit',
    'radius/test/rampart/g.test.ts': 'rampart',
    'radius/test/tabs/a.test.ts': 'unit',
    'radius/test/tabs/e-electron.test.mjs': 'macos',
    'radius/test/tabs/f-radius-e2e.test.mjs': 'e2e',
  })
  // A manual lane is collected but does not count as running in CI.
  assert.deepEqual(result.rows.filter(row => !row.inCi).map(row => row.lane).sort(), ['e2e', 'rampart'])
})

test('the runner follows from the file: vitest by import, tsx for TypeScript, node otherwise', () => {
  assert.equal(runnerOf('a.test.ts', NODE_TEST), 'tsx')
  assert.equal(runnerOf('a.test.mjs', NODE_TEST), 'node')
  assert.equal(runnerOf('a.test.mjs', "import { x } from '../../src/main/x.ts'\n"), 'tsx')
  assert.equal(runnerOf('a.test.mjs', "const { x } = await import('@shared/x')\n"), 'tsx')
  assert.equal(runnerOf('a.test.tsx', "import { test } from 'vitest'\n"), 'vitest')
  // The word inside a fixture string is not an import.
  assert.equal(frameworkOf("const fixture = \"import { test } from 'vitest'\"\n"), 'node')
})

test('files are grouped by test directory, or by package', () => {
  assert.equal(groupOf('radius/test/settings/a.test.ts'), 'radius/test/settings')
  assert.equal(groupOf('radius/test/settings/deep/a.test.ts'), 'radius/test/settings')
  assert.equal(groupOf('radius/src/main/features/x/a.test.ts'), 'radius/src')
  assert.equal(groupOf('packages/chat-ui/src/__tests__/a.test.tsx'), 'packages/chat-ui')
  assert.equal(groupOf('.github/scripts/a.test.mjs'), '.github/scripts')
})

test('a lane whose CI step is gone fails, so a dropped job cannot go unnoticed', () => {
  const result = inventory({ sources: { 'radius/test/tabs/a.test.ts': NODE_TEST }, workflow: WORKFLOW.replace('--lane macos', '--lane mac') })
  assert.deepEqual(kinds(result), ['lane'])
  assert.match(result.problems[0].message, /lane "macos" does not run in CI/)
})

test('a lane with files but no declaration fails', () => {
  const result = inventory({
    sources: { 'radius/test/tabs/a.test.ts': NODE_TEST },
    lanes: { vitest: { manual: 'x' }, macos: { manual: 'x' }, e2e: { manual: 'x' } },
  })
  assert.deepEqual(kinds(result), ['lane'])
  assert.match(result.problems[0].message, /lane "unit" has test files but no entry/)
})

test('a test that skips itself off macOS must be in the macOS lane', () => {
  // Assembled so that this file does not itself look like a test that skips off macOS.
  const source = `import test from 'node:test'\ntest('native', { skip: process.platform ${'!=='} 'darwin' }, () => {})\n`
  const file = 'radius/test/tabs/native.test.ts'
  assert.deepEqual(kinds(inventory({ sources: { [file]: source } })), ['platform'])
  assert.deepEqual(kinds(inventory({ sources: { [file]: source }, macos: [file] })), [])
})

test('the checked-in lists must match the files that exist', () => {
  const result = inventory({
    sources: { 'radius/test/tabs/a.test.ts': NODE_TEST },
    macos: ['radius/test/tabs/gone.test.ts'],
    sourceText: ['radius/test/tabs/a.test.ts'],
  })
  assert.deepEqual(kinds(result).sort(), ['stale', 'stale'])
})

test('a new test that asserts on product source text fails; importing the code does not', () => {
  const grep = "import assert from 'node:assert/strict'\nimport { readFileSync } from 'node:fs'\nconst source = readFileSync('src/main/thing.ts', 'utf8')\nassert.match(source, /registerThing\\(/)\n"
  const behavior = "import assert from 'node:assert/strict'\nimport { readFileSync } from 'node:fs'\nimport { thing } from '../../src/main/thing.ts'\nassert.equal(thing(readFileSync('test/fixtures/in.txt', 'utf8')), 1)\n"
  const result = inventory({ sources: { 'radius/test/tabs/grep.test.ts': grep, 'radius/test/tabs/behavior.test.ts': behavior } })
  assert.deepEqual(result.problems.map(problem => [problem.kind, problem.file]), [['source-text', 'radius/test/tabs/grep.test.ts']])
  // Listed in the shrink-only baseline, the same file is tolerated.
  assert.deepEqual(inventory({ sources: { 'radius/test/tabs/grep.test.ts': grep }, sourceText: ['radius/test/tabs/grep.test.ts'] }).problems, [])
})

test('a file removed between the listing and the read is left out, not a crash', () => {
  const gone = Object.assign(new Error('no such file'), { code: 'ENOENT' })
  const result = buildInventory('/repo', {
    files: ['radius/test/a/kept.test.mjs', 'radius/test/a/removed.test.mjs'],
    manifest: { lanes: { unit: { workflow: 'ci.yml', mirrors: ['node scripts/run-tests.mjs --lane unit'] } }, sourceText: [], macos: new Set(), e2e: new Set() },
    readSource: (file) => { if (file.includes('removed')) throw gone; return NODE_TEST },
    readWorkflow: () => WORKFLOW,
  })
  assert.deepEqual(result.rows.map(row => row.file), ['radius/test/a/kept.test.mjs'])
})
