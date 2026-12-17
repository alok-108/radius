import test from 'node:test'
import assert from 'node:assert/strict'

import {
  isExplicitPiBrowserHarnessTask,
  isPiBrowserHarnessChatTarget,
} from '../../src/renderer/features/chat/lib/pi-browser-harness-surface-preflight.ts'

test('Pi browser harness detects chat-page targets without preparing navigation on send', () => {
  assert.equal(
    isPiBrowserHarnessChatTarget({
      provider: 'pi',
      currentBrowserTab: {
        tabId: '7',
        title: 'Chat',
        url: 'radius://chat/?id=chat%3Aabc',
      },
    }),
    true,
  )
  assert.equal(
    isPiBrowserHarnessChatTarget({
      provider: 'pi',
      currentBrowserTab: {
        tabId: '7',
        title: 'Chat',
        url: 'radius://chat/?id=chat%3Aabc',
      },
    }),
    true,
  )
  assert.equal(
    isPiBrowserHarnessChatTarget({
      provider: 'codex',
      currentBrowserTab: {
        tabId: '7',
        title: 'Chat',
        url: 'radius://chat/?id=chat%3Aabc',
      },
    }),
    false,
  )
  assert.equal(
    isPiBrowserHarnessChatTarget({
      provider: 'pi',
      currentBrowserTab: {
        tabId: '7',
        title: 'Example',
        url: 'https://example.com/',
      },
    }),
    false,
  )
})

test('explicit Pi browser harness task detection is narrow enough for project chats', () => {
  assert.equal(isExplicitPiBrowserHarnessTask('Use browser_run to inspect the active tab'), true)
  assert.equal(isExplicitPiBrowserHarnessTask('Call browser_navigate to open https://example.com'), true)
  assert.equal(isExplicitPiBrowserHarnessTask('Open Degree Works and check the audit'), true)
  assert.equal(isExplicitPiBrowserHarnessTask('Refactor the chat surface component'), false)
})
