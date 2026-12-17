import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'

import { runAddProjectDialog } from '@main/features/workspaces/add-project-dialog.ts'
import { matchRemoteHost } from '@main/lib/remote-macs/host.ts'
import {
  ensureRemoteProjectFolder,
  remoteProjectLabel,
  remoteProjectOf,
  remoteProjectPath,
} from '@main/lib/remote-macs/remote-project.ts'
import {
  computerKindIn,
  guessComputerKind,
  type AddProjectDialogEvent,
  type AddProjectDialogRequest,
} from '@shared/workspaces/add-project.ts'

describe('Add Project dialog Cloud Macs integration and clean naming', () => {
  it('classifies Cloud Mac and xnu host names as cloud kind', () => {
    assert.equal(computerKindIn('Cloud Mac'), 'cloud')
    assert.equal(computerKindIn('Cloud Mac 2'), 'cloud')
    assert.equal(computerKindIn('xnulinux'), 'cloud')
    assert.equal(computerKindIn('xnu'), 'cloud')
    assert.equal(guessComputerKind(['office-studio']), 'studio')
    assert.equal(guessComputerKind(['workstation-default']), 'desktop')
    assert.equal(guessComputerKind(['mini']), 'mini')
  })

  it('round-trips remote project folders on Cloud Mac names safely and blocks path escapes', () => {
    const radiusHome = mkdtempSync(path.join(tmpdir(), 'radius-remote-proj-'))
    try {
      const env = { RADIUS_HOME: radiusHome }
      for (const host of ['Cloud Mac', 'Cloud Mac 2', 'Cloud Mac (4a9c)', 'workstation-default', 'build..mac', 'vm_0123456789abcdef01234a9c']) {
        const project = { host, cwd: '/Users/xnu/work/inspector' }
        const folder = ensureRemoteProjectFolder(project, env)
        assert.equal(remoteProjectPath(project, env), folder)
        assert.deepEqual(remoteProjectOf(folder, env), project)
        assert.equal(remoteProjectLabel(project), `inspector (${host})`)
      }

      for (const badHost of ['', ' ', '.', '..', '../evil', 'a/b', 'a\\b', '.hidden', 'Cloud Mac ', ' Cloud Mac']) {
        assert.throws(() => remoteProjectPath({ host: badHost, cwd: '/Users/xnu' }, env))
      }

      // Immutable saved names (`Cloud Mac (4a9c)`), VM IDs, and clean UI `displayName` all resolve cleanly
      const hosts = [
        { name: 'Cloud Mac (4a9c)', displayName: 'Cloud Mac', target: 'cloud:vm_0123456789abcdef01234a9c', cloudVmId: 'vm_0123456789abcdef01234a9c' },
        { name: 'Cloud Mac 2 (ef56)', displayName: 'Cloud Mac 2', target: 'cloud:vm_0123456789abcdef0123ef56', cloudVmId: 'vm_0123456789abcdef0123ef56' },
      ]
      assert.equal(matchRemoteHost(hosts, 'Cloud Mac')?.cloudVmId, 'vm_0123456789abcdef01234a9c')
      assert.equal(matchRemoteHost(hosts, 'Cloud Mac (4a9c)')?.cloudVmId, 'vm_0123456789abcdef01234a9c')
      assert.equal(matchRemoteHost(hosts, 'vm_0123456789abcdef0123ef56')?.displayName, 'Cloud Mac 2')
    } finally {
      rmSync(radiusHome, { recursive: true, force: true })
    }
  })

  it('shows Cloud Macs with cloud kind in Add Project dialog and resolves chosen Cloud Mac folder', async () => {
    let latestRequest: AddProjectDialogRequest | null = null
    let emitEvent: ((event: AddProjectDialogEvent) => void) | undefined

    const dialogPromise = runAddProjectDialog(
      {
        show: (req, onEvent) => {
          latestRequest = req
          emitEvent = onEvent
          return true
        },
        update: (req) => {
          latestRequest = req
          return true
        },
        hide: () => {},
      },
      {
        listMachines: () => [
          {
            name: 'Cloud Mac',
            target: 'cloud:vm_aaaaaaaaaaaaaaaaaaaaaaaa',
            machineId: 'vm_aaaaaaaaaaaaaaaaaaaaaaaa',
            hostname: 'Radius Cloud Mac',
            user: '',
            arch: 'arm64',
            osVersion: '',
            cliVersion: '',
            appVersion: null,
            addedAt: '',
            lastSeenAt: '',
          },
        ],
        listSshHosts: () => [],
        addMachine: async () => { throw new Error('unused') },
        machineKind: (m) => (m.target.startsWith('cloud:') ? 'cloud' : null),
        listFolders: async (_machine, folderPath) => ({
          ok: true,
          path: folderPath || '/Users/xnu',
          names: ['work', 'Desktop'],
        }),
        resolveFolder: async (_machine, folder) => ({ ok: true, cwd: folder }),
        savedTargetFor: (t) => t,
        radiusCommand: () => 'radius',
        dark: () => false,
      },
    )

    assert.ok(latestRequest)
    assert.ok(emitEvent)
    const dispatch = emitEvent as (event: AddProjectDialogEvent) => void
    const cloudRow = (latestRequest as AddProjectDialogRequest).machines.find((m) => m.name === 'Cloud Mac')
    assert.equal(cloudRow?.kind, 'cloud')
    assert.equal(cloudRow?.state, 'added')

    dispatch({ action: 'list-folders', machine: 'Cloud Mac', path: '' })
    await new Promise((r) => setTimeout(r, 10))
    assert.deepEqual((latestRequest as AddProjectDialogRequest).folders, {
      machine: 'Cloud Mac',
      path: '/Users/xnu',
      names: ['work', 'Desktop'],
      loading: false,
      error: '',
    })

    dispatch({ action: 'choose-remote-folder', machine: 'Cloud Mac', folder: '/Users/xnu/work' })
    await new Promise((r) => setTimeout(r, 10))
    dispatch({ action: 'create-project', name: '' })

    const choice = await dialogPromise
    assert.deepEqual(choice, { kind: 'remote', host: 'Cloud Mac', cwd: '/Users/xnu/work' })
  })
})
