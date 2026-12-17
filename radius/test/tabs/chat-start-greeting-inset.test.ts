import assert from 'node:assert/strict'
import test from 'node:test'

import { getStartGreetingBottomInsetPx, syncChatInputFrameGeometry } from '../../src/renderer/features/chat/components/chat-input-backing-geometry.ts'

test('the start greeting is centered above the composer, not above the default-browser suggestion', () => {
  // Same composer stack with and without the 40px row and its 12px gap.
  const withoutSuggestion = getStartGreetingBottomInsetPx(182, 0)
  const withSuggestion = getStartGreetingBottomInsetPx(182 + 52, 52)
  assert.equal(withSuggestion, withoutSuggestion)
  assert.equal(getStartGreetingBottomInsetPx(181.2, 0), 182)
  assert.equal(getStartGreetingBottomInsetPx(40, 52), 0)
  assert.equal(getStartGreetingBottomInsetPx(182, -5), 182)
})

test('one frame measurement supplies the backing, greeting and transcript insets before any style writes', () => {
  const values = new Map<string, string>()
  let reads = 0
  const surface = { style: { setProperty: (key: string, value: string) => values.set(key, value) } }
  const frame = {
    getBoundingClientRect() {
      assert.equal(values.size, 0)
      reads++
      return { height: 130.2, bottom: 700 }
    },
    querySelector(selector: string) {
      assert.equal(values.size, 0)
      if (selector === '[data-chat-input-shell-anchor]') {
        return { getBoundingClientRect: () => ({ bottom: 683.5 }) }
      }
      return null
    },
  }
  syncChatInputFrameGeometry(surface as unknown as HTMLElement, frame as unknown as HTMLElement, 40)
  assert.equal(reads, 1)
  assert.deepEqual(Object.fromEntries(values), {
    '--chat-input-frame-height': '131px',
    '--chat-start-greeting-bottom-inset': '131px',
    '--chat-input-backing-bottom-extension': '17px',
    '--chat-transcript-bottom-inset': '187px',
  })
})
