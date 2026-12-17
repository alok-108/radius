import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { createGraph, selectTests } from '../../scripts/lib/test-graph.mjs'

// A small repository: three tests whose inputs are an import chain, a
// workspace package, a file read by path, and a process.
function repository(t) {
  const repoRoot = mkdtempSync(join(tmpdir(), 'test-graph-'))
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }))
  const files = {
    'packages/kit/package.json': JSON.stringify({ name: '@acme/kit', exports: { '.': './src/index.ts', './extra': './src/extra.ts' } }),
    'packages/kit/src/index.ts': 'export const kit = 1\n',
    'packages/kit/src/extra.ts': 'export const extra = 1\n',
    'radius/src/main/a.ts': "import { b } from './b.ts'\nexport const a = b\n",
    'radius/src/main/b.ts': 'export const b = 1\n',
    'radius/src/main/untested.ts': 'export const lonely = 1\n',
    'radius/src/shared/data.json': '{}\n',
    'radius/native/macos-shell/shell.mm': '// native\n',
    'radius/test/unit/imports.test.ts': "import { a } from '@main/a.ts'\nimport { extra } from '@acme/kit/extra'\nimport lodash from 'lodash'\n",
    'radius/test/unit/reads.test.ts': "import { readFileSync } from 'node:fs'\nreadFileSync('src/shared/data.json', 'utf8')\n",
    'radius/test/unit/spawns.test.ts': "import { spawnSync } from 'node:child_process'\nspawnSync('git', ['status'])\n",
  }
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repoRoot, path)), { recursive: true })
    writeFileSync(join(repoRoot, path), content)
  }
  const graph = createGraph({ radiusRoot: join(repoRoot, 'radius'), paths: { '@main/*': ['src/main/*'] } })
  const names = ['radius/test/unit/imports.test.ts', 'radius/test/unit/reads.test.ts', 'radius/test/unit/spawns.test.ts']
  return Object.fromEntries(names.map(name => [name, graph.inputsOf(name)]))
}

const select = (tests, ...changed) => {
  const plan = selectTests(changed, tests)
  return plan.mode === 'full' ? 'full' : plan.selected.sort()
}
const ALWAYS = 'radius/test/unit/spawns.test.ts'

test('a test owns its import closure, through path aliases and workspace packages', (t) => {
  const tests = repository(t)
  assert.deepEqual(tests['radius/test/unit/imports.test.ts'].inputs.sort(), [
    'packages/kit/src/extra.ts', 'radius/src/main/a.ts', 'radius/src/main/b.ts', 'radius/test/unit/imports.test.ts',
  ])
  assert.deepEqual(tests['radius/test/unit/imports.test.ts'].opaque, [])
  // A change two imports away, and one in a workspace package, both select it.
  assert.deepEqual(select(tests, 'radius/src/main/b.ts'), ['radius/test/unit/imports.test.ts', ALWAYS])
  assert.deepEqual(select(tests, 'packages/kit/src/extra.ts'), ['radius/test/unit/imports.test.ts', ALWAYS])
  // The package's other entry point is not an input.
  assert.deepEqual(select(tests, 'packages/kit/src/index.ts'), [ALWAYS])
})

test('a file a test reads by a literal path is its input', (t) => {
  const tests = repository(t)
  assert.deepEqual(select(tests, 'radius/src/shared/data.json'), ['radius/test/unit/reads.test.ts', ALWAYS])
})

test('a test whose inputs cannot be read statically always runs', (t) => {
  const tests = repository(t)
  assert.deepEqual(tests[ALWAYS].opaque, ['starts a process'])
  assert.deepEqual(select(tests, 'radius/src/main/untested.ts'), [ALWAYS])
  assert.deepEqual(selectTests(['radius/src/main/untested.ts'], tests).unowned, ['radius/src/main/untested.ts'])
})

test('changes the graph cannot reason about run everything; documentation runs nothing', (t) => {
  const tests = repository(t)
  assert.equal(select(tests, 'pnpm-lock.yaml'), 'full')
  assert.equal(select(tests, 'radius/package.json'), 'full')
  assert.equal(select(tests, 'radius/test/helpers/fake.ts'), 'full')
  assert.equal(select(tests, '.github/workflows/ci.yml'), 'full')
  // Not source, not a test, not documentation: unknown, so everything.
  assert.equal(select(tests, 'radius/resources/icon.png'), 'full')
  assert.deepEqual(select(tests, 'README.md', 'docs/quickstart.mdx', '.github/quality-authors.json'), [ALWAYS])
})
