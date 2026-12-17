// Which tests a change can affect, from what each test imports and reads.
//
// A test's inputs are (1) the local import closure of the test file and
// (2) repository files it names in string literals (fixtures, sources it
// reads, scripts it spawns). A test whose inputs cannot be seen statically
// (it reads files or starts processes through paths built at run time, or
// uses build output) is `opaque` and is always selected. Anything the graph
// does not understand selects the full suite: selection may run too much,
// never too little. See TESTING.md, "Which tests a change runs".

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

const IMPORT = /\b(?:import|export)\s+(?:type\s+)?(?:[\w*${}\s,]+?\s+from\s+)?['"]([^'"\n]+)['"]|\bimport\(\s*['"]([^'"\n]+)['"]\s*\)|\brequire\(\s*['"]([^'"\n]+)['"]\s*\)/g
const LITERAL = /['"`]((?:\.{1,2}\/|test\/|src\/|scripts\/|native\/|resources\/|build\/|packages\/|radius\/)[^'"`\n$*{}]+)['"`]/g
const EXTENSIONS = ['', '.ts', '.tsx', '.mts', '.cts', '.mjs', '.cjs', '.js', '.jsx', '.json']
const CODE = /\.[cm]?[jt]sx?$/
// Inputs a static reader cannot follow: build output, processes, and file
// reads whose path is not a literal the scan resolved. These count only in
// test-side code (test/, scripts/): product code that starts git or reads a
// user's file at run time does not read the repository.
const BUILD_OUTPUT = /['"`/]out\/(?:main|preload|renderer|internal-pages|radius-)/
const SPAWNS = /['"]node:child_process['"]|['"]child_process['"]/
const READS = /\b(?:readFileSync|readFile|readdirSync|readdir|globSync|createReadStream)\(/
// A path assembled in a template, or source run through node:vm, names files
// no literal shows.
const COMPUTED_PATH = /`(?:\.{1,2}\/|src\/|test\/|native\/|scripts\/|radius\/|packages\/)[^`\n]*\$\{|['"]node:vm['"]/

/** Workspace packages by name: tests import them as packages, not by path. */
function workspacePackages(repoRoot) {
  const packages = new Map()
  const dir = join(repoRoot, 'packages')
  if (!existsSync(dir)) return packages
  for (const entry of readdirSync(dir)) {
    const manifest = join(dir, entry, 'package.json')
    if (!existsSync(manifest)) continue
    const { name, exports } = JSON.parse(readFileSync(manifest, 'utf8'))
    if (name) packages.set(name, { root: join(dir, entry), exports: exports ?? {} })
  }
  return packages
}

export function createGraph({ radiusRoot, repoRoot = resolve(radiusRoot, '..'), paths = {} }) {
  const EXTERNAL = Symbol('external')
  const aliases = Object.entries(paths).map(([pattern, [target]]) => ({
    prefix: pattern.replace(/\*$/, ''), wildcard: pattern.endsWith('*'), target: target.replace(/\*$/, ''),
  }))
  const workspace = workspacePackages(repoRoot)
  const scanned = new Map()
  const unresolvedSpecifiers = new Map()
  const isFile = path => existsSync(path) && statSync(path).isFile()

  function probe(base) {
    for (const extension of EXTENSIONS) if (isFile(base + extension)) return base + extension
    // TypeScript sources imported with a .js-style specifier.
    const swapped = base.replace(/\.([cm]?)js(x?)$/, '.$1ts$2')
    if (swapped !== base && isFile(swapped)) return swapped
    for (const index of ['index.ts', 'index.tsx', 'index.mjs', 'index.js']) if (isFile(join(base, index))) return join(base, index)
    return null
  }

  function resolveImport(specifier, fromFile) {
    if (specifier.startsWith('.')) return probe(resolve(dirname(fromFile), specifier))
    for (const alias of aliases) {
      if (alias.wildcard ? specifier.startsWith(alias.prefix) : specifier === alias.prefix) {
        return probe(resolve(radiusRoot, alias.target + (alias.wildcard ? specifier.slice(alias.prefix.length) : '')))
      }
    }
    const name = specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0]
    const local = workspace.get(name)
    // An installed package: covered by the lockfile, a full-suite trigger.
    if (!local) return EXTERNAL
    const subpath = `.${specifier.slice(name.length)}`
    const entry = typeof local.exports === 'string' ? (subpath === '.' ? local.exports : undefined) : local.exports[subpath]
    const target = typeof entry === 'string' ? entry : entry?.import ?? entry?.default ?? entry?.types
    return probe(resolve(local.root, typeof target === 'string' ? target : subpath === '.' ? 'src/index' : subpath))
  }

  function scan(file) {
    if (scanned.has(file)) return scanned.get(file)
    const source = readFileSync(file, 'utf8')
    const imports = new Set()
    const reads = new Set()
    let unresolved = 0
    if (CODE.test(file)) {
      for (const match of source.matchAll(IMPORT)) {
        // Vite asset queries (?raw, ?url) name the same file.
        const specifier = (match[1] ?? match[2] ?? match[3]).replace(/\?[\w&=]+$/, '')
        const target = resolveImport(specifier, file)
        if (target === EXTERNAL || specifier.startsWith('node:')) continue
        if (target) imports.add(target)
        else { unresolved++; unresolvedSpecifiers.set(specifier, (unresolvedSpecifiers.get(specifier) ?? 0) + 1) }
      }
      for (const [, literal] of source.matchAll(LITERAL)) {
        for (const base of [dirname(file), radiusRoot, repoRoot]) {
          const target = resolve(base, literal)
          if (isFile(target) && target.startsWith(repoRoot)) { reads.add(target); break }
        }
      }
    }
    const testSide = /^(?:radius\/(?:test|scripts)\/|\.github\/|packages\/[\w-]+\/(?:test|scripts)\/)|\/__tests__\//.test(relative(repoRoot, file).split('\\').join('/'))
    const node = {
      imports, reads, unresolved,
      usesBuildOutput: testSide && BUILD_OUTPUT.test(source),
      spawns: testSide && SPAWNS.test(source),
      readsFiles: testSide && READS.test(source),
      computedPath: testSide && COMPUTED_PATH.test(source),
    }
    scanned.set(file, node)
    return node
  }

  /** Every repository file a test (named relative to the repository) can be affected by, and whether that list is complete. */
  function inputsOf(testFile) {
    const absolute = resolve(repoRoot, testFile)
    const inputs = new Set([absolute])
    const reasons = new Set()
    const queue = [absolute]
    while (queue.length) {
      const file = queue.pop()
      const node = scan(file)
      if (node.unresolved) reasons.add('unresolved import')
      if (node.usesBuildOutput) reasons.add('build output')
      if (node.spawns) reasons.add('starts a process')
      // A read with no literal path the scan could resolve may read anything.
      if ((node.readsFiles && node.reads.size === 0) || node.computedPath) reasons.add('reads a computed path')
      for (const next of [...node.imports, ...node.reads]) {
        if (inputs.has(next)) continue
        inputs.add(next)
        // Follow imports of code; a file that is only read is a leaf.
        if (node.imports.has(next)) queue.push(next)
      }
    }
    return { inputs: [...inputs].map(path => relative(repoRoot, path).split('\\').join('/')), opaque: [...reasons] }
  }

  return { inputsOf, repoRoot, unresolvedSpecifiers }
}

// Changes to these select every test: they change how all tests resolve or run.
export const FULL_SUITE = [
  /^pnpm-lock\.yaml$/, /^pnpm-workspace\.yaml$/, /(^|\/)package\.json$/, /(^|\/)tsconfig[\w.-]*\.json$/,
  /^\.github\/(?:workflows|actions)\//, /^turbo\.json$/, /^patches\//,
  /^radius\/test\/(?:helpers|lib)\//, /^radius\/test\/(?:inventory|macos-only|ci-timings)\.json$/,
  /^radius\/scripts\/(?:run-tests|run-macos-e2e)\.mjs$/, /^radius\/scripts\/lib\//,
  /^radius\/electron\.vite\.config\.ts$/, /^radius\/build\//,
]
// Changes only to these select no test.
export const INERT = [/\.mdx?$/, /^docs\//, /^LICENSE$/, /^\.agents\//, /^specs\//, /(^|\/)\.gitignore$/, /^\.github\/(?!workflows\/|actions\/)/]

/**
 * `tests` maps each test file to its { inputs, opaque } (from inputsOf).
 * Returns the tests a change selects and why.
 */
export function selectTests(changed, tests) {
  const relevant = changed.filter(file => !INERT.some(pattern => pattern.test(file)))
  const trigger = relevant.find(file => FULL_SUITE.some(pattern => pattern.test(file)))
  if (trigger) return { mode: 'full', reason: `${trigger} affects every test`, selected: Object.keys(tests) }
  const owners = new Map()
  for (const [test, { inputs }] of Object.entries(tests)) {
    for (const input of inputs) owners.set(input, [...(owners.get(input) ?? []), test])
  }
  const selected = new Set(Object.entries(tests).filter(([, { opaque }]) => opaque.length).map(([test]) => test))
  const unowned = []
  for (const file of relevant) {
    const tests_ = owners.get(file)
    if (tests_) for (const test of tests_) selected.add(test)
    else unowned.push(file)
  }
  // A changed file no test names is either untested code or an input the
  // scan cannot see (a native source, a resource). Outside src/ and test/,
  // assume the latter and run everything.
  const unknown = unowned.find(file => !/^radius\/(?:src|test|native)\/|^packages\/[\w-]+\/src\//.test(file))
  if (unknown) return { mode: 'full', reason: `${unknown} is not an input the graph understands`, selected: Object.keys(tests) }
  return { mode: 'selected', selected: [...selected], unowned }
}
