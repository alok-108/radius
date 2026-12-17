import assert from 'node:assert/strict'
import test from 'node:test'
import { buildClaudeOtherMacsRows, CLAUDE_OTHER_MACS_ROW_IDS } from '../../src/main/features/settings/claude-other-macs-snapshot'
import { arrangeNativeSettingsPanes } from '../../src/shared/settings/presentation'
import type { NativeSettingsPaneSnapshot, SettingsSectionId } from '../../src/shared/settings/types'
import { settingsRouterHarness } from './fixtures/settings-router-harness.ts'

const formatDate = (time: number) => `day ${time}`
const rowsFor = (options: Partial<Parameters<typeof buildClaudeOtherMacsRows>[0]> & { on?: boolean; lend?: boolean } = {}) => buildClaudeOtherMacsRows({
  preferences: { claudeCodeOtherMacs: options.on ?? true, claudeCodeLendSignIn: options.lend ?? false },
  signIn: options.signIn ?? { state: 'signed-out' },
  codexSignIn: options.codexSignIn ?? { state: 'signed-out' },
  macNames: options.macNames ?? ['mini'],
  formatDate,
})

test('with the switch off only the switch is shown, and it says how to add a Mac', () => {
  const rows = rowsFor({ on: false, macNames: [] })
  assert.deepEqual(rows.map(row => row.id), ['claude-other-macs-header', 'claude-other-macs'])
  assert.equal(rows[1].checkboxValue, false)
  assert.deepEqual(rows[1].actionPayload, { type: 'update-preference', key: 'claudeCodeOtherMacs', value: true })
  assert.match(rows[1].description ?? '', /radius machine add <ssh host>/)
  assert.match(rowsFor({ on: false, macNames: ['mini', 'studio'] })[1].description ?? '', /Your other Macs: mini, studio\./)
})

test('with the switch on the sign-in row offers the one action that fits its state', () => {
  const signInRow = (signIn: Parameters<typeof buildClaudeOtherMacsRows>[0]['signIn']) => rowsFor({ signIn })[2]
  assert.deepEqual(rowsFor().map(row => row.id), [...CLAUDE_OTHER_MACS_ROW_IDS])

  const signedOut = signInRow({ state: 'signed-out' })
  assert.equal(signedOut.buttonLabel, 'Sign In…')
  assert.deepEqual(signedOut.actionPayload, { type: 'claude-other-macs-sign-in', operation: 'sign-in' })

  const running = signInRow({ state: 'signing-in' })
  assert.equal(running.buttonLabel, 'Cancel')
  assert.equal(running.statusAccessory, 'loading')
  assert.deepEqual(running.actionPayload, { type: 'claude-other-macs-sign-in', operation: 'cancel' })

  // The moment the token is being written is shown without a button.
  const saving = signInRow({ state: 'saving' })
  assert.equal(saving.buttonLabel, undefined)
  assert.equal(saving.actionPayload, undefined)
  assert.equal(saving.statusAccessory, 'loading')

  const signedIn = signInRow({ state: 'signed-in', expiresAt: 7 })
  assert.equal(signedIn.description, 'Signed in until day 7.')
  assert.deepEqual(signedIn.actionPayload, { type: 'claude-other-macs-sign-in', operation: 'sign-out' })
  assert.equal(signInRow({ state: 'signed-in' }).description, 'Signed in.')

  const expired = signInRow({ state: 'expired', expiresAt: 3 })
  assert.equal(expired.description, 'The sign-in ended on day 3.')
  assert.deepEqual(expired.actionPayload, { type: 'claude-other-macs-sign-in', operation: 'sign-in' })

  const lend = rowsFor({ lend: true })[3]
  assert.equal(lend.checkboxValue, true)
  assert.deepEqual(lend.actionPayload, { type: 'update-preference', key: 'claudeCodeLendSignIn', value: false })
})

test('Codex has its own sign-in row for other Macs, and the switch names both agents', () => {
  assert.equal(rowsFor()[1].label, 'Let Claude Code and Codex work on my other Macs')
  const codexRow = (codexSignIn: Parameters<typeof buildClaudeOtherMacsRows>[0]['codexSignIn']) => rowsFor({ codexSignIn })[4]

  const signedOut = codexRow({ state: 'signed-out' })
  assert.equal(signedOut.id, 'codex-other-macs-sign-in')
  assert.equal(signedOut.label, 'Codex sign-in for other Macs')
  assert.equal(signedOut.buttonLabel, 'Sign In…')
  assert.match(signedOut.description ?? '', /with your ChatGPT account\. The sign-in stays on this Mac/)
  assert.deepEqual(signedOut.actionPayload, { type: 'codex-other-macs-sign-in', operation: 'sign-in' })

  const running = codexRow({ state: 'signing-in' })
  assert.equal(running.buttonLabel, 'Cancel')
  assert.equal(running.statusAccessory, 'loading')
  assert.deepEqual(running.actionPayload, { type: 'codex-other-macs-sign-in', operation: 'cancel' })

  const signedIn = codexRow({ state: 'signed-in' })
  assert.equal(signedIn.buttonLabel, 'Sign Out')
  assert.deepEqual(signedIn.actionPayload, { type: 'codex-other-macs-sign-in', operation: 'sign-out' })

  // Hidden with the switch off, like the Claude sign-in.
  assert.equal(rowsFor({ on: false }).some(row => row.id === 'codex-other-macs-sign-in'), false)
})

