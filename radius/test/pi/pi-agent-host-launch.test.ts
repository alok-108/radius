import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import type {
  RadiusAgentHostClientMessage,
  RadiusAgentHostServerMessage,
} from '../../src/shared/agent-runtime/agent-host-contracts.ts'
import { PI_FATAL_SIGNAL_GUARD_FILENAME } from '../../src/main/lib/pi/pi-fatal-signal-guard-source.ts'
import { parsePiRuntimeModel } from '../../src/shared/pi/codex-models.ts'

// Runs the real agent host process and gives it a stand-in Pi CLI, then checks
// how the host launched Pi and what it told Pi before the prompt.

function startAgentHost(cwd: string) {
  const child = spawn(process.execPath, [
    fileURLToPath(import.meta.resolve('tsx/cli')),
    '--tsconfig', fileURLToPath(new URL('../../tsconfig.test.json', import.meta.url)),
    fileURLToPath(new URL('../../src/main/lib/agent-runtime/host/agent-host-entry.ts', import.meta.url)),
  ], { cwd, stdio: 'pipe' })
  const waiting: Array<{ matches: (message: RadiusAgentHostServerMessage) => boolean; resolve: (message: RadiusAgentHostServerMessage) => void }> = []
  let buffer = ''
  child.stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8')
    let newline = buffer.indexOf('\n')
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      newline = buffer.indexOf('\n')
      if (!line.startsWith('{')) continue
      const message = JSON.parse(line) as RadiusAgentHostServerMessage
      for (const waiter of waiting.filter(candidate => candidate.matches(message))) {
        waiting.splice(waiting.indexOf(waiter), 1)
        waiter.resolve(message)
      }
    }
  })
  return {
    child,
    send: (message: RadiusAgentHostClientMessage) => { child.stdin.write(`${JSON.stringify(message)}\n`) },
    next: (matches: (message: RadiusAgentHostServerMessage) => boolean) =>
      new Promise<RadiusAgentHostServerMessage>((resolve) => { waiting.push({ matches, resolve }) }),
  }
}

test('the agent host launches Pi with the guard, session memory and skills, and selects the chat model first', { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'radius-pi-host-launch-'))
  const logPath = join(root, 'fake-pi.log')
  const host = startAgentHost(root)
  t.after(async () => {
    host.child.kill('SIGTERM')
    await rm(root, { recursive: true, force: true })
  })
  await host.next(message => message.type === 'ready')

  const selectedModel = parsePiRuntimeModel('anthropic/claude-test-model')
  const ended = host.next(message => message.type === 'pi_turn_end')
  host.send({
    type: 'start_pi_turn',
    requestId: 'request-1',
    chatId: 'chat-1',
    conversationId: 'conversation-1',
    cwd: root,
    runId: 'run-1',
    modelId: selectedModel.runtimeModelId,
    selectedModel,
    runtimeSettings: { intelligenceLevel: 'medium', speed: 'standard', chatMode: 'agent', addCoAuthorTrailer: false },
    browserHarness: {} as never,
    prompt: 'hello',
    images: [],
    pi: {
      cliPath: fileURLToPath(new URL('./fixtures/fake-pi-cli.mjs', import.meta.url)),
      nodeRuntimeCommand: process.execPath,
      extensionPath: '/extensions/radius-pi-extension.js',
      sessionsRoot: join(root, 'sessions'),
      skillPaths: ['/skills/one/SKILL.md', '  ', '/skills/two/SKILL.md'],
      env: { FAKE_PI_LOG: logPath },
    },
  })
  await ended

  const entries = (await readFile(logPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as {
    kind: string
    execArgv?: string[]
    argv?: string[]
    command?: { type: string; [key: string]: unknown }
  })
  const launch = entries.find(entry => entry.kind === 'launch')!

  // The fatal-signal guard is loaded before the CLI entry, in the same Node.
  assert.equal(launch.execArgv?.[0], '--require')
  assert.equal(basename(launch.execArgv?.[1] ?? ''), PI_FATAL_SIGNAL_GUARD_FILENAME)
  // A chat resumes its session when Pi is respawned, and gets one --skill per enabled skill.
  const sessionFlags = launch.argv!.filter(arg => arg === '--continue' || arg === '--no-session')
  assert.deepEqual(sessionFlags, ['--continue'])
  const skills = launch.argv!.flatMap((arg, index) => arg === '--skill' ? [launch.argv![index + 1]] : [])
  assert.deepEqual(skills, ['/skills/one/SKILL.md', '/skills/two/SKILL.md'])

  // The chat's model is selected before the prompt is sent.
  const commands = entries.filter(entry => entry.kind === 'command').map(entry => entry.command!)
  const setModel = commands.findIndex(command => command.type === 'set_model')
  assert.notEqual(setModel, -1)
  assert.deepEqual(
    { provider: commands[setModel].provider, modelId: commands[setModel].modelId },
    { provider: selectedModel.provider, modelId: selectedModel.modelId },
  )
  assert.ok(setModel < commands.findIndex(command => command.type === 'prompt'))
})
