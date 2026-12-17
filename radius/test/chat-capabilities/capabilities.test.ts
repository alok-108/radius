import test from 'node:test'
import assert from 'node:assert/strict'

import {
  getBrowserShellRuntimeCapabilities,
  supportsVision,
} from '../../src/shared/chat/capabilities.ts'

test('browser-shell runtime capabilities are honest for current runtimes', () => {
  assert.deepEqual(getBrowserShellRuntimeCapabilities('pi'), {
    images: true,
    attachments: true,
    pdfs: true,
    mcp: false,
    skills: true,
    checkpoints: false,
  })
})

test('supportsVision mirrors the per-provider images capability', () => {
  assert.equal(supportsVision('pi'), true)
  assert.equal(supportsVision('pi', 'some-model-id'), true)
  assert.equal(supportsVision(null), false)
  assert.equal(supportsVision(undefined), false)
})
