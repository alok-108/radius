#!/usr/bin/env node
// Advisory: which Linux-lane tests a change selects, from the import graph in
// scripts/lib/test-graph.mjs. Nothing skips tests on this plan yet; CI runs
// every suite. It exists so selection can be compared with full results
// before it is trusted. See TESTING.md, "Which tests a change runs".
//
//   node scripts/plan-tests.mjs                  changes since origin/main
//   node scripts/plan-tests.mjs --base <ref>     changes since <ref>
//   node scripts/plan-tests.mjs --json           the plan as JSON
//   node scripts/plan-tests.mjs --opaque         the always-run tests and why

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { createGraph, selectTests } from './lib/test-graph.mjs'
import { buildInventory, loadContext } from './lib/test-inventory.mjs'

const radiusRoot = fileURLToPath(new URL('..', import.meta.url))
const args = process.argv.slice(2)
const flag = name => args.includes(name)
const base = args.includes('--base') ? args[args.indexOf('--base') + 1] : 'origin/main'

const lane = buildInventory(loadContext(radiusRoot)).rows.filter(row => row.lanes.includes('linux')).map(row => row.file)
const { paths } = JSON.parse(readFileSync(new URL('../tsconfig.test.json', import.meta.url), 'utf8')).compilerOptions
const graph = createGraph({ radiusRoot, paths })
const tests = Object.fromEntries(lane.map(file => [file, graph.inputsOf(file)]))

if (flag('--opaque')) {
  for (const [file, { opaque }] of Object.entries(tests)) if (opaque.length) console.log(`${file}\t${opaque.join(', ')}`)
  process.exit(0)
}

const git = (...gitArgs) => execFileSync('git', gitArgs, { cwd: graph.repoRoot, encoding: 'utf8' }).split('\n').filter(Boolean)
const changed = [...new Set([
  ...git('diff', '--name-only', `${base}...HEAD`),
  ...git('diff', '--name-only', 'HEAD'),
  ...git('ls-files', '--others', '--exclude-standard'),
])]
const plan = selectTests(changed, tests)

if (flag('--json')) {
  console.log(JSON.stringify({ base, changed, ...plan }, null, 2))
} else {
  const opaque = Object.values(tests).filter(test => test.opaque.length).length
  console.log(`${changed.length} changed file${changed.length === 1 ? '' : 's'} since ${base}`)
  console.log(plan.mode === 'full'
    ? `full suite: ${plan.reason}`
    : `${plan.selected.length} of ${lane.length} Linux-lane test files selected (${opaque} always run: their inputs cannot be read statically)`)
  if (plan.unowned?.length) console.log(`${plan.unowned.length} changed source file${plan.unowned.length === 1 ? '' : 's'} no test imports or reads:\n${plan.unowned.map(file => `  ${file}`).join('\n')}`)
}
