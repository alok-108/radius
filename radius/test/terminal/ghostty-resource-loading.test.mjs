import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { build } from 'vite'

const radius = resolve(import.meta.dirname, '../..')
const terminalPackage = resolve(radius, '../packages/ghostty-terminal')

async function builtLoader(t) {
  const output = await mkdtemp(join(tmpdir(), 'radius-terminal-loader-'))
  t.after(() => rm(output, { recursive: true, force: true }))
  const result = await build({ configFile: false, root: radius, base: './', logLevel: 'silent',
    resolve: { alias: [
      { find: /^@inspector\/ghostty-terminal\/ghostty-vt\.wasm/, replacement: join(terminalPackage, 'assets/ghostty-vt.wasm') },
      { find: '@inspector/ghostty-terminal', replacement: join(terminalPackage, 'src/index.ts') },
    ] },
    build: { outDir: output, minify: false, assetsInlineLimit: 0,
      rollupOptions: { input: join(radius, 'src/renderer/features/terminal/terminal-engine.ts'),
        preserveEntrySignatures: 'strict', output: { entryFileNames: 'engine.mjs', chunkFileNames: '[name]-[hash].mjs' } },
    },
  })
  const chunks = (Array.isArray(result) ? result[0] : result).output
  assert(!chunks.some(chunk => chunk.fileName.endsWith('.wasm')), 'the production loader must not need a separate Wasm fetch')
  assert(chunks.some(chunk => chunk.type === 'chunk' && chunk.isDynamicEntry && /data:application\/wasm;base64,/.test(chunk.code)),
    'keep the engine bytes in a lazy asset module, not every closed chat dock')
  return { engine: await import(pathToFileURL(join(output, 'engine.mjs')).href), output }
}

test('production terminal loads its real engine from file-backed bundles when fetch is unavailable', async t => {
  let fetches = 0
  t.mock.method(globalThis, 'fetch', () => { fetches++; throw new TypeError('Failed to fetch') })
  const { engine } = await builtLoader(t)
  const first = engine.loadTerminalEngine()
  assert.equal(engine.loadTerminalEngine(), first, 'parallel terminal mounts share initialization')
  const loaded = await first
  assert.equal(engine.getTerminalEngineState().status, 'ready')
  assert.equal(loaded.evidence.selfTestPassed, true)
  assert.equal(fetches, 0)
  assert.equal(await engine.loadTerminalEngine(), loaded)
  const terminal = loaded.ghostty.createTerminal(40, 4)
  try {
    terminal.write('TERMINAL_READY')
    assert.equal(terminal.getLine(0).slice(0, 14).map(cell => String.fromCodePoint(cell.codepoint)).join(''), 'TERMINAL_READY')
  } finally { terminal.free() }
})

for (const crypto of [{}, undefined]) {
  test(`production terminal initializes without ${crypto ? 'crypto.subtle' : 'crypto'}`, async t => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: crypto })
    t.after(() => {
      if (descriptor) Object.defineProperty(globalThis, 'crypto', descriptor)
      else Reflect.deleteProperty(globalThis, 'crypto')
    })
    t.mock.method(globalThis, 'fetch', () => { throw new TypeError('Failed to fetch') })
    const { engine } = await builtLoader(t)
    const loaded = await engine.loadTerminalEngine()
    const receipt = JSON.parse(await readFile(join(terminalPackage, 'assets/ghostty-vt.build.json'), 'utf8'))
    assert.equal(engine.getTerminalEngineState().status, 'ready')
    assert.equal(loaded.evidence.sha256, receipt.sha256)
    assert.equal(loaded.evidence.selfTestPassed, true)
    const terminal = loaded.ghostty.createTerminal(40, 4)
    try {
      const marker = 'PACKAGED_TERMINAL_READY'
      terminal.write(marker)
      assert.equal(terminal.getLine(0).slice(0, marker.length).map(cell => String.fromCodePoint(cell.codepoint)).join(''), marker)
    } finally { terminal.free() }
  })
}

test('a failed initialization can retry, publishes loading, and does not poison future terminals', async t => {
  const { engine } = await builtLoader(t)
  const states = []
  const release = engine.subscribeTerminalEngine(() => states.push(engine.getTerminalEngineState().status))
  t.after(release)
  const compile = globalThis.WebAssembly.compile.bind(globalThis.WebAssembly)
  let attempts = 0
  t.mock.method(globalThis.WebAssembly, 'compile', bytes => ++attempts === 1
    ? Promise.reject(new Error('temporary initialization failure')) : compile(bytes))
  await assert.rejects(engine.loadTerminalEngine(), /temporary initialization failure/)
  assert.equal(engine.getTerminalEngineState().status, 'failed')
  const retry = engine.loadTerminalEngine()
  assert.equal(engine.loadTerminalEngine(), retry)
  assert.equal(engine.getTerminalEngineState().status, 'loading')
  assert.equal((await retry).evidence.selfTestPassed, true)
  assert.deepEqual(states, ['failed', 'loading', 'ready'])
})

test('production asset preserves the exact engine bytes required by the integrity check', async t => {
  const { output } = await builtLoader(t)
  const assetName = (await readdir(output)).find(name => name.startsWith('ghostty-vt-'))
  const source = await readFile(join(output, assetName), 'utf8')
  const base64 = /data:application\/wasm;base64,([A-Za-z0-9+/=]+)/.exec(source)?.[1]
  assert(base64)
  const receipt = JSON.parse(await readFile(join(terminalPackage, 'assets/ghostty-vt.build.json'), 'utf8'))
  const { createHash } = await import('node:crypto')
  assert.equal(createHash('sha256').update(Buffer.from(base64, 'base64')).digest('hex'), receipt.sha256)
})
