import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import test from 'node:test'

import {
  CWD_INTEGRATION_ENV,
  createCwdIntegrationBootstrapCommand,
  createCwdIntegrationCommand,
  TerminalCommandOscTracker,
  TerminalCwdOscTracker,
  TerminalProjectScriptOscTracker,
  TerminalStartupIntegrationOutputFilter,
  TerminalTitleOscTracker,
} from '../../src/main/lib/terminal/terminal-cwd-integration.ts'
import { BrowserShellTerminalService } from '../../src/main/lib/terminal/terminal-service.ts'
import type { BrowserShellTerminalSession } from '../../src/main/lib/terminal/terminal-session.ts'
import { BROWSER_SHORTCUTS, getDefaultShortcutAccelerator, getShortcut } from '../../src/shared/shortcuts/contracts.ts'

const root = resolve(import.meta.dirname, '../..')

// The production service runs; a session that spawns no PTY is passed in.
function terminalServiceWithoutPty(): BrowserShellTerminalService {
  let created = 0
  return new BrowserShellTerminalService({
    createSession(request, projectPath) {
      const snapshot = { id: `pty-${created}`, state: 'running', projectPath, createdAt: ++created,
        scopeId: request.scopeId, conversationId: request.conversationId, cols: 80, rows: 24 }
      return {
        start: () => ({ ...snapshot }), getSnapshot: () => ({ ...snapshot }),
        getReplayData: () => '', getReplayCursor: () => 0,
      } as unknown as BrowserShellTerminalSession
    },
  })
}

test('listing terminals without a request returns every session, and filters narrow it', () => {
  const service = terminalServiceWithoutPty()
  const first = service.start({ projectPath: root, scopeId: 'scope', conversationId: 'first', ownerId: 'view-1' })
  const second = service.start({ projectPath: root, scopeId: 'scope', conversationId: 'second', ownerId: 'view-2' })
  assert.equal(first.success && second.success, true)

  const ids = (snapshots: Array<{ conversationId: string }>) => snapshots.map((snapshot) => snapshot.conversationId)
  assert.deepEqual(ids(service.list(null)), ['second', 'first'], 'IPC delivers a missing optional argument as null')
  assert.deepEqual(ids(service.list()), ['second', 'first'])
  assert.deepEqual(ids(service.list({ conversationId: 'first' })), ['first'])
  assert.deepEqual(ids(service.list({ scopeId: 'other' })), [])
})

test('OSC 7 cwd reports are decoded and survive a split across PTY chunks', () => {
  const cwdReports: string[] = []
  const tracker = new TerminalCwdOscTracker()
  tracker.consume('\x1b]7;file://localhost/Users/example/project\x07', (cwd) => cwdReports.push(cwd))
  tracker.consume('\x1b]7;file://localhost/Users/example/split', (cwd) => cwdReports.push(cwd))
  tracker.consume('/nested\x07', (cwd) => cwdReports.push(cwd))
  assert.deepEqual(cwdReports, [
    '/Users/example/project',
    '/Users/example/split/nested',
  ])
})

test('terminal startup integration surfaces initialization failures after filtering setup output', () => {
  const filter = new TerminalStartupIntegrationOutputFilter()
  filter.start()

  assert.equal(filter.removeSetupOutput('hidden setup output'), '')
  assert.equal(
    filter.removeSetupOutput('\x1b]777;radius-cwd-failed\x07prompt'),
    '\r\nRadius terminal integration failed to initialize.\r\nprompt',
  )
})

test('terminal startup integration recognizes ready markers split across PTY chunks', () => {
  const filter = new TerminalStartupIntegrationOutputFilter()
  filter.start()

  assert.equal(filter.removeSetupOutput('hidden setup output\x1b]777;radius-cwd-'), '')
  assert.equal(filter.removeSetupOutput('ready\x07prompt'), 'prompt')
  assert.equal(filter.removeSetupOutput(' visible'), ' visible')
})

