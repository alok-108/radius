// The test inventory: every test file in the repository, the runner it is
// written for and the lane that runs it. Nothing lists test files by hand:
// scripts/run-tests.mjs runs what this module discovers, so a new test file
// is collected the moment it exists. See TESTING.md.
//
// The few facts that cannot be read from a file live in two checked-in lists:
// test/macos-only.json (files that need macOS, and end-to-end files) and
// test/inventory.json (which CI step runs each lane).

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const TEST_FILE = /\.test\.[cm]?[jt]sx?$/

/** Every test file in the repository, tracked or new, relative to its root. */
export function listTestFiles(repoRoot) {
  const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  })
  // A file deleted but not yet staged is still in the index.
  return [...new Set(out.split('\0'))].filter(file => TEST_FILE.test(file) && existsSync(join(repoRoot, file))).sort()
}

/**
 * The framework a test file is written for, read from what it imports. Only
 * an import statement counts, not the word inside a fixture string.
 */
export function frameworkOf(source) {
  return /^\s*import\s[^'"\n]*?\bfrom\s+['"]vitest['"]|^\s*(?:const|let|var)\s[^\n]*=\s*require\(\s*['"]vitest['"]\s*\)/m.test(source) ? 'vitest' : 'node'
}

const TYPESCRIPT_IMPORT = /\b(?:from\s+|import\(\s*|require\(\s*)['"](?:[^'"\n]+\.[cm]?tsx?|@(?:main|preload|renderer|shared)\/[^'"\n]*)['"]/

/** How a file is started: Vitest, plain Node, or tsx when it or its imports are TypeScript. */
export function runnerOf(file, source) {
  if (frameworkOf(source) === 'vitest') return 'vitest'
  return /\.[cm]?tsx?$/.test(file) || TYPESCRIPT_IMPORT.test(source) ? 'tsx' : 'node'
}

const withoutImports = source => source.replace(/^.*\b(?:from\s+['"][^'"\n]+['"]|import\(\s*['"][^'"\n]+['"]\s*\)|require\(\s*['"][^'"\n]+['"]\s*\)).*$/gm, '')
const SOURCE_HELPER = /helpers\/(?:source-contract|source-declarations|electron-source|chat-page-source)\b/
const READS_FILE = /\breadFileSync\(|\breadFile\(/
const PRODUCT_PATH = /['"`][^'"`\n]*(?:\bsrc\/(?:main|preload|renderer|shared)\b|\bnative\/macos-|\bpackages\/[\w-]+\/src\b|\belectron\/shell\/)[^'"`\n]*['"`]/
const TEXT_ASSERTION = /\bassert\.(?:match|doesNotMatch)\(|\.includes\(|\.toMatch\(|\.toContain\(/

/**
 * True when a test asserts on product source text (reads a file under src/,
 * native/ or a package's src/ and matches it) instead of running the code.
 * A heuristic, used to refuse new tests of that kind.
 */
export function assertsOnSourceText(source) {
  if (SOURCE_HELPER.test(source)) return true
  const body = withoutImports(source)
  return READS_FILE.test(body) && PRODUCT_PATH.test(body) && TEXT_ASSERTION.test(body)
}

/** The directory of the nearest package.json: the directory a test file runs in. */
export function packageRootOf(file, repoRoot) {
  for (let dir = dirname(file); dir !== '.'; dir = dirname(dir)) {
    if (existsSync(join(repoRoot, dir, 'package.json'))) return dir
  }
  return '.'
}

/**
 * The group a file is run and timed with: its directory under test/ for a
 * Radius test (radius/test/settings), otherwise its package (packages/chat-ui).
 */
export function groupOf(file) {
  const parts = file.split('/')
  if (parts[0] === 'radius' && parts[1] === 'test' && parts.length > 3) return parts.slice(0, 3).join('/')
  return parts.slice(0, Math.min(2, parts.length - 1)).join('/') || '.'
}

/** test/inventory.json and test/macos-only.json, with every path relative to the repository. */
export function loadManifest(repoRoot) {
  const read = path => JSON.parse(readFileSync(join(repoRoot, path), 'utf8'))
  const inventory = read('radius/test/inventory.json')
  const macosOnly = read('radius/test/macos-only.json')
  // Entries are relative to radius/; a package's file is named from the repository root.
  const inRadius = files => files.map(file => (file.startsWith('packages/') ? file : `radius/${file}`))
  return {
    lanes: inventory.lanes,
    sourceText: inventory.sourceText?.files ?? [],
    macos: new Set(inRadius(macosOnly.files)),
    e2e: new Set(inRadius(macosOnly.e2e)),
  }
}

/**
 * The lane that runs a file. In order: Vitest files; end-to-end files;
 * macOS-only files; a lane that claims the file's directory in
 * test/inventory.json (`include`); everything else is `unit`.
 */
export function laneOf(file, framework, manifest) {
  if (framework === 'vitest') return 'vitest'
  if (manifest.e2e.has(file)) return 'e2e'
  if (manifest.macos.has(file)) return 'macos'
  for (const [name, lane] of Object.entries(manifest.lanes)) {
    if (lane.include?.some(prefix => file.startsWith(prefix))) return name
  }
  return 'unit'
}

// A node:test file that skips itself off macOS, or without the Electron
// binary, passes in the Linux job without running. It must be listed as
// macOS-only so the macOS job runs it.
const SELF_SKIPS = /\belectronBinarySkipReason\b|\bskip:\s*process\.platform\s*!==\s*['"]darwin['"]/

/**
 * Every test file with its framework, runner, lane and group, and the
 * problems scripts/check-test-inventory.mjs fails on.
 */
export function buildInventory(repoRoot, {
  files: listed = listTestFiles(repoRoot),
  manifest = loadManifest(repoRoot),
  readSource = file => readFileSync(join(repoRoot, file), 'utf8'),
  readWorkflow = path => (existsSync(join(repoRoot, path)) ? readFileSync(join(repoRoot, path), 'utf8') : null),
} = {}) {
  const problems = []
  const baseline = new Set(manifest.sourceText)
  // A test that writes temporary test files can remove one between the
  // listing and this read; a file that is gone is not part of the inventory.
  const sources = new Map()
  for (const file of listed) {
    try {
      sources.set(file, readSource(file))
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
  const files = [...sources.keys()]
  const rows = files.map((file) => {
    const source = sources.get(file)
    const framework = frameworkOf(source)
    const lane = laneOf(file, framework, manifest)
    const sourceText = assertsOnSourceText(source)
    if (sourceText && !baseline.has(file)) {
      problems.push({ kind: 'source-text', file, message: `${file} asserts on product source text; test the behavior instead (TESTING.md, "Never assert on source text")` })
    }
    if (lane === 'unit' && SELF_SKIPS.test(source)) {
      problems.push({ kind: 'platform', file, message: `${file} skips itself off macOS, so the Linux job passes it without running it; list it in radius/test/macos-only.json` })
    }
    return { file, framework, runner: runnerOf(file, source), lane, group: groupOf(file), sourceText }
  })

  const known = new Set(files)
  const isSourceText = new Set(rows.filter(row => row.sourceText).map(row => row.file))
  for (const file of manifest.sourceText) {
    if (!isSourceText.has(file)) problems.push({ kind: 'stale', file, message: `${file} no longer asserts on source text (or is gone); remove it from sourceText in radius/test/inventory.json` })
  }
  for (const [list, entries] of [['files', manifest.macos], ['e2e', manifest.e2e]]) {
    for (const file of entries) {
      if (!known.has(file)) problems.push({ kind: 'stale', file, message: `${file} is listed under "${list}" in radius/test/macos-only.json but does not exist` })
    }
  }

  const lanes = Object.entries(manifest.lanes).map(([name, lane]) => {
    const inCi = !lane.manual
    if (inCi) {
      const workflow = lane.workflow ? readWorkflow(lane.workflow) : null
      if (workflow === null || !lane.mirrors?.length) {
        problems.push({ kind: 'lane', message: `lane "${name}" names no CI step (workflow and mirrors) and is not marked manual` })
      } else {
        for (const mirror of lane.mirrors) {
          if (!workflow.includes(mirror)) problems.push({ kind: 'lane', message: `${lane.workflow} no longer contains \`${mirror}\`, so lane "${name}" does not run in CI` })
        }
      }
    }
    return { name, inCi, manual: lane.manual ?? null, files: rows.filter(row => row.lane === name).length }
  })
  for (const lane of new Set(rows.map(row => row.lane))) {
    if (!manifest.lanes[lane]) problems.push({ kind: 'lane', message: `lane "${lane}" has test files but no entry in radius/test/inventory.json` })
  }
  const ciLanes = new Set(lanes.filter(lane => lane.inCi).map(lane => lane.name))
  for (const row of rows) row.inCi = ciLanes.has(row.lane)
  return { rows, lanes, problems }
}

export function summarize({ rows, lanes }) {
  const lines = [`Test inventory: ${rows.length} test files, ${rows.filter(row => row.inCi).length} run in CI`]
  for (const lane of lanes) {
    lines.push(`  ${lane.name.padEnd(10)}${String(lane.files).padStart(6)}${lane.inCi ? '' : `  NOT IN CI: ${lane.manual}`}`)
  }
  const sourceText = rows.filter(row => row.sourceText).length
  if (sourceText) lines.push(`  assert on source text: ${sourceText} (listed in radius/test/inventory.json; the list may only shrink)`)
  return lines.join('\n')
}
