// The Radius test inventory: every test file, the runner it is written for,
// and the CI lane that collects it. scripts/check-test-inventory.mjs fails
// when a test file is collected by no lane, because such a file passes
// vacuously: nothing runs it, so nothing can fail. See TESTING.md.
//
// Lanes and the two shrink-only baselines live in test/inventory.json.

import { execFileSync } from 'node:child_process'
import { globSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

export const TEST_FILE = /\.test\.[cm]?[jt]sx?$/

/** Every test file under radius/, tracked or new, relative to radius/. */
export function listTestFiles(radiusRoot) {
  const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'test', 'src', 'scripts'], {
    cwd: radiusRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  })
  return out.split('\0').filter(file => TEST_FILE.test(file)).sort()
}

/**
 * The runner a test file is written for, read from what it imports. Only an
 * import statement counts, not the word inside a fixture string.
 */
export function frameworkOf(source) {
  return /^\s*import\s[^'"\n]*?\bfrom\s+['"]vitest['"]|^\s*(?:const|let|var)\s[^\n]*=\s*require\(\s*['"]vitest['"]\s*\)/m.test(source) ? 'vitest' : 'node'
}

const withoutImports = source => source.replace(/^.*\b(?:from\s+['"][^'"\n]+['"]|import\(\s*['"][^'"\n]+['"]\s*\)|require\(\s*['"][^'"\n]+['"]\s*\)).*$/gm, '')
const SOURCE_HELPER = /helpers\/(?:source-contract|source-declarations|electron-source|chat-page-source)\b/
const READS_FILE = /\breadFileSync\(|\breadFile\(/
const PRODUCT_PATH = /['"`][^'"`\n]*(?:\bsrc\/(?:main|preload|renderer|shared)\b|\bnative\/macos-|\bpackages\/[\w-]+\/src\b|\belectron\/shell\/)[^'"`\n]*['"`]/
const TEXT_ASSERTION = /\bassert\.(?:match|doesNotMatch)\(|\.includes\(|\.toMatch\(|\.toContain\(/

/**
 * True when a test asserts on product source text (reads a file under src/,
 * native/ or a package's src/ and matches it) instead of running the code.
 * A heuristic: it decides only whether a file belongs in the shrink-only
 * `sourceText` baseline.
 */
export function assertsOnSourceText(source) {
  if (SOURCE_HELPER.test(source)) return true
  const body = withoutImports(source)
  return READS_FILE.test(body) && PRODUCT_PATH.test(body) && TEXT_ASSERTION.test(body)
}

const SCRIPT_PATH = /(?:^|[\s"'=])((?:test|src|scripts)\/[^\s&|;"']+)/g
const SCRIPT_CALL = /\bpnpm\s+(?:run\s+)?((?:test|check)[\w:-]*)/g

/** The test files a package.json script runs, following the scripts it calls. */
export function scriptTestFiles(name, scripts, radiusRoot, seen = new Set()) {
  const files = new Set()
  if (seen.has(name) || typeof scripts[name] !== 'string') return files
  seen.add(name)
  const command = scripts[name]
  for (const [, called] of command.matchAll(SCRIPT_CALL)) {
    for (const file of scriptTestFiles(called, scripts, radiusRoot, seen)) files.add(file)
  }
  for (const [, pattern] of command.matchAll(SCRIPT_PATH)) {
    for (const file of expand([pattern], radiusRoot)) files.add(file)
  }
  return files
}

function expand(patterns, cwd) {
  return patterns.flatMap(pattern => globSync(pattern, { cwd })).map(file => file.split('\\').join('/')).filter(file => TEST_FILE.test(file))
}

/** The suite names scripts/run-test-suites.mjs runs by default. */
export function defaultSuites(radiusRoot) {
  const source = readFileSync(join(radiusRoot, 'scripts/run-test-suites.mjs'), 'utf8')
  const list = /export const SUITES = \[([\s\S]*?)\]/.exec(source)
  if (!list) throw new Error('scripts/run-test-suites.mjs no longer declares `export const SUITES = [...]`')
  return [...list[1].matchAll(/'([^']+)'/g)].map(match => match[1])
}

/** The radius/ test files a Vitest config includes (its paths are relative to the repository root). */
export function vitestConfigFiles(configPath, radiusRoot) {
  const source = readFileSync(join(radiusRoot, configPath), 'utf8')
  const repoRoot = resolve(radiusRoot, '..')
  const patterns = [...source.matchAll(/['"]([^'"\n]+\.test\.[cm]?[jt]sx?)['"]/g)].map(match => match[1])
  return expand(patterns, repoRoot)
    .map(file => relative(radiusRoot, join(repoRoot, file)).split('\\').join('/'))
    .filter(file => !file.startsWith('..'))
}

/**
 * The files each lane collects. Lane kinds:
 * - suites: the default suites, split by scope (portable skips the
 *   macOS-only files, macos runs only them), minus `excludeSuites`.
 * - vitest: the files a Vitest config includes.
 * - files: explicit globs and package.json scripts a workflow step names.
 * - manifest: a list in test/macos-only.json.
 */
export function laneFiles(lane, context) {
  const { radiusRoot, scripts, suites, macosOnly } = context
  if (lane.kind === 'suites') {
    const excluded = new Set(lane.excludeSuites ?? [])
    const files = new Set()
    for (const suite of suites) {
      if (excluded.has(suite)) continue
      for (const file of scriptTestFiles(`test:${suite}`, scripts, radiusRoot)) files.add(file)
    }
    const needsMacos = new Set(macosOnly.files)
    return [...files].filter(file => (lane.scope === 'macos' ? needsMacos.has(file) : !needsMacos.has(file)))
  }
  if (lane.kind === 'vitest') return vitestConfigFiles(lane.config, radiusRoot)
  if (lane.kind === 'files') {
    const files = new Set(expand(lane.include ?? [], radiusRoot))
    for (const script of lane.scripts ?? []) {
      for (const file of scriptTestFiles(script, scripts, radiusRoot)) files.add(file)
    }
    return [...files]
  }
  if (lane.kind === 'manifest') return [...(macosOnly[lane.key] ?? [])]
  throw new Error(`unknown lane kind: ${lane.kind}`)
}

export function loadContext(radiusRoot) {
  const read = path => JSON.parse(readFileSync(join(radiusRoot, path), 'utf8'))
  return {
    radiusRoot,
    scripts: read('package.json').scripts,
    suites: defaultSuites(radiusRoot),
    macosOnly: read('test/macos-only.json'),
    inventory: read('test/inventory.json'),
  }
}

const baselineFiles = groups => new Map((groups ?? []).flatMap(group => group.files.map(file => [file, group.reason])))

/**
 * Builds the inventory and the problems that fail the check.
 * `readSource(file)` and `readWorkflow(path)` are injectable for tests.
 */
export function buildInventory(context, {
  files = listTestFiles(context.radiusRoot),
  readSource = file => readFileSync(join(context.radiusRoot, file), 'utf8'),
  readWorkflow = path => readFileSync(resolve(context.radiusRoot, '..', path), 'utf8'),
} = {}) {
  const { inventory } = context
  const problems = []
  const lanes = Object.entries(inventory.lanes).map(([name, lane]) => ({ name, ...lane, files: laneFiles(lane, context).sort() }))
  const known = new Set(files)

  // A lane that claims a CI job must still be wired to it: each mirror is a
  // literal the workflow has to contain. A lane with `manual` runs in no job,
  // and says why.
  for (const lane of lanes) {
    if (lane.manual) continue
    if (!lane.workflow || !lane.mirrors?.length) {
      problems.push({ kind: 'lane', lane: lane.name, message: `lane "${lane.name}" needs a workflow and mirrors, or a "manual" reason` })
      continue
    }
    const workflow = readWorkflow(lane.workflow)
    for (const mirror of lane.mirrors) {
      if (!workflow.includes(mirror)) {
        problems.push({ kind: 'lane', lane: lane.name, message: `${lane.workflow} no longer contains \`${mirror}\`, so lane "${lane.name}" does not run in CI` })
      }
    }
  }

  const collectedBy = new Map()
  for (const lane of lanes) {
    for (const file of lane.files) {
      if (!known.has(file)) continue
      collectedBy.set(file, [...(collectedBy.get(file) ?? []), lane.name])
    }
  }
  const laneByName = new Map(lanes.map(lane => [lane.name, lane]))
  const runsInCi = file => (collectedBy.get(file) ?? []).some(name => !laneByName.get(name).manual)

  const uncollected = baselineFiles(inventory.uncollected)
  const sourceText = new Set(inventory.sourceText?.files ?? [])
  const rows = []
  for (const file of files) {
    const source = readSource(file)
    const framework = frameworkOf(source)
    const laneNames = collectedBy.get(file) ?? []
    rows.push({ file, framework, lanes: laneNames, inCi: runsInCi(file), sourceText: assertsOnSourceText(source) })

    if (!laneNames.length && !uncollected.has(file)) {
      problems.push({ kind: 'uncollected', file, message: `${file} is collected by no lane, so nothing runs it` })
    }
    for (const name of laneNames) {
      const expects = laneByName.get(name).kind === 'vitest' ? 'vitest' : 'node'
      if (expects !== framework) {
        problems.push({ kind: 'framework', file, message: `${file} imports ${framework === 'vitest' ? 'vitest' : 'node:test'} but lane "${name}" runs it with ${expects === 'vitest' ? 'Vitest' : 'node --test'}` })
      }
    }
    if (assertsOnSourceText(source) && !sourceText.has(file)) {
      problems.push({ kind: 'source-text', file, message: `${file} asserts on product source text; test the behavior instead (TESTING.md, "Never assert on source text")` })
    }
  }

  // Both baselines only shrink: an entry that no longer applies must go.
  for (const file of uncollected.keys()) {
    if (!known.has(file)) problems.push({ kind: 'stale', file, message: `${file} is in the uncollected baseline but no longer exists; remove the entry` })
    else if (collectedBy.has(file)) problems.push({ kind: 'stale', file, message: `${file} is collected by lane "${collectedBy.get(file)[0]}" now; remove it from the uncollected baseline` })
  }
  const flagged = new Set(rows.filter(row => row.sourceText).map(row => row.file))
  for (const file of sourceText) {
    if (!flagged.has(file)) problems.push({ kind: 'stale', file, message: `${file} no longer asserts on source text (or is gone); remove it from the sourceText baseline` })
  }

  return { rows, lanes, problems, uncollected, sourceText }
}

export function summarize({ rows, lanes, uncollected, sourceText }) {
  const lines = [`Radius test inventory: ${rows.length} test files`]
  const inCi = rows.filter(row => row.inCi).length
  lines.push(`  run in CI            ${String(inCi).padStart(5)}`)
  for (const lane of lanes) {
    const count = rows.filter(row => row.lanes.includes(lane.name)).length
    lines.push(`    ${lane.name.padEnd(18)} ${String(count).padStart(5)}${lane.manual ? `  NOT IN CI: ${lane.manual}` : ''}`)
  }
  lines.push(`  run nowhere          ${String(rows.length - inCi).padStart(5)}  (${uncollected.size} in the uncollected baseline, the rest in lanes with no CI job)`)
  lines.push(`  assert on source text ${String(sourceText.size).padStart(4)}  (baseline; shrink-only)`)
  return lines.join('\n')
}
