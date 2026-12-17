import assert from 'node:assert/strict'
import test from 'node:test'
import type { BrowserWindow } from 'electron'

import '../helpers/electron.ts'

const { showWorktreeFailureDialog, showWorktreePreparationFailureDialog } =
  await import('../../src/main/features/worktrees/worktree-failure-dialog.ts')
type WorktreeFailureDialogDeps = import('../../src/main/features/worktrees/worktree-failure-dialog.ts').WorktreeFailureDialogDeps
type FailureRequest = Parameters<typeof showWorktreeFailureDialog>[1]

function presenter(options: { nativeDecision?: string; nativeThrows?: boolean; nativeAvailable?: boolean; fallback?: number[] } = {}) {
  const payloads: Record<string, unknown>[] = []
  const copies: string[] = []
  const fallbackPayloads: Record<string, unknown>[] = []
  const fallbacks = [...(options.fallback ?? [])]
  let resolveNative: ((value: string) => void) | undefined
  const native = {
    isAvailable: () => options.nativeAvailable !== false,
    showWorktreeDeleteDialogWithShowFailure: async (_id: string, _handle: Buffer, payload: Record<string, unknown>) => {
      payloads.push(payload)
      if (options.nativeThrows) throw new Error('native unavailable')
      if (options.nativeDecision) return options.nativeDecision
      return new Promise<string>((resolve) => { resolveNative = resolve })
    },
  }
  const deps = {
    nativeTheme: { shouldUseDarkColors: true },
    clipboard: { writeText: (value: string) => copies.push(value) },
    dialog: { showMessageBox: async (parentOrOptions: unknown, payload?: Record<string, unknown>) => {
      fallbackPayloads.push(payload ?? parentOrOptions as Record<string, unknown>)
      return { response: fallbacks.shift() ?? 3 }
    } },
    getNativeWorktreeDeleteDialogBridge: () => native,
  } as unknown as WorktreeFailureDialogDeps
  return {
    show: (window: unknown, failure: FailureRequest) => showWorktreeFailureDialog(window as BrowserWindow, failure, deps),
    showBefore: (window: unknown, error: string) => showWorktreePreparationFailureDialog(window as BrowserWindow | undefined, error, deps),
    payloads, copies, fallbackPayloads, resolve: (value: string) => resolveNative!(value),
  }
}

const parent = { id: 7, isDestroyed: () => false, getNativeWindowHandle: () => Buffer.alloc(8) }
const request = { label: 'Project_2', error: 'fatal: failed\n<plain text>' }

test('before-tab failure uses the shared native error style with only acknowledgment', async () => {
  for (const nativeDecision of ['accept', 'dismiss']) {
    const harness = presenter({ nativeDecision })
    await harness.showBefore(parent, request.error)
    const payload = harness.payloads[0]
    assert.equal(payload.title, 'Couldn’t create worktree')
    assert.equal(payload.dialogStyle, 'settings-modal')
    assert.equal(payload.presentationScope, 'window')
    assert.equal(payload.technicalDetails, request.error)
    assert.equal(payload.technicalDetailsInitiallyExpanded, true)
    assert.equal(payload.technicalDetailsCopyLabel, 'Copy error')
    assert.equal(payload.primaryLabel, 'OK')
    assert.equal(payload.secondaryLabel, undefined)
    assert.equal(payload.cancelLabel, undefined)
    assert.equal(payload.acceptsReturnKey, true)
    assert.equal(payload.trapsFocus, true)
    assert.equal(payload.dismissesOnOutsideClick, false)
    assert.equal(harness.fallbackPayloads.length, 0)
  }
})

test('before-tab native show failures preserve the error and repeatable copy in the OS fallback', async () => {
  for (const options of [{ nativeDecision: 'show-failed' }, { nativeThrows: true }, { nativeAvailable: false }]) {
    const harness = presenter({ ...options, fallback: [1, 1, 0] })
    await harness.showBefore(parent, request.error)
    assert.deepEqual(harness.copies, [request.error, request.error])
    assert.deepEqual(harness.fallbackPayloads[0].buttons, ['OK', 'Copy error'])
    assert.equal(harness.fallbackPayloads[0].cancelId, 0)
    assert.ok(String(harness.fallbackPayloads[0].detail).includes(request.error))
  }
})

test('before-tab failure handles no parent, empty errors, and closed windows', async () => {
  const harness = presenter({ nativeDecision: 'accept' })
  await harness.showBefore(undefined, '')
  assert.equal(harness.payloads.length, 0)
  assert.ok(String(harness.fallbackPayloads[0].detail).includes('Radius could not create this worktree.'))
  await harness.showBefore({ ...parent, isDestroyed: () => true }, request.error)
  assert.equal(harness.fallbackPayloads.length, 1)
})

test('native failure dialog maps actions and uses the shared native style', async () => {
  for (const [nativeDecision, action] of [['accept', 'close-group'], ['secondary', 'retry'], ['cancel', 'dismiss'], ['dismiss', 'dismiss']]) {
    const harness = presenter({ nativeDecision })
    assert.equal(await harness.show(parent, request), action)
    assert.equal(harness.payloads[0].dialogStyle, 'settings-modal')
    assert.equal(harness.payloads[0].appearance, 'dark')
    assert.equal(harness.payloads[0].technicalDetails, request.error)
    assert.equal(harness.payloads[0].technicalDetailsInitiallyExpanded, true)
    assert.equal(harness.payloads[0].primaryLabel, 'Close tab group')
    assert.equal(harness.payloads[0].secondaryLabel, 'Try again')
    assert.equal(harness.payloads[0].cancelLabel, undefined)
  }
})

test('overlapping pages never consume another page’s dialog action', async () => {
  const harness = presenter()
  const first = harness.show(parent, request)
  assert.equal(await harness.show(parent, { label: 'Other worktree', error: 'other failure' }), 'dismiss')
  assert.equal(harness.payloads.length, 1)
  harness.resolve('secondary')
  assert.equal(await first, 'retry')
  const reopened = harness.show(parent, request)
  assert.equal(harness.payloads.length, 2)
  harness.resolve('cancel')
  assert.equal(await reopened, 'dismiss')
})

test('native show failure falls back to an OS popup, copies without closing, and maps retry', async () => {
  for (const options of [{ nativeDecision: 'show-failed' }, { nativeThrows: true }]) {
    const harness = presenter({ ...options, fallback: [2, 1] })
    assert.equal(await harness.show(parent, request), 'retry')
    assert.deepEqual(harness.copies, [request.error])
  }
})

test('destroyed windows never open a failure dialog', async () => {
  const harness = presenter()
  assert.equal(await harness.show({ ...parent, isDestroyed: () => true }, request), 'dismiss')
  assert.equal(harness.payloads.length, 0)
})

test('OS fallback keeps close primary and cancellation non-destructive', async () => {
  for (const [response, action] of [[0, 'close-group'], [1, 'retry'], [3, 'dismiss']] as const) {
    const harness = presenter({ nativeDecision: 'show-failed', fallback: [response] })
    assert.equal(await harness.show(parent, request), action)
    assert.deepEqual(harness.fallbackPayloads[0].buttons, ['Close tab group', 'Try again', 'Copy error', 'Dismiss'])
    assert.equal(harness.fallbackPayloads[0].defaultId, 0)
    assert.equal(harness.fallbackPayloads[0].cancelId, 3)
  }
})
