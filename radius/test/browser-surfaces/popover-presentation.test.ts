import assert from 'node:assert/strict'
import test from 'node:test'

import '../helpers/electron.ts'
import type { NativePasswordSavePromptBridge } from '../../src/main/features/passwords/native-password-save-prompt-bridge'
import type { PasswordSavePromptShowRequest } from '../../src/shared/password-save-prompt/contracts'

const { getNativePasswordSavePromptBridge } = await import('../../src/main/features/passwords/native-password-save-prompt-bridge.ts')

function passwordBridge(module: unknown): NativePasswordSavePromptBridge {
  return getNativePasswordSavePromptBridge({
    loadNativeModule: <T>(addon: string, filename: string) => {
      // Restyling the password card must not change its native lifecycle API.
      assert.equal(addon, 'macos-password-save-prompt')
      assert.equal(filename, 'password_save_prompt_bridge.node')
      return module as T | null
    },
  })
}

function request(isUpdate: boolean): PasswordSavePromptShowRequest {
  return {
    promptId: 'popover-preview', origin: 'https://example.invalid', host: 'example.invalid',
    username: 'preview-only', isUpdate, appearance: 'dark',
    overlayRect: { x: 20, y: 40, width: 800, height: 600 },
  }
}

test('save and update password cards retain their dedicated presenter and result mapping', async () => {
  for (const isUpdate of [false, true]) {
    for (const decision of ['save', 'decline', 'never', 'dismiss', 'unknown']) {
      const payload = request(isUpdate)
      const handle = Buffer.alloc(8)
      const bridge = passwordBridge({
        showPasswordSavePrompt: (id: string, sourceHandle: Buffer, json: string, onResolve: (value: string) => void) => {
          assert.equal(id, payload.promptId)
          assert.equal(sourceHandle, handle)
          assert.deepEqual(JSON.parse(json), payload)
          onResolve(decision)
          return true
        },
        hidePasswordSavePrompt: (id: string) => { assert.equal(id, payload.promptId); return true },
      })
      assert.equal(bridge.isAvailable(), true)
      assert.equal(await bridge.showPasswordSavePrompt(payload.promptId, handle, payload), decision === 'unknown' ? 'dismiss' : decision)
      assert.equal(bridge.hidePasswordSavePrompt(payload.promptId), true)
    }
  }
})

test('unavailable or failed password cards preserve dismissal semantics', async () => {
  const payload = request(false)
  const unavailable = passwordBridge(null)
  assert.equal(unavailable.isAvailable(), false)
  assert.equal(await unavailable.showPasswordSavePrompt(payload.promptId, Buffer.alloc(8), payload), 'dismiss')
  assert.equal(unavailable.hidePasswordSavePrompt(payload.promptId), false)
  const failed = passwordBridge({ showPasswordSavePrompt: () => false })
  assert.equal(await failed.showPasswordSavePrompt(payload.promptId, Buffer.alloc(8), payload), 'dismiss')
})
