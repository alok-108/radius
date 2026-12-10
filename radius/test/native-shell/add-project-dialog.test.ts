import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'

import type { AddRemoteMachineResult, RemoteMachine, SshHost } from '@sandbox-technologies/radius-cli/machines'

import { createFolderForNewProject } from '../../src/main/lib/chat/chat-folder-name.ts'
import {
  ADD_PROJECT_POLL_MS,
  runAddProjectDialog,
  statusForFailure,
  terminalCommand,
  type AddProjectChoice,
  type AddProjectDialogDependencies,
} from '../../src/main/features/workspaces/add-project-dialog.ts'
import {
  computerKindIn,
  guessComputerKind,
  parseAddProjectDialogEvent,
  type AddProjectDialogEvent,
  type AddProjectDialogRequest,
} from '../../src/shared/workspaces/add-project.ts'

const mini: RemoteMachine = { name: 'mini', target: 'mini', machineId: 'm_1', hostname: 'workstation-mini.local', user: 'devrunner', arch: 'arm64' }
const hosts: SshHost[] = [
  { alias: 'mini', aliases: [], hostname: 'workstation-mini.local', user: 'devrunner', addedAs: 'mini' },
  { alias: 'studio', aliases: ['studio-lan'], hostname: 'studio.local', user: 'dev', addedAs: null },
  { alias: 'jump', aliases: ['bastion'], hostname: null, user: null, addedAs: null },
]

function failure(overrides: Partial<Extract<AddRemoteMachineResult, { ok: false }>>): Extract<AddRemoteMachineResult, { ok: false }> {
  return { ok: false, kind: 'unreachable', message: 'Cannot reach studio: Connection refused', hint: null, command: null, installable: false, ...overrides }
}

/** The card, and the main process's side of it, with nothing real behind either. */
function harness(overrides: Partial<AddProjectDialogDependencies> = {}, options: { shows?: boolean } = {}) {
  const machines: RemoteMachine[] = [mini]
  const requests: AddProjectDialogRequest[] = []
  const added: Array<{ target: string; install?: boolean }> = []
  const timers: Array<{ callback: () => void; ms: number; stopped: boolean }> = []
  let hidden = 0
  let send: (event: AddProjectDialogEvent) => void = () => {}
  let answer: (result: AddRemoteMachineResult) => void = () => {}
  let progress: (message: string) => void = () => {}
  const choice = runAddProjectDialog({
    show: (request, onEvent) => {
      if (options.shows === false) return false
      requests.push(request)
      send = onEvent
      return true
    },
    update: (request) => { requests.push(request); return true },
    hide: () => { hidden += 1 },
  }, {
    listMachines: () => machines,
    listSshHosts: () => hosts,
    addMachine: (request) => {
      added.push({ target: request.target, ...(request.install ? { install: true } : {}) })
      progress = request.onProgress ?? (() => {})
      return new Promise((resolve) => { answer = resolve })
    },
    listFolders: async (machine, path) => path === '~/nope'
      ? { ok: false, message: `There is no folder ~/nope on ${machine} that can be opened.` }
      : { ok: true, path: (path || '~').replace('~', '/Users/devrunner'), names: path ? [] : ['code', 'Desktop'] },
    resolveFolder: async (machine, folder) => folder === '~/missing'
      ? { ok: false, message: `There is no folder /Users/devrunner/missing on ${machine}.` }
      : { ok: true, cwd: folder ? folder.replace('~', '/Users/devrunner') : '/Users/devrunner' },
    savedTargetFor: (target) => (/:\d+$/.test(target) && !target.startsWith('ssh://') ? `ssh://${target}` : target),
    radiusCommand: () => 'radius',
    dark: () => true,
    setInterval: (callback, ms) => { const timer = { callback, ms, stopped: false }; timers.push(timer); return timer },
    clearInterval: (handle) => { (handle as { stopped: boolean }).stopped = true },
    ...overrides,
  })
  const row = (id: string) => requests.at(-1)?.machines.find((machine) => machine.id === id)
  const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
  return { machines, requests, added, timers, choice, row, settle, hidden: () => hidden, send: (event: AddProjectDialogEvent) => send(event), answer: (result: AddRemoteMachineResult) => answer(result), progress: (message: string) => progress(message) }
}

