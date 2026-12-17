import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import process from 'node:process'
import test from 'node:test'

const require = createRequire(import.meta.url)
const { build } = createRequire(require.resolve('vite/package.json'))('esbuild')
const root = resolve(import.meta.dirname, '../..')

// The production session runs. Only the OS pseudo-terminal and the project
// services it reads at start are replaced.
const stubs = {
  'node-pty': `
    export const log = []; export const ptys = []
    export function spawn(command, args, options) {
      const pty = { pid: 1, cols: options.cols, rows: options.rows,
        onData(cb) { pty.emit = cb; return { dispose() {} } },
        onExit() { return { dispose() {} } },
        write() {}, kill() {}, pause() {}, resume() {},
        resize(cols, rows) { log.push('pty.resize ' + cols + 'x' + rows) } }
      ptys.push(pty); return pty
    }`,
  'project-settings-service': `export const getProjectSettingsSnapshot = () => ({ effective: { git: { baseRef: 'main' } } });
    export const getProjectSettingsEnvironment = () => ({})`,
  'worktree-service': 'export const resolveSourceProjectPathForWorkspace = path => path',
}

async function loadSession() {
  const bundled = await build({ absWorkingDir: root, bundle: true, write: false, platform: 'node', format: 'esm', tsconfig: 'tsconfig.test.json',
    stdin: { resolveDir: root, contents: `
      export { BrowserShellTerminalSession, observeTerminalEvent } from './src/main/lib/terminal/terminal-session.ts'
      export { terminalDataChannel, terminalStateChannel } from './src/shared/terminal/contracts.ts'
      export { log, ptys } from 'node-pty'` },
    plugins: [{ name: 'isolated-terminal-session', setup(build) {
      build.onResolve({ filter: /^node-pty$|(project-settings-service|worktree-service)$/ }, args => ({ path: args.path.split('/').at(-1), namespace: 'fixture' }))
      build.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents: stubs[args.path], loader: 'js' }))
    } }],
  })
  return import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`)
}

test('a resize publishes output buffered at the old grid before resizing the PTY and announcing the new grid', async t => {
  const shell = process.env.SHELL
  process.env.SHELL = '/bin/sh' // no shell-integration bootstrap to filter output
  t.after(() => { process.env.SHELL = shell })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { BrowserShellTerminalSession, observeTerminalEvent, terminalDataChannel, terminalStateChannel, log, ptys } = await loadSession()

  const session = new BrowserShellTerminalSession({ conversationId: 'c', scopeId: 's', cols: 80, rows: 24 }, root)
  const { id } = session.start()
  t.after(() => session.stop())
  const pty = ptys[0]
  observeTerminalEvent(terminalDataChannel(id), payload => log.push(`data ${payload.data}`))
  observeTerminalEvent(terminalStateChannel(id), snapshot => log.push(`state ${snapshot.cols}x${snapshot.rows}`))

  session.resize({ terminalId: id, cols: 100, rows: 30 })
  // Output produced at 80x24 lands just before the coalesced resize runs, and
  // would otherwise sit in the output batch until after it.
  t.mock.timers.tick(20)
  pty.emit('old-grid output')
  t.mock.timers.tick(5)
  t.mock.timers.tick(50)

  assert.deepEqual(log, ['data old-grid output', 'pty.resize 100x30', 'state 100x30'])
})
