#!/usr/bin/env node
// Fails when a Radius test file is collected by no CI lane, when a lane is no
// longer wired to its workflow, or when a new test asserts on source text.
// Prints the inventory on every run, so the files that run in no CI job stay
// visible. See TESTING.md and scripts/lib/test-inventory.mjs.
//
//   node scripts/check-test-inventory.mjs           check (CI)
//   node scripts/check-test-inventory.mjs --json    the full inventory as JSON
//   node scripts/check-test-inventory.mjs --files   one line per file: lanes, runner

import { fileURLToPath } from 'node:url'

import { buildInventory, loadContext, summarize } from './lib/test-inventory.mjs'

const radiusRoot = fileURLToPath(new URL('..', import.meta.url))
const result = buildInventory(loadContext(radiusRoot))
const args = new Set(process.argv.slice(2))

if (args.has('--json')) {
  console.log(JSON.stringify({ files: result.rows, problems: result.problems }, null, 2))
} else if (args.has('--files')) {
  for (const row of result.rows) console.log(`${row.inCi ? 'ci   ' : 'no-ci'}\t${row.framework}\t${row.lanes.join(',') || '-'}\t${row.file}`)
} else {
  console.log(summarize(result))
}

if (result.problems.length) {
  const fixes = {
    uncollected: 'Add the file to a suite in package.json that scripts/run-test-suites.mjs runs (or to the Vitest include list if it imports vitest).',
    framework: 'Move the file to the lane that matches the runner it imports.',
    'source-text': 'Import the code and assert on what it does. If a rule about how code is written is really needed, make it a lint rule.',
    stale: 'Delete the entry from test/inventory.json. Baselines only shrink.',
    lane: 'Restore the workflow step, or update the lane in test/inventory.json to match what CI runs.',
  }
  console.error(`\n${result.problems.length} test inventory problem${result.problems.length === 1 ? '' : 's'}:`)
  for (const kind of Object.keys(fixes)) {
    const found = result.problems.filter(problem => problem.kind === kind)
    if (!found.length) continue
    console.error(`\n${fixes[kind]}`)
    for (const problem of found) console.error(`  - ${problem.message}`)
  }
  process.exitCode = 1
}
