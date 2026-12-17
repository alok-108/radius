import test from 'node:test'
import assert from 'node:assert/strict'

import '../helpers/electron.ts'
import { READ_ONLY_BROWSER_HARNESS_METHODS } from '../../src/main/features/browser-harness/operations/browser-harness-constants.ts'
import { DEFAULT_WINDOW_CAPTURE_MAX_PIXEL_WIDTH, parseWindowCaptureInput } from '../../src/main/features/browser-harness/operations/window-capture-input.ts'
import { makeHarnessContext } from './helpers/session-fakes.ts'

const { windowCapture } = await import('../../src/main/features/browser-harness/operations/window-capture.ts')
const { browserSessions } = await import('../../src/main/features/browser-harness/session/index.ts')

test('window capture width defaults to a judge-legible size and is clamped', () => {
  assert.deepEqual(parseWindowCaptureInput(undefined), { maxPixelWidth: DEFAULT_WINDOW_CAPTURE_MAX_PIXEL_WIDTH })
  assert.deepEqual(parseWindowCaptureInput({}), { maxPixelWidth: DEFAULT_WINDOW_CAPTURE_MAX_PIXEL_WIDTH })
  assert.deepEqual(parseWindowCaptureInput({ maxPixelWidth: '2000' }), { maxPixelWidth: DEFAULT_WINDOW_CAPTURE_MAX_PIXEL_WIDTH })
  assert.deepEqual(parseWindowCaptureInput({ maxPixelWidth: 1280.4 }), { maxPixelWidth: 1280 })
  assert.deepEqual(parseWindowCaptureInput({ maxPixelWidth: 10 }), { maxPixelWidth: 640 })
  assert.deepEqual(parseWindowCaptureInput({ maxPixelWidth: 100_000 }), { maxPixelWidth: 3840 })
})

test('window capture is a read-only harness RPC method that is refused outside eval runs before any session exists', async (t) => {
  assert.ok(READ_ONLY_BROWSER_HARNESS_METHODS.has('browser_window_capture'))

  const saved = process.env.INSPECTOR_AGENT_HARNESS
  t.after(() => {
    if (saved === undefined) delete process.env.INSPECTOR_AGENT_HARNESS
    else process.env.INSPECTOR_AGENT_HARNESS = saved
  })
  delete process.env.INSPECTOR_AGENT_HARNESS
  const context = makeHarnessContext({ conversationId: 'window-capture-outside-eval' })

  await assert.rejects(windowCapture(context, {}), /available only in eval harness runs/)
  assert.equal(browserSessions.peek(context), null)
})
