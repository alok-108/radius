import assert from 'node:assert/strict'
import test from 'node:test'

import { buildTabContextMenuModel } from '../../src/main/features/tabs/tab-context-menu-model.ts'
import {
  normalizeProjectSettingsState,
} from '../../src/renderer/internal-pages/project-settings/project-settings-state.ts'
import { deriveProjectSettingsTabDisplayMetadata } from '../../src/renderer/features/tabs/lib/project-settings-tab-display-metadata.ts'
import {
  buildRadiusCoreProjectSettingsPageUrl,
  PROJECT_SETTINGS_SECTION_IDS,
} from '../../src/shared/internal-pages/urls.ts'

test('project section menu offers Settings as the open-project-settings action', () => {
  const model = buildTabContextMenuModel({ sectionId: 'project:/repo', screenX: 0, screenY: 0 })
  const settings = model.items.find(item => item.kind === 'action' && item.label === 'Settings')

  assert.equal(settings?.kind, 'action')
  assert.equal(settings?.kind === 'action' ? settings.action : undefined, 'open-project-settings')
  assert.equal(settings?.kind === 'action' ? settings.enabled : undefined, true)
})

test('project settings page exposes only environment, git, and scripts', () => {
  assert.deepEqual(PROJECT_SETTINGS_SECTION_IDS, ['environment', 'git', 'scripts'])
})

test('project settings tab uses a stable title, gear favicon, and project description', () => {
  const metadata = deriveProjectSettingsTabDisplayMetadata(
    buildRadiusCoreProjectSettingsPageUrl({
      projectPath: '/Users/alice/work/inspector-monorepo',
      projectLabel: 'inspector-monorepo',
    }),
    { faviconTheme: 'dark' },
  )

  assert.equal(metadata?.displayTitle, 'Project Settings')
  assert.equal(metadata?.hoverPreviewText, 'inspector-monorepo')
  assert.equal(metadata?.faviconTheme, 'dark')
  assert.match(metadata?.faviconOverride ?? '', /^data:image\/svg\+xml/)
  assert.match(decodeURIComponent(metadata?.faviconOverride ?? ''), /<circle cx="12" cy="12" r="3"/)
})

test('project settings state is project-scoped and rejects malformed rows', () => {
  assert.deepEqual(normalizeProjectSettingsState({
    environmentVariables: [
      { id: 'env-1', name: 'API_KEY', value: 'secret', secret: true },
      { id: '', name: 'INVALID', value: 'ignored' },
    ],
    envFiles: [{ id: 'file-1', path: '.env.local' }],
    actions: [{ id: 'action-1', label: 'Test', command: 'pnpm test' }],
    git: { baseBranch: 'main' },
    scripts: { setup: 'pnpm install', run: 'pnpm dev' },
  }), {
    environmentVariables: [{ id: 'env-1', name: 'API_KEY', value: 'secret', secret: true }],
    filesToCopy: ['.env.local'],
    git: {
      baseRef: 'main',
      deleteBranchOnArchive: false,
      pushAutoSetupRemote: true,
      remote: 'origin',
    },
    scripts: {
      archive: '',
      runScripts: [
        { id: 'action-1', name: 'Test', command: 'pnpm test' },
      ],
      setup: 'pnpm install',
    },
  })
})