test('the rows sit under their own header at the end of the AI page', () => {
  const pane = (id: SettingsSectionId, rows: NativeSettingsPaneSnapshot['rows']): NativeSettingsPaneSnapshot => ({
    id, label: id, title: id, toolbarLabel: id, toolbarIcon: 'gearshape', kind: 'rows', rows,
  })
  const otherMacs = rowsFor({ signIn: { state: 'signed-in', expiresAt: 7 } })
  const panes = {
    account: pane('account', []), tabs: pane('tabs', []), privacy: pane('privacy', []), about: pane('about', []),
    chat: pane('chat', []),
    advanced: pane('advanced', [
      { id: 'radius-config', label: 'Open config.toml' },
      { id: 'advanced-chat-header', label: 'Chat', kind: 'section-header' },
      { id: 'completion-sound', label: 'Agent Completion Sound' },
      ...otherMacs,
    ]),
  } as Record<SettingsSectionId, NativeSettingsPaneSnapshot>
  arrangeNativeSettingsPanes(panes)
  assert.deepEqual(panes.chat.rows!.map(row => row.id), ['ai-preferences-header', 'completion-sound', ...CLAUDE_OTHER_MACS_ROW_IDS])
  assert.deepEqual(panes.advanced.rows!.map(row => row.id), ['radius-config'])
  // Moved, not copied: the buttons keep the exact action objects.
  assert.ok(panes.chat.rows!.includes(otherMacs[2]))
})

test('closing Settings cancels a sign-in left open in the browser, like the other sign-ins there', async t => {
  const cancelled: string[] = []
  const h = settingsRouterHarness(t, {
    claudeOtherMacsSignIn: () => ({ cancel: () => { cancelled.push('claude') } }),
    codexOtherMacsSignIn: () => ({ cancel: () => { cancelled.push('codex') } }),
  })
  await h.open()
  assert.deepEqual(cancelled, [])
  h.nativeClose()
  assert.deepEqual(cancelled, ['claude', 'codex'])
})

test('Cloud Macs rows render under their own header and move onto the AI page', () => {
  const rows = buildClaudeOtherMacsRows({
    preferences: { claudeCodeOtherMacs: true, claudeCodeLendSignIn: false },
    signIn: { state: 'signed-out' },
    codexSignIn: { state: 'signed-out' },
    macNames: ['mini'],
    cloudMacsEnabled: true,
    cloudMacs: [
      {
        id: 'vm_0123456789abcdef01234567',
        name: 'Cloud Mac',
        state: 'running',
        identityTier: 'agent_only',
        gceZone: 'us-central1-b',
        createdAt: 1,
        lastActiveAt: 2,
      },
    ],
    formatDate,
  })
  const pane = (id: SettingsSectionId, paneRows: NativeSettingsPaneSnapshot['rows']): NativeSettingsPaneSnapshot => ({
    id, label: id, title: id, toolbarLabel: id, toolbarIcon: 'gearshape', kind: 'rows', rows: paneRows,
  })
  const panes = {
    account: pane('account', []), tabs: pane('tabs', []), privacy: pane('privacy', []), about: pane('about', []),
    chat: pane('chat', []),
    advanced: pane('advanced', [{ id: 'radius-config', label: 'Open config.toml' }, ...rows]),
  } as Record<SettingsSectionId, NativeSettingsPaneSnapshot>
  arrangeNativeSettingsPanes(panes)
  const chatRowIds = panes.chat.rows!.map(r => r.id)
  assert.ok(chatRowIds.includes('cloud-macs-header'))
  assert.ok(chatRowIds.includes('cloud-mac-vm_0123456789abcdef01234567'))
  assert.ok(chatRowIds.includes('cloud-mac-create'))
  assert.deepEqual(panes.advanced.rows!.map(r => r.id), ['radius-config'])
})

test('Settings redraws when the browser part of a sign-in ends, so a stale Cancel is not left on screen', async t => {
  let browserPartEnded = () => {}
  const h = settingsRouterHarness(t, {
    claudeOtherMacsSignIn: () => ({
      cancel: () => {},
      // The sign-in is still saving: it has not finished.
      signIn: ({ onSaving }: { onSaving: () => void }) => { browserPartEnded = onSaving; return new Promise(() => {}) },
    }),
  })
  await h.open()
  await h.act({ type: 'claude-other-macs-sign-in', operation: 'sign-in' })
  await h.fire()
  h.builds.length = 0; h.updates.length = 0

  browserPartEnded()
  await h.fire()
  assert.equal(h.builds[0].mode, 'cached', 'the redraw does not wait for a harness sign-in check')
  assert.equal(h.updates.length >= 1, true)
})
