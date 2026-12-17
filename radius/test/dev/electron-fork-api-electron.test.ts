import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import ts from 'typescript'

import { electronBinarySkipReason } from '../helpers/electron-binary'

// Radius is compiled against the typings the Electron fork publishes, and
// most of what it calls exists only in the fork. This checks the other half:
// that the pinned binary really has every main-process method those typings
// declare. A typings/binary mismatch, or a version bump that pairs Radius
// with the wrong binary, fails here instead of at launch.

const require = createRequire(import.meta.url)
const radiusRoot = resolve(import.meta.dirname, '../..')

type DeclaredClass = { methods: string[]; statics: string[]; properties: Record<string, string> }
type Surface = { classes: Record<string, DeclaredClass>; moduleExports: Record<string, string>; classExports: string[] }

/** What electron.d.ts declares for the main process on macOS. */
function declaredSurface(): Surface {
  const file = require.resolve('electron/electron.d.ts')
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
  const onMac = (node: ts.Node) => {
    const platforms = ts.getJSDocTags(node).filter((tag) => tag.tagName.text === 'platform')
    return platforms.length === 0 || platforms.some((tag) => String(tag.comment).includes('darwin'))
  }
  const surface: Surface = { classes: {}, moduleExports: {}, classExports: [] }
  const electron = source.statements.find((statement): statement is ts.ModuleDeclaration =>
    ts.isModuleDeclaration(statement) && statement.name.text === 'Electron')
  assert.ok(electron?.body && ts.isModuleBlock(electron.body), 'electron.d.ts declares namespace Electron')
  for (const statement of electron.body.statements) {
    if (ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement)) {
      const declared = surface.classes[statement.name!.text] ??= { methods: [], statics: [], properties: {} }
      for (const member of statement.members) {
        if (!member.name || !ts.isIdentifier(member.name) || member.questionToken || !onMac(member)) continue
        const isStatic = ts.canHaveModifiers(member) && ts.getModifiers(member)?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword)
        if (ts.isMethodDeclaration(member) || ts.isMethodSignature(member)) {
          const names = isStatic ? declared.statics : declared.methods
          if (!names.includes(member.name.text)) names.push(member.name.text)
        } else if ((ts.isPropertyDeclaration(member) || ts.isPropertySignature(member)) && !isStatic
          && member.type && ts.isTypeReferenceNode(member.type) && ts.isIdentifier(member.type.typeName)) {
          declared.properties[member.name.text] = member.type.typeName.text
        }
      }
    } else if (ts.isModuleDeclaration(statement) && statement.name.text === 'Main' && statement.body && ts.isModuleBlock(statement.body)) {
      for (const exported of statement.body.statements) {
        if (ts.isClassDeclaration(exported)) surface.classExports.push(exported.name!.text)
        if (!ts.isVariableStatement(exported)) continue
        for (const declaration of exported.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name) && declaration.type) surface.moduleExports[declaration.name.text] = declaration.type.getText(source)
        }
      }
    }
  }
  return surface
}

function probe(surface: Surface): { version: string; objects: number; missing: string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'radius-api-probe-'))
  try {
    const out = join(dir, 'result.json')
    writeFileSync(join(dir, 'surface.json'), JSON.stringify(surface))
    const env: NodeJS.ProcessEnv = { ...process.env, RADIUS_API_PROBE_SURFACE: join(dir, 'surface.json'), RADIUS_API_PROBE_OUT: out }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.ELECTRON_EARLY_REGISTER_SCHEMES
    const child = spawnSync(require('electron') as unknown as string,
      [join(radiusRoot, 'test/dev/fixtures/electron-api-probe-main.cjs'), `--user-data-dir=${join(dir, 'profile')}`, '--use-mock-keychain', '--disable-background-networking'],
      { cwd: dir, env, encoding: 'utf8', timeout: 45_000 })
    assert.equal(child.status, 0, `Electron exited with ${child.status ?? child.signal}\n${child.stdout}${child.stderr}`)
    return JSON.parse(readFileSync(out, 'utf8'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// Declared by the typings but not reachable this way, in upstream Electron too.
const TYPINGS_ONLY = [
  'IpcMainServiceWorker', // A type for event payloads; never a constructor.
  'WebSocket', // Declared for utility processes; not a main-process export.
  'session.defaultSession.protocol.registerSchemesAsPrivileged()', // Only on the `protocol` module; a session's protocol shares its type.
]

test('the pinned Electron binary has every main-process method its typings declare', { skip: electronBinarySkipReason(), timeout: 90_000 }, () => {
  const surface = declaredSurface()
  assert.ok(surface.classes.Session.methods.length > 50 && surface.moduleExports.app === 'App', 'the typings were read')
  // A method no binary has: it proves the probe reports what is missing.
  surface.classes.App.methods.push('radiusProbeControl')
  const { version, objects, missing } = probe(surface)
  assert.ok(objects > 20, `the probe inspected ${objects} objects`)
  assert.deepEqual(missing.filter((name) => !TYPINGS_ONLY.includes(name)), ['app.radiusProbeControl()'],
    `Electron ${version} lacks API its typings declare (or the list of typings-only names is out of date)`)
})