test('terminal startup integration recognizes failed markers split across PTY chunks', () => {
  const filter = new TerminalStartupIntegrationOutputFilter()
  filter.start()

  assert.equal(filter.removeSetupOutput('hidden setup output\x1b]777;radius-cwd-fa'), '')
  assert.equal(
    filter.removeSetupOutput('iled\x07prompt'),
    '\r\nRadius terminal integration failed to initialize.\r\nprompt',
  )
})

const zshProbe = spawnSync('zsh', ['--version'], { encoding: 'utf8' })
const bashProbe = spawnSync('bash', ['--version'], { encoding: 'utf8' })

test('shell integrations emit cwd without calling a detachable helper', () => {
  for (const shell of ['/bin/zsh', '/bin/bash', '/usr/bin/fish']) {
    const integration = createCwdIntegrationCommand(shell)
    assert.ok(integration)
    assert.equal(
      integration.match(/__radius_emit_cwd/g)?.length ?? 0,
      1,
      `${shell} should only mention the legacy cwd helper when erasing it`,
    )
  }
})

test('the shell bootstrap is a short command that reads the integration from the environment', () => {
  for (const shell of ['/bin/zsh', '/bin/bash', '/usr/bin/fish']) {
    const bootstrap = createCwdIntegrationBootstrapCommand(shell)
    assert.ok(bootstrap)
    assert.ok(bootstrap.length < 100, `${shell} bootstrap should stay cheap for interactive line editors`)
    assert.match(bootstrap, new RegExp(CWD_INTEGRATION_ENV))
  }
})

test('zsh terminal integration is idempotent and has no detachable cwd helper', {
  skip: zshProbe.status !== 0,
}, () => {
  const integration = createCwdIntegrationCommand('/bin/zsh')
  assert.ok(integration)

  const result = spawnSync('zsh', ['-dfc', [
    integration.trimEnd(),
    integration.trimEnd(),
    'unfunction __radius_emit_cwd 2>/dev/null || true',
    '__radius_emit_command_end',
    'typeset -p precmd_functions',
    'typeset -p preexec_functions',
  ].join('\n')], { encoding: 'utf8' })

  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /command not found/)
  assert.ok(result.stdout.includes('\x1b]777;radius-command:end\x07'))
  assert.ok(result.stdout.includes('\x1b]7;file://'))

  const precmdLine = result.stdout.split('\n').find((line) => line.includes('precmd_functions=')) ?? ''
  const preexecLine = result.stdout.split('\n').find((line) => line.includes('preexec_functions=')) ?? ''
  assert.equal(precmdLine.match(/__radius_emit_command_end/g)?.length, 1)
  assert.equal(preexecLine.match(/__radius_emit_command_start/g)?.length, 1)
})

test('zsh marks prompts for redraw without duplicating markers or changing visible text', {
  skip: zshProbe.status !== 0,
}, () => {
  const integration = createCwdIntegrationCommand('/bin/zsh')!
  const result = spawnSync('zsh', ['-dfc', [
    "PS1='custom %n > '",
    integration.trimEnd(),
    integration.trimEnd(),
    '__radius_emit_command_end',
    'print -r -- "PROMPT=$PS1"',
    '__radius_emit_command_start echo',
    "PS1='replacement > '; __radius_emit_command_end",
    'print -r -- "REPLACEMENT=$PS1"',
    "unsetopt promptpercent; PS1='literal > '; __radius_emit_command_end",
    'print -r -- "LITERAL=$PS1"',
  ].join('\n')], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  const mark = '%{\x1b]133;A\x07%}'
  assert(result.stdout.includes(`PROMPT=${mark}custom %n > \n`))
  assert(result.stdout.includes(`REPLACEMENT=${mark}replacement > \n`))
  assert(result.stdout.includes('LITERAL=literal > \n'))
  assert(result.stdout.includes('\x1b]133;C\x07'))
})

test('bash terminal integration is idempotent and has no detachable cwd helper', {
  skip: bashProbe.status !== 0,
}, () => {
  const integration = createCwdIntegrationCommand('/bin/bash')
  assert.ok(integration)

  const result = spawnSync('bash', ['--noprofile', '--norc', '-c', [
    integration.trimEnd(),
    integration.trimEnd(),
    'unset -f __radius_emit_cwd 2>/dev/null || true',
    '__radius_emit_command_end',
    'declare -p PROMPT_COMMAND',
  ].join('\n')], { encoding: 'utf8' })

  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /command not found/)
  assert.ok(result.stdout.includes('\x1b]777;radius-command:end\x07'))
  assert.ok(result.stdout.includes('\x1b]7;file://'))

  const promptCommandLine = result.stdout.split('\n').find((line) => line.includes('PROMPT_COMMAND=')) ?? ''
  assert.equal(promptCommandLine.match(/__radius_emit_command_end/g)?.length, 1)
})

