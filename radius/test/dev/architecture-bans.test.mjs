import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { ESLint } from 'eslint'

import { architectureBans, specifierMatcher } from '../../scripts/eslint/architecture-bans-plugin.mjs'
import bans from '../../architecture-bans.mjs'

const radiusRoot = path.resolve(import.meta.dirname, '../..')
const repositoryRoot = path.dirname(radiusRoot)
const eslint = new ESLint({ cwd: radiusRoot })
// ESLint skips files outside its working directory, so `pnpm lint:eslint`
// lints packages/ from the repository root with the same config, and ban
// globs that start with packages/ are relative to that root.
const packagesEslint = new ESLint({ cwd: repositoryRoot, overrideConfigFile: path.join(radiusRoot, 'eslint.config.mjs') })
const isPackageFile = file => file.startsWith('packages/')
const absolutePath = file => path.join(isPackageFile(file) ? repositoryRoot : radiusRoot, file)

async function rulesReportedFor(file, code) {
  const [result] = await (isPackageFile(file) ? packagesEslint : eslint).lintText(code, { filePath: absolutePath(file) })
  return result.messages.map(message => message.ruleId)
}

/** A specifier that a ban's `import` pattern matches. */
function specifierFor(pattern) {
  if (pattern.endsWith('/*')) return `${pattern.slice(0, -1)}x`
  if (pattern.startsWith('*/')) return `.${pattern.slice(1)}`
  return pattern
}

test('every architecture ban reports the example it was written for', async () => {
  // A ban whose selector matches nothing would pass forever. Each ban carries
  // a small example of the code it forbids; the real lint config must report it.
  // The example names a file that exists, so a ban also fails here when the
  // file it guards is renamed out from under it.
  const silent = []
  for (const ban of bans) {
    assert.ok(ban.example?.file && ban.example?.code, `${ban.id} needs an example: { file, code }`)
    assert.ok(existsSync(absolutePath(ban.example.file)), `${ban.id}: ${ban.example.file} does not exist`)
    const reported = await rulesReportedFor(ban.example.file, ban.example.code)
    if (!reported.includes(`radius-bans/${ban.id}`)) silent.push(ban.id)
  }
  assert.deepEqual(silent, [])
})

test('an import ban reports a run-time import and ignores a type-only one', async () => {
  const importBans = bans.filter(ban => ban.import)
  assert.ok(importBans.length > 0, 'at least one import ban exists')
  for (const ban of importBans) {
    const rule = `radius-bans/${ban.id}`
    const specifier = specifierFor(ban.import)
    const reports = async code => (await rulesReportedFor(ban.example.file, code)).includes(rule)
    assert.ok(await reports(`import value from '${specifier}'\nexport default value\n`), `${ban.id}: import`)
    assert.ok(await reports(`export * from '${specifier}'\n`), `${ban.id}: re-export`)
    assert.ok(await reports(`export const load = () => import('${specifier}')\n`), `${ban.id}: dynamic import`)
    assert.ok(!(await reports(`import type { T } from '${specifier}'\nexport type U = T\n`)), `${ban.id}: import type`)
    assert.ok(!(await reports(`export type { T } from '${specifier}'\n`)), `${ban.id}: export type`)
  }
})

test('a ban applies only to its files', async () => {
  const ban = bans.find(candidate => candidate.id === 'cursor-runner-no-electron')
  const code = "import { app } from 'electron'\nexport default app\n"
  assert.ok((await rulesReportedFor(ban.example.file, code)).includes(`radius-bans/${ban.id}`))
  assert.ok(!(await rulesReportedFor('src/main/lib/cursor/user-config.ts', code)).includes(`radius-bans/${ban.id}`))
})

test('the browser-runtime core may import only its sibling core files at run time', async () => {
  const rule = 'radius-bans/browser-runtime-core-closed-graph'
  const reports = async (file, code) => (await rulesReportedFor(file, code)).includes(rule)
  for (const file of ['index', 'client', 'contracts', 'session', 'capabilities'].map(name => `packages/browser-runtime/src/${name}.ts`)) {
    assert.ok(await reports(file, "import { app } from 'electron'\nexport default app\n"), `${file}: electron`)
    assert.ok(await reports(file, "export * from './electron-driver'\n"), `${file}: ./electron-driver`)
    assert.ok(await reports(file, "export { useWindowSession } from './react'\n"), `${file}: ./react`)
    assert.ok(await reports(file, "export const load = () => import('@renderer/features/tabs/runtime/tab-manager')\n"), `${file}: dynamic import`)
    assert.ok(!(await reports(file, "import { WindowCapabilities } from './capabilities'\nexport * from './contracts'\nexport default WindowCapabilities\n")), `${file}: sibling`)
    assert.ok(!(await reports(file, "import type { ReactNode } from 'react'\nexport type Node = ReactNode\n")), `${file}: import type`)
  }
  // The React and Electron adapters are the package's only doors out.
  assert.ok(!(await reports('packages/browser-runtime/src/react.ts', "import { useSyncExternalStore } from 'react'\nexport default useSyncExternalStore\n")))
})

test('an import pattern matches a specifier exactly, by prefix or by suffix', () => {
  assert.ok(specifierMatcher('react')('react'))
  assert.ok(!specifierMatcher('react')('react-dom'))
  assert.ok(specifierMatcher('./chat-sqlite')('./chat-sqlite.ts'))
  assert.ok(specifierMatcher('@xterm/*')('@xterm/addon-fit'))
  assert.ok(!specifierMatcher('@xterm/*')('@xterm'))
  assert.ok(specifierMatcher('*/chat-sqlite')('./chat-sqlite'))
  assert.ok(specifierMatcher('*/chat-sqlite')('@main/lib/chat/chat-sqlite.ts'))
  assert.ok(!specifierMatcher('*/chat-sqlite')('./agent-chat-sqlite'))
  assert.ok(specifierMatcher('node:child_process')('child_process'))
  assert.ok(specifierMatcher('node:child_process')('node:child_process'))
})

test('a malformed ban is refused when the config loads', () => {
  const ban = { id: 'x', files: ['src/**/*.ts'], message: 'm' }
  assert.throws(() => architectureBans([ban]), /exactly one of syntax or import/)
  assert.throws(() => architectureBans([{ ...ban, syntax: 'Literal', import: 'x' }]), /exactly one of syntax or import/)
  assert.throws(() => architectureBans([{ ...ban, syntax: 'Literal' }, { ...ban, import: 'x' }]), /Duplicate architecture ban id/)
})