test('the card lists added Macs and ssh hosts, and a folder on this Mac hands over to the folder picker', async () => {
  const { requests, choice, send, hidden } = harness()
  assert.equal(requests.length, 1)
  assert.deepEqual([requests[0].dark, requests[0].source, requests[0].busy, requests[0].folderError, requests[0].machinesNote, requests[0].folders], [true, 'this-mac', false, '', '', null])
  assert.deepEqual([requests[0].chosen, requests[0].picking], [null, false])
  assert.deepEqual(requests[0].machines.map((machine) => [machine.id, machine.name, machine.detail, machine.state, machine.actionLabel, machine.machine]), [
    ['host:mini', 'mini', 'devrunner@workstation-mini.local', 'added', '', 'mini'],
    ['host:studio', 'studio', 'dev@studio.local', 'available', 'Add', ''],
    ['host:jump', 'jump', 'also bastion', 'available', 'Add', ''],
  ])
  send({ action: 'choose-local-folder' })
  assert.deepEqual(await choice, { kind: 'local' })
  assert.equal(hidden(), 1, 'the card is hidden, which also lets its callback go')
  // Nothing after the end is acted on.
  send({ action: 'cancel' })
  assert.equal(hidden(), 1)
})

test('a folder chosen in the picker stands on the card, and Create Project makes the project of it', async () => {
  const picked: Array<(path: string | null) => void> = []
  const { requests, choice, send, settle, hidden } = harness({ pickLocalFolder: () => new Promise((resolve) => { picked.push(resolve) }) })
  send({ action: 'choose-local-folder' })
  // Said at once, so the button does not look dead while the picker comes up.
  assert.equal(requests.at(-1)?.picking, true)
  // Pressed again while the picker is open: one picker. Nothing is made meanwhile either.
  send({ action: 'choose-local-folder' })
  send({ action: 'create-project', name: 'Notes' })
  assert.equal(picked.length, 1)
  assert.equal(hidden(), 0, 'the card stays behind the picker')

  // Cancelled: nothing is decided, and the card can be used again.
  picked[0](null)
  await settle()
  assert.deepEqual([requests.at(-1)?.picking, requests.at(-1)?.chosen, hidden()], [false, null, 0])
  send({ action: 'list-folders', machine: 'mini', path: '' })
  await settle()
  assert.equal(requests.at(-1)?.folders?.path, '/Users/devrunner')

  // A folder: it is shown on the card, and nothing is made until the person says so.
  send({ action: 'choose-local-folder' })
  picked[1]('/Users/me/code/app')
  await settle()
  assert.deepEqual(requests.at(-1)?.chosen, { machine: '', path: '/Users/me/code/app' })
  assert.equal(hidden(), 0)
  // Taken away, and chosen again.
  send({ action: 'clear-folder' })
  assert.equal(requests.at(-1)?.chosen, null)
  send({ action: 'choose-local-folder' })
  picked[2]('/Users/me/code/other')
  await settle()
  send({ action: 'create-project', name: 'My app' })
  assert.deepEqual(await choice, { kind: 'local', path: '/Users/me/code/other', name: 'My app' } satisfies AddProjectChoice)
  assert.equal(hidden(), 1)

  // Without a name the project is called what its folder is: that is the caller's to work out.
  const unnamed = harness({ pickLocalFolder: async () => '/Users/me/code/app' })
  unnamed.send({ action: 'choose-local-folder' })
  await unnamed.settle()
  unnamed.send({ action: 'create-project', name: '' })
  assert.deepEqual(await unnamed.choice, { kind: 'local', path: '/Users/me/code/app' })

  // The card closed while the picker was open (its window went away): the folder chosen after is not a project.
  const late = harness({ pickLocalFolder: () => new Promise((resolve) => { picked.push(resolve) }) })
  late.send({ action: 'choose-local-folder' })
  late.send({ action: 'cancel' })
  picked[3]('/Users/me/late')
  assert.deepEqual(await late.choice, { kind: 'cancel' })
  // A picker that fails is a picker that chose nothing.
  const broken = harness({ pickLocalFolder: async () => { throw new Error('no window') } })
  broken.send({ action: 'choose-local-folder' })
  await broken.settle()
  assert.deepEqual([broken.hidden(), broken.requests.at(-1)?.picking, broken.requests.at(-1)?.chosen], [0, false, null])
})

