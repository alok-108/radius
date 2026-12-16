import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { buildInventory, loadContext } from '../../scripts/lib/test-inventory.mjs'

const NODE_TEST = "import test from 'node:test'\ntest('works', () => {})\n"
const VITEST_TEST = "import { it } from 'vitest'\nit('works', () => {})\n"
const WORKFLOW = 'env:\n  RADIUS_TEST_SCOPE: portable\nrun: node scripts/run-test-suites.mjs\nrun: vitest --config test/ui/vitest.config.mjs\n'

// A small repository shaped like Radius: one suite, one Vitest config, one
// macOS-only file, and the inventory that describes them.
function repository(t, { files = {}, inventory = {}, workflow = WORKFLOW } = {}) {
  const repoRoot = mkdtempSync(join(tmpdir(), 'test-inventory-'))
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }))
  const all = {
    'radius/package.json': JSON.stringify({ scripts: { 'test:unit': 'node --test test/unit/*.test.mjs' } }),
    'radius/scripts/run-test-suites.mjs': "export const SUITES = [\n  'unit',\n]\n",
    'radius/test/macos-only.json': JSON.stringify({ files: ['test/unit/mac.test.mjs'], e2e: [] }),
    'radius/test/ui/vitest.config.mjs': "export default { test: { include: ['radius/test/ui/button.test.tsx'] } }\n",
    'radius/test/unit/a.test.mjs': NODE_TEST,
    'radius/test/unit/mac.test.mjs': NODE_TEST,
    'radius/test/ui/button.test.tsx': VITEST_TEST,
    '.github/workflows/ci.yml': workflow,
    ...files,
  }
  all['radius/test/inventory.json'] = JSON.stringify({
    lanes: {
      linux: { kind: 'suites', scope: 'portable', workflow: '.github/workflows/ci.yml', mirrors: ['RADIUS_TEST_SCOPE: portable', 'run: node scripts/run-test-suites.mjs'] },
      vitest: { kind: 'vitest', config: 'test/ui/vitest.config.mjs', workflow: '.github/workflows/ci.yml', mirrors: ['vitest --config test/ui/vitest.config.mjs'] },
      macos: { kind: 'suites', scope: 'macos', manual: 'no macOS job yet' },
    },
    uncollected: [],
    sourceText: { files: [] },
    ...inventory,
  })
  for (const [path, content] of Object.entries(all)) {
    mkdirSync(dirname(join(repoRoot, path)), { recursive: true })
    writeFileSync(join(repoRoot, path), content)
  }
  const radiusRoot = join(repoRoot, 'radius')
  // The temporary repository is not a git checkout, so name its test files.
  const testFiles = Object.keys(all).filter(path => /^radius\/.*\.test\.[cm]?[jt]sx?$/.test(path)).map(path => path.slice('radius/'.length)).sort()
  return buildInventory(loadContext(radiusRoot), { files: testFiles })
}

const messages = result => result.problems.map(problem => `${problem.kind}: ${problem.message}`)

test('a collected repository passes, and a manual lane counts as collected but not as CI', (t) => {
  const result = repository(t)
  assert.deepEqual(messages(result), [])
  const byFile = Object.fromEntries(result.rows.map(row => [row.file, row]))
  assert.deepEqual(byFile['test/unit/a.test.mjs'].lanes, ['linux'])
  assert.equal(byFile['test/unit/mac.test.mjs'].inCi, false)
  assert.deepEqual(byFile['test/ui/button.test.tsx'].lanes, ['vitest'])
})

test('a test file no lane collects fails, until a suite picks it up', (t) => {
  const orphan = repository(t, { files: { 'radius/test/other/lost.test.mjs': NODE_TEST } })
  assert.deepEqual(messages(orphan), ['uncollected: test/other/lost.test.mjs is collected by no lane, so nothing runs it'])

  const baselined = repository(t, {
    files: { 'radius/test/other/lost.test.mjs': NODE_TEST },
    inventory: { uncollected: [{ reason: 'predates the check', files: ['test/other/lost.test.mjs'] }] },
  })
  assert.deepEqual(messages(baselined), [])
})

test('baselines only shrink: an entry for a file that is collected, fixed or gone fails', (t) => {
  const result = repository(t, {
    inventory: {
      uncollected: [{ reason: 'old', files: ['test/unit/a.test.mjs', 'test/unit/deleted.test.mjs'] }],
      sourceText: { files: ['test/unit/a.test.mjs'] },
    },
  })
  assert.deepEqual(messages(result).sort(), [
    'stale: test/unit/a.test.mjs is collected by lane "linux" now; remove it from the uncollected baseline',
    'stale: test/unit/a.test.mjs no longer asserts on source text (or is gone); remove it from the sourceText baseline',
    'stale: test/unit/deleted.test.mjs is in the uncollected baseline but no longer exists; remove the entry',
  ])
})

test('a file must sit in the lane of the runner it imports', (t) => {
  const result = repository(t, { files: { 'radius/test/unit/widget.test.mjs': VITEST_TEST } })
  assert.deepEqual(messages(result), ['framework: test/unit/widget.test.mjs imports vitest but lane "linux" runs it with node --test'])
})

test('a lane whose workflow step is gone fails, so a dropped CI job cannot go unnoticed', (t) => {
  const result = repository(t, { workflow: 'run: vitest --config test/ui/vitest.config.mjs\n' })
  assert.deepEqual(messages(result), [
    'lane: .github/workflows/ci.yml no longer contains `RADIUS_TEST_SCOPE: portable`, so lane "linux" does not run in CI',
    'lane: .github/workflows/ci.yml no longer contains `run: node scripts/run-test-suites.mjs`, so lane "linux" does not run in CI',
  ])
})

test('a new test that asserts on product source text fails; importing the code does not', (t) => {
  const grep = "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { readFileSync } from 'node:fs'\nconst source = readFileSync('src/main/index.ts', 'utf8')\ntest('wired', () => assert.match(source, /registerTabs\\(/))\n"
  const behavior = "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { readFileSync } from 'node:fs'\nimport { parse } from '../../src/main/lib/parse.ts'\ntest('parses', () => assert.match(parse(readFileSync('test/fixtures/in.txt', 'utf8')), /ok/))\n"
  const result = repository(t, { files: { 'radius/test/unit/grep.test.mjs': grep, 'radius/test/unit/behavior.test.mjs': behavior } })
  assert.deepEqual(messages(result), ['source-text: test/unit/grep.test.mjs asserts on product source text; test the behavior instead (TESTING.md, "Never assert on source text")'])
})