test('command markers are stripped from output and report foreground command state across split chunks', () => {
  const commandStates: boolean[] = []
  const tracker = new TerminalCommandOscTracker()
  assert.equal(
    tracker.consume('before \x1b]777;radius-command:start\x07after', (running) => commandStates.push(running)),
    'before after',
  )
  assert.equal(
    tracker.consume(' split \x1b]777;radius-command:e', (running) => commandStates.push(running)),
    ' split ',
  )
  assert.equal(
    tracker.consume('nd\x07 done', (running) => commandStates.push(running)),
    ' done',
  )
  assert.deepEqual(commandStates, [true, false])
})

test('command start markers carry the command name and OSC 0/2 titles survive split chunks', () => {
  const commands: Array<[boolean, string | null]> = []
  const commandTracker = new TerminalCommandOscTracker()
  assert.equal(
    commandTracker.consume(
      '\x1b]777;radius-command:start;claude\x07run',
      (running, commandName) => commands.push([running, commandName]),
    ),
    'run',
  )
  assert.equal(
    commandTracker.consume(
      '\x1b]777;radius-command:end\x07',
      (running, commandName) => commands.push([running, commandName]),
    ),
    '',
  )
  assert.deepEqual(commands, [[true, 'claude'], [false, null]])

  const titles: string[] = []
  const titleTracker = new TerminalTitleOscTracker()
  titleTracker.consume('\x1b]0;✳ Fix logout issue\x07', (title) => titles.push(title))
  titleTracker.consume('\x1b]2;split ti', (title) => titles.push(title))
  titleTracker.consume('tle\x1b\\', (title) => titles.push(title))
  assert.deepEqual(titles, ['✳ Fix logout issue', 'split title'])
})

test('control-backtick opens the terminal split instead of registering a retired toggle', () => {
  assert.equal(BROWSER_SHORTCUTS.some((shortcut) => (shortcut.id as string) === 'terminal.toggle'), false)
  const split = getShortcut('terminal.split-down')
  assert.ok(split)
  assert.equal(split.accelerator, 'Control+`')
  assert.equal(getDefaultShortcutAccelerator('terminal.split-down', 'linux'), 'Control+`')
  assert.equal(getDefaultShortcutAccelerator('terminal.split-down', 'darwin'), 'Command+J')
  assert.deepEqual(split.alternateAccelerators, ['Control+`'], 'macOS keeps control-backtick beside its default')
})

test('project script completion markers are stripped and survive split chunks', () => {
  const completions: Array<[string, number]> = []
  const tracker = new TerminalProjectScriptOscTracker()
  assert.equal(
    tracker.consume('setup output\n\x1b]777;radius-project-script:run-123:', (id, code) => {
      completions.push([id, code])
    }),
    'setup output\n',
  )
  assert.equal(
    tracker.consume('17\x07prompt', (id, code) => completions.push([id, code])),
    'prompt',
  )
  assert.deepEqual(completions, [['run-123', 17]])
})