test('a project with a name and no folder is made in a new folder; with neither there is nothing to make', async () => {
  const { choice, send, hidden } = harness()
  send({ action: 'create-project', name: '' })
  assert.equal(hidden(), 0)
  send({ action: 'create-project', name: 'Notes' })
  assert.deepEqual(await choice, { kind: 'new', name: 'Notes' } satisfies AddProjectChoice)
  assert.equal(hidden(), 1)
})

test('the folder of a project that was only named is named after the project, with no date', () => {
  const root = mkdtempSync(join(tmpdir(), 'radius-new-project-'))
  try {
    const first = createFolderForNewProject('My Notes!', root)
    assert.equal(first, join(root, 'my-notes'))
    assert.ok(statSync(first).isDirectory())
    // The same name again is another project: it gets a folder of its own.
    assert.equal(basename(createFolderForNewProject('my notes', root)), 'my-notes-2')
    assert.equal(basename(createFolderForNewProject('My Notes', root)), 'my-notes-3')
    // A name with nothing a folder name is made of still gets a folder.
    assert.equal(basename(createFolderForNewProject('日本語', root)), 'project')
    assert.ok(existsSync(join(root, 'project')))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('each Mac is drawn as what it is: as it has said, and until then as its names suggest', () => {
  assert.deepEqual(['Mac mini', 'MacBook Pro', 'MacBook Air', 'Mac Studio', 'iMac', 'Mac Pro', 'Apple Virtual Machine 1', ''].map(computerKindIn), ['mini', 'laptop', 'laptop', 'studio', 'imac', 'pro', null, null])
  assert.deepEqual(['workstation-mini.local', 'workstation-studio.local', 'workstation-laptop', 'mini', 'studio-default', 'minimal-host', 'build-studios'].map(computerKindIn), ['mini', 'studio', 'laptop', 'mini', 'studio', null, null])
  assert.equal(guessComputerKind([null, 'xnu-gcp', undefined]), 'cloud')
  assert.equal(guessComputerKind([null, 'build-box', undefined]), 'desktop')
  assert.equal(guessComputerKind(['10.0.0.7', 'desk', 'Mac-mini-3']), 'mini')

  // Guessed from the names when nothing is known; a Mac that has said what it is wins over its name.
  const guessed = harness()
  assert.deepEqual(guessed.requests[0].machines.map((machine) => [machine.name, machine.kind]), [['mini', 'mini'], ['studio', 'studio'], ['jump', 'desktop']])
  assert.equal(guessed.requests[0].thisMacKind, 'laptop')
  let learned: (() => void) | null = null
  let said = false
  const told = harness({
    thisMacKind: () => (said ? 'studio' : null),
    machineKind: (machine) => (said && machine.name === 'mini' ? 'laptop' : null),
    learnComputerKinds: (machines, onLearned) => {
      assert.deepEqual(machines.map((machine) => machine.name), ['mini'])
      learned = onLearned
    },
  })
  assert.deepEqual([told.requests[0].thisMacKind, told.requests[0].machines[0].kind], ['laptop', 'mini'])
  // An answer arrives while the card is up: it is drawn again.
  said = true
  ;(learned as (() => void) | null)?.()
  assert.deepEqual([told.requests.at(-1)?.thisMacKind, told.requests.at(-1)?.machines[0].kind], ['studio', 'laptop'])
  // Asking that fails leaves the pictures as guessed, and the card up.
  const failing = harness({ thisMacKind: () => { throw new Error('no') }, machineKind: () => { throw new Error('no') }, learnComputerKinds: () => { throw new Error('no') } })
  assert.deepEqual([failing.requests[0].thisMacKind, failing.requests[0].machines[0].kind, failing.hidden()], ['laptop', 'mini', 0])
})

test('the folders on another Mac are read for the card, and only the last one asked for is shown', async () => {
  const answers: Array<{ path: string; answer: (names: string[] | string) => void }> = []
  const { requests, send, settle, hidden } = harness({
    listFolders: (_machine, path) => new Promise((resolve) => {
      answers.push({ path, answer: (result) => resolve(typeof result === 'string' ? { ok: false, message: result } : { ok: true, path: path || '/Users/devrunner', names: result }) })
    }),
  })
  // The home folder: nothing is known yet, and that is what the card is told.
  send({ action: 'list-folders', machine: 'mini', path: '' })
  assert.deepEqual(requests.at(-1)?.folders, { machine: 'mini', path: '', names: [], loading: true, error: '' })
  answers[0].answer(['code', 'Desktop'])
  await settle()
  assert.deepEqual(requests.at(-1)?.folders, { machine: 'mini', path: '/Users/devrunner', names: ['code', 'Desktop'], loading: false, error: '' })

  // Going somewhere else: what is shown stays until the answer, and a slower answer to an earlier question is dropped.
  send({ action: 'list-folders', machine: 'mini', path: '/Users/devrunner/code' })
  assert.deepEqual(requests.at(-1)?.folders, { machine: 'mini', path: '/Users/devrunner', names: ['code', 'Desktop'], loading: true, error: '' })
  send({ action: 'list-folders', machine: 'mini', path: '/Users/devrunner/Desktop' })
  answers[2].answer(['shots'])
  await settle()
  answers[1].answer(['app'])
  await settle()
  assert.deepEqual(requests.at(-1)?.folders, { machine: 'mini', path: '/Users/devrunner/Desktop', names: ['shots'], loading: false, error: '' })

  // A folder that is not there: said, with what was shown left as it was.
  send({ action: 'list-folders', machine: 'mini', path: '~/nope' })
  answers[3].answer('There is no folder ~/nope on mini that can be opened.')
  await settle()
  assert.deepEqual(requests.at(-1)?.folders, { machine: 'mini', path: '/Users/devrunner/Desktop', names: ['shots'], loading: false, error: 'There is no folder ~/nope on mini that can be opened.' })
  // Another Mac starts from nothing; a Mac that cannot be asked says so.
  send({ action: 'list-folders', machine: 'studio', path: '' })
  assert.deepEqual(requests.at(-1)?.folders, { machine: 'studio', path: '', names: [], loading: true, error: '' })
  assert.equal(hidden(), 0)

  const unreachable = harness({ listFolders: async () => { throw new Error('Could not reach mini: Operation timed out') } })
  unreachable.send({ action: 'list-folders', machine: 'mini', path: '' })
  await unreachable.settle()
  assert.deepEqual(unreachable.requests.at(-1)?.folders, { machine: 'mini', path: '', names: [], loading: false, error: 'Could not reach mini: Operation timed out' })
})

test('a folder that was read before is shown at once, and read again behind what is shown', async () => {
  const answers: Array<{ path: string; answer: (names: string[]) => void }> = []
  const { requests, send, settle } = harness({
    listFolders: (_machine, path) => new Promise((resolve) => {
      answers.push({ path, answer: (names) => resolve({ ok: true, path: path || '/Users/devrunner', names }) })
    }),
  })
  send({ action: 'list-folders', machine: 'mini', path: '' })
  answers[0].answer(['code', 'Desktop'])
  await settle()
  send({ action: 'list-folders', machine: 'mini', path: '/Users/devrunner/code' })
  answers[1].answer(['app'])
  await settle()

  // Back up: nothing to wait for. Known by the path it was asked for and by the path it was answered as.
  send({ action: 'list-folders', machine: 'mini', path: '/Users/devrunner' })
  assert.deepEqual(requests.at(-1)?.folders, { machine: 'mini', path: '/Users/devrunner', names: ['code', 'Desktop'], loading: false, error: '' })
  // It is read again all the same. Found as it was, nothing is drawn again.
  assert.equal(answers.length, 3)
  const drawn = requests.length
  answers[2].answer(['code', 'Desktop'])
  await settle()
  assert.equal(requests.length, drawn)

  // Found changed, it is drawn as it is now, and that is what is known from then on.
  send({ action: 'list-folders', machine: 'mini', path: '' })
  assert.equal(requests.at(-1)?.folders?.loading, false)
  answers[3].answer(['code', 'Desktop', 'new'])
  await settle()
  assert.deepEqual(requests.at(-1)?.folders?.names, ['code', 'Desktop', 'new'])
  send({ action: 'list-folders', machine: 'mini', path: '/Users/devrunner' })
  assert.deepEqual(requests.at(-1)?.folders?.names, ['code', 'Desktop', 'new'])
  // Another Mac's folders are another Mac's: nothing of mini's is shown for it.
  send({ action: 'list-folders', machine: 'studio', path: '/Users/devrunner' })
  assert.deepEqual(requests.at(-1)?.folders, { machine: 'studio', path: '', names: [], loading: true, error: '' })
})

test('cancelling, a window that went away, and a card that cannot be shown', async () => {
  const cancelled = harness()
  cancelled.send({ action: 'cancel' })
  assert.deepEqual(await cancelled.choice, { kind: 'cancel' })

  const gone = new AbortController()
  const choice = runAddProjectDialog({ show: () => true, update: () => true, hide: () => {} }, {
    listMachines: () => [], listSshHosts: () => [], addMachine: async () => failure({}), resolveFolder: async () => ({ ok: true, cwd: '/' }),
    listFolders: async () => ({ ok: true, path: '/', names: [] }),
    savedTargetFor: (target) => target, radiusCommand: () => 'radius', dark: () => false,
  }, gone.signal)
  gone.abort()
  assert.deepEqual(await choice, { kind: 'cancel' })

  // No room for the card: what there was before it, the folder picker.
  assert.deepEqual(await harness({}, { shows: false }).choice, { kind: 'local' })
})

test('the card opens on this Mac unless told otherwise', () => {
  assert.equal(harness().requests[0].source, 'this-mac')
  assert.equal(harness({ initialSource: () => 'other-mac' }).requests[0].source, 'other-mac')
})

test('no Macs and no hosts is said in the list', () => {
  const { requests } = harness({ listMachines: () => [], listSshHosts: () => { throw new Error('unreadable') } })
  assert.deepEqual(requests[0].machines, [])
  assert.match(requests[0].machinesNote, /ssh config lists no hosts/)
})

test('adding a host: working, then added under the same row', async () => {
  const { machines, added, row, send, answer, settle, timers } = harness()
  send({ action: 'add-machine', id: 'host:studio' })
  assert.deepEqual(added, [{ target: 'studio' }])
  assert.deepEqual([row('host:studio')?.state, row('host:studio')?.actionLabel], ['working', ''])
  // A second press while it is being added does nothing.
  send({ action: 'add-machine', id: 'host:studio' })
  assert.equal(added.length, 1)
  // An id the card was never given adds nothing.
  send({ action: 'add-machine', id: 'host:evil; rm -rf' })
  assert.equal(added.length, 1)

  const studio: RemoteMachine = { name: 'studio', target: 'studio', machineId: 'm_2', hostname: 'studio.local', user: 'dev', arch: 'arm64' }
  machines.push(studio)
  answer({ ok: true, machine: studio, alreadyAdded: false, installedVersion: null })
  await settle()
  assert.deepEqual([row('host:studio')?.state, row('host:studio')?.machine, row('host:studio')?.actionLabel], ['added', 'studio', ''])
  assert.equal(timers.length, 0, 'nothing to wait for')
})

test('what ssh needs a person for is the line to run in a terminal, and the list is watched until it is done there', async () => {
  const { machines, row, send, answer, settle, timers, requests, choice } = harness({ radiusCommand: () => "'/Applications/Radius.app/Contents/Resources/cli/radius'" })
  send({ action: 'add-machine', id: 'host:studio' })
  answer(failure({ kind: 'needs_login', message: 'studio wants a login typed by a person (a password, a passphrase or a code)', command: 'radius machine add studio' }))
  await settle()
  assert.deepEqual(
    [row('host:studio')?.state, row('host:studio')?.command, row('host:studio')?.actionLabel],
    ['needs-terminal', "'/Applications/Radius.app/Contents/Resources/cli/radius' machine add studio", 'Try Again'],
  )
  assert.match(row('host:studio')?.message ?? '', /typed by a person.*\. Run this in a terminal, then come back:$/)
  assert.deepEqual(timers.map((timer) => [timer.ms, timer.stopped]), [[ADD_PROJECT_POLL_MS, false]])

  // Nothing yet: the row stays as it is, and one watch is enough.
  const before = requests.length
  timers[0].callback()
  assert.equal(requests.length, before + 1)
  assert.equal(row('host:studio')?.state, 'needs-terminal')
  assert.equal(timers.length, 1)

  // The terminal finished: the Mac is in the list of machines, and the row says so without a press.
  machines.push({ name: 'studio', target: 'studio', machineId: 'm_2', hostname: 'studio.local', user: 'dev', arch: 'arm64' })
  timers[0].callback()
  assert.deepEqual([row('host:studio')?.state, row('host:studio')?.command, row('host:studio')?.machine], ['added', '', 'studio'])
  assert.equal(timers[0].stopped, true, 'nothing left to watch for')

  // Closing the card while a watch is on stops it.
  const waiting = harness()
  waiting.send({ action: 'add-machine', id: 'host:jump' })
  waiting.answer(failure({ kind: 'host_key_unknown', message: 'ssh has not met jump before', command: 'radius machine add jump' }))
  await waiting.settle()
  assert.equal(waiting.timers[0].stopped, false)
  waiting.send({ action: 'cancel' })
  assert.equal(waiting.timers[0].stopped, true)
  send({ action: 'cancel' })
  await choice
})

test('a Mac with no Radius is asked about with a button, and the next press installs it', async () => {
  const { added, row, send, answer, progress, settle, machines } = harness()
  send({ action: 'add-machine', id: 'host:studio' })
  answer(failure({ kind: 'radius_missing', message: 'Radius is not installed on studio', installable: true }))
  await settle()
  assert.deepEqual([row('host:studio')?.state, row('host:studio')?.actionLabel, row('host:studio')?.command], ['needs-install', 'Install Radius', ''])
  assert.match(row('host:studio')?.message ?? '', /^Radius is not installed on studio\. Installing it downloads about 320 MB there\.$/)

  send({ action: 'add-machine', id: 'host:studio' })
  assert.deepEqual(added.at(-1), { target: 'studio', install: true })
  assert.deepEqual([row('host:studio')?.state, row('host:studio')?.message], ['working', 'Installing Radius on studio…'])
  progress('studio now has Radius 0.1.102')
  assert.equal(row('host:studio')?.message, 'studio now has Radius 0.1.102.')
  const studio: RemoteMachine = { name: 'studio', target: 'studio', machineId: 'm_2', hostname: 'studio.local', user: 'dev', arch: 'arm64' }
  machines.push(studio)
  answer({ ok: true, machine: studio, alreadyAdded: false, installedVersion: '0.1.102' })
  await settle()
  assert.equal(row('host:studio')?.state, 'added')

  // One too old to pair with is the same question, worded as an update.
  assert.equal(statusForFailure(failure({ kind: 'incompatible', message: 'studio has a Radius too old to pair with', installable: true }), 'radius').actionLabel, 'Update Radius')
})

test('other failures say why, with the hint, and offer another try only where one could help', () => {
  const refused = statusForFailure(failure({ hint: 'Check that `ssh studio` connects.' }), 'radius')
  assert.deepEqual(refused, { state: 'failed', message: 'Cannot reach studio: Connection refused. Check that `ssh studio` connects.', command: '', actionLabel: 'Try Again' })
  for (const kind of ['is_this_machine', 'already_added', 'unsupported_platform'] as const) {
    assert.equal(statusForFailure(failure({ kind, message: 'studio is this Mac' }), 'radius').actionLabel, '', kind)
  }
  assert.equal(terminalCommand('radius machine add studio --install', "'/x y/radius'"), "'/x y/radius' machine add studio --install")
  assert.equal(terminalCommand('amika auth login', "'/x y/radius'"), 'amika auth login')
})

test('a typed destination gets a row of its own, also when ssh writes it another way', async () => {
  const { machines, added, row, send, answer, settle, requests } = harness()
  send({ action: 'add-target', target: 'me@desk.local:2222' })
  assert.deepEqual(added, [{ target: 'me@desk.local:2222' }])
  assert.deepEqual([row('target:me@desk.local:2222')?.name, row('target:me@desk.local:2222')?.state], ['me@desk.local:2222', 'working'])
  const desk: RemoteMachine = { name: 'desk', target: 'ssh://me@desk.local:2222', machineId: 'm_3', hostname: 'desk.local', user: 'me', arch: 'arm64' }
  machines.push(desk)
  answer({ ok: true, machine: desk, alreadyAdded: false, installedVersion: null })
  await settle()
  assert.deepEqual(
    [row('target:me@desk.local:2222')?.state, row('target:me@desk.local:2222')?.name, row('target:me@desk.local:2222')?.machine, row('target:me@desk.local:2222')?.detail],
    ['added', 'desk', 'desk', 'me@desk.local'],
  )
  assert.equal(requests.at(-1)?.machines.filter((machine) => machine.machine === 'desk').length, 1, 'listed once')

  // The same when it was a terminal that added it: the row is found by how the destination is saved,
  // so it stops waiting, and the list is no longer watched.
  const waiting = harness()
  waiting.send({ action: 'add-target', target: 'me@lab.local:2200' })
  waiting.answer(failure({ kind: 'needs_login', message: 'me@lab.local:2200 wants a login typed by a person', command: "radius machine add 'me@lab.local:2200'" }))
  await waiting.settle()
  assert.equal(waiting.row('target:me@lab.local:2200')?.state, 'needs-terminal')
  assert.equal(waiting.timers[0].stopped, false)
  waiting.machines.push({ name: 'lab', target: 'ssh://me@lab.local:2200', machineId: 'm_4', hostname: 'lab.local', user: 'me', arch: 'arm64' })
  waiting.timers[0].callback()
  assert.deepEqual([waiting.row('target:me@lab.local:2200')?.state, waiting.row('target:me@lab.local:2200')?.machine], ['added', 'lab'])
  assert.equal(waiting.requests.at(-1)?.machines.filter((machine) => machine.machine === 'lab').length, 1, 'listed once')
  assert.equal(waiting.timers[0].stopped, true)
  // A rule for saving that cannot read what was typed leaves it as typed.
  const unreadable = harness({ savedTargetFor: () => { throw new Error('unreadable') } })
  unreadable.send({ action: 'add-target', target: 'me@odd' })
  assert.equal(unreadable.row('target:me@odd')?.state, 'working')

  // Typing the name of a host that is already in the list uses that host's row.
  send({ action: 'add-target', target: 'studio' })
  assert.equal(row('host:studio')?.state, 'working')
  assert.equal(row('target:studio'), undefined)
})

test('a folder on another Mac is checked there before it stands on the card, and what is wrong with it is said', async () => {
  const { requests, choice, send, settle, hidden } = harness()
  send({ action: 'choose-remote-folder', machine: 'mini', folder: '~/missing' })
  assert.deepEqual([requests.at(-1)?.busy, requests.at(-1)?.folderError], [true, ''])
  // Pressed again while it is being checked: one check. Nothing is made or cleared meanwhile.
  send({ action: 'choose-remote-folder', machine: 'mini', folder: '~/missing' })
  send({ action: 'create-project', name: 'Notes' })
  send({ action: 'clear-folder' })
  await settle()
  assert.deepEqual([requests.at(-1)?.busy, requests.at(-1)?.folderError, requests.at(-1)?.chosen], [false, 'There is no folder /Users/devrunner/missing on mini.', null])
  assert.equal(hidden(), 0, 'the card stays for another try')

  // A folder that is there: shown on the card as it is really named, and made a project when asked.
  send({ action: 'choose-remote-folder', machine: 'mini', folder: '~/code/app' })
  await settle()
  assert.deepEqual([requests.at(-1)?.chosen, requests.at(-1)?.folderError, hidden()], [{ machine: 'mini', path: '/Users/devrunner/code/app' }, '', 0])
  send({ action: 'create-project', name: '' })
  assert.deepEqual(await choice, { kind: 'remote', host: 'mini', cwd: '/Users/devrunner/code/app' } satisfies AddProjectChoice)
  assert.equal(hidden(), 1)

  // No folder named: that Mac's home folder. A name goes with it. A Mac that cannot be asked says so.
  const home = harness()
  home.send({ action: 'choose-remote-folder', machine: 'mini', folder: '' })
  await home.settle()
  home.send({ action: 'create-project', name: 'Runner' })
  assert.deepEqual(await home.choice, { kind: 'remote', host: 'mini', cwd: '/Users/devrunner', name: 'Runner' })
  const unreachable = harness({ resolveFolder: async () => { throw new Error('Could not reach mini: Operation timed out') } })
  unreachable.send({ action: 'choose-remote-folder', machine: 'mini', folder: '' })
  await unreachable.settle()
  assert.equal(unreachable.requests.at(-1)?.folderError, 'Could not reach mini: Operation timed out')
})

test('what the card reports is read strictly: anything else is a cancel', () => {
  assert.deepEqual(parseAddProjectDialogEvent('{"action":"choose-local-folder"}'), { action: 'choose-local-folder' })
  assert.deepEqual(parseAddProjectDialogEvent('{"action":"add-machine","id":"host:studio"}'), { action: 'add-machine', id: 'host:studio' })
  assert.deepEqual(parseAddProjectDialogEvent('{"action":"add-target","target":" me@host "}'), { action: 'add-target', target: 'me@host' })
  assert.deepEqual(parseAddProjectDialogEvent('{"action":"choose-remote-folder","machine":"mini","folder":" ~/app "}'), { action: 'choose-remote-folder', machine: 'mini', folder: '~/app' })
  assert.deepEqual(parseAddProjectDialogEvent('{"action":"choose-remote-folder","folder":"~/app"}'), { action: 'cancel' })
  assert.deepEqual(parseAddProjectDialogEvent('{"action":"clear-folder"}'), { action: 'clear-folder' })
  assert.deepEqual(parseAddProjectDialogEvent('{"action":"create-project","name":"  My app  "}'), { action: 'create-project', name: 'My app' })
  assert.deepEqual(parseAddProjectDialogEvent('{"action":"create-project"}'), { action: 'create-project', name: '' })
  assert.deepEqual(parseAddProjectDialogEvent(JSON.stringify({ action: 'create-project', name: 'n'.repeat(500) })), { action: 'create-project', name: 'n'.repeat(200) })
  assert.deepEqual(parseAddProjectDialogEvent('{"action":"list-folders","machine":"mini","path":" /Users/dev "}'), { action: 'list-folders', machine: 'mini', path: '/Users/dev' })
  assert.deepEqual(parseAddProjectDialogEvent('{"action":"list-folders","machine":"mini"}'), { action: 'list-folders', machine: 'mini', path: '' })
  assert.deepEqual(parseAddProjectDialogEvent('{"action":"list-folders","path":"/"}'), { action: 'cancel' })
  assert.deepEqual(parseAddProjectDialogEvent('{"action":"choose-remote-folder","machine":"mini"}'), { action: 'choose-remote-folder', machine: 'mini', folder: '' })
  for (const bad of ['', 'null', '{"action":"add-machine"}', '{"action":"add-target","target":"  "}', '{"action":"choose-remote-folder","folder":"x"}', '{"action":"add-remote-project","machine":"mini"}', '{"action":"launch"}', 'not json']) {
    assert.deepEqual(parseAddProjectDialogEvent(bad), { action: 'cancel' }, bad)
  }
})
