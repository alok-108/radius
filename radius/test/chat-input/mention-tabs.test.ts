import { toChatPageCommand } from '../../src/renderer/features/tabs/hooks/chat-page-command.ts'
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildAllTabsMentionContent,
  buildBrowserTabMentionContent,
  filterBrowserShellMentionTabs,
  type BrowserShellMentionTab,
} from '../../src/renderer/features/chat/input/browser-shell-mention-tabs.ts'
import { extractMentionContextsFromJSON } from '../../src/renderer/features/chat/input/browser-shell-mention-context.ts'

const SAMPLE_TABS: BrowserShellMentionTab[] = [
  {
    tabId: 1,
    title: 'GitHub - microsoft/typescript',
    url: 'https://github.com/microsoft/typescript',
    favicon: 'https://github.githubassets.com/favicon.ico',
    active: true,
  },
  {
    tabId: 2,
    title: 'TipTap docs',
    url: 'https://tiptap.dev/docs',
    favicon: undefined,
    active: false,
  },
]

test('filterBrowserShellMentionTabs matches title and url substrings (case-insensitive)', () => {
  assert.equal(filterBrowserShellMentionTabs(SAMPLE_TABS, '').length, SAMPLE_TABS.length)
  assert.deepEqual(
    filterBrowserShellMentionTabs(SAMPLE_TABS, 'tiptap').map((tab) => tab.tabId),
    [2],
  )
  assert.deepEqual(
    filterBrowserShellMentionTabs(SAMPLE_TABS, 'GITHUB.COM').map((tab) => tab.tabId),
    [1],
  )
  assert.equal(filterBrowserShellMentionTabs(SAMPLE_TABS, 'no-match').length, 0)
})

test('buildBrowserTabMentionContent produces a TipTap mention payload with favicon and url', () => {
  const payload = buildBrowserTabMentionContent(SAMPLE_TABS[0])
  assert.deepEqual(payload, {
    type: 'mention',
    attrs: {
      id: 'tab:1',
      tabId: 'tab:1',
      kind: 'browser-tab',
      label: 'GitHub - microsoft/typescript',
      path: 'browser-tab',
      url: 'https://github.com/microsoft/typescript',
      favicon: 'https://github.githubassets.com/favicon.ico',
    },
  })
})

test('buildBrowserTabMentionContent falls back to url then synthetic label when title is empty', () => {
  const noTitle = buildBrowserTabMentionContent({
    tabId: 7,
    title: '',
    url: 'https://example.com/page',
    favicon: undefined,
    active: false,
  })
  assert.equal(noTitle.attrs.label, 'https://example.com/page')

  const noTitleNoUrl = buildBrowserTabMentionContent({
    tabId: 9,
    title: '',
    url: '',
    favicon: undefined,
    active: false,
  })
  assert.equal(noTitleNoUrl.attrs.label, 'Tab 9')
})

test('extractMentionContextsFromJSON keeps browser-tab mentions and tags with kind', () => {
  const contexts = extractMentionContextsFromJSON({
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          {
            type: 'mention',
            attrs: {
              id: 'tab:1',
              tabId: 'tab:1',
              kind: 'browser-tab',
              label: 'GitHub - microsoft/typescript',
              path: 'browser-tab',
              url: 'https://github.com/microsoft/typescript',
              favicon: 'https://github.githubassets.com/favicon.ico',
            },
          },
          {
            type: 'mention',
            attrs: {
              id: 'visual-debug',
              label: '/visual-debug',
              path: 'skill',
              commandId: 'visual-debug',
            },
          },
        ],
      },
    ],
  })

  assert.equal(contexts.length, 2)
  const tabMention = contexts.find((c) => c.path === 'browser-tab')
  assert.ok(tabMention)
  assert.equal(tabMention.kind, 'browser-tab')
  assert.equal(tabMention.tabId, 'tab:1')
  assert.equal(tabMention.url, 'https://github.com/microsoft/typescript')
  const skillMention = contexts.find((c) => c.path === 'skill')
  assert.ok(skillMention)
  assert.equal(skillMention.kind, 'skill')
})

test('extractMentionContextsFromJSON preserves absolute file mention paths', () => {
  const contexts = extractMentionContextsFromJSON({
    type: 'doc',
    content: [{
      type: 'paragraph',
      content: [{
        type: 'mention',
        attrs: {
          id: '/workspace/src/send.ts',
          label: 'send.ts',
          path: '/workspace/src/send.ts',
          kind: 'file',
        },
      }],
    }],
  })

  assert.deepEqual(contexts, [{
    path: '/workspace/src/send.ts',
    kind: 'file',
    id: '/workspace/src/send.ts',
    label: 'send.ts',
    startLine: undefined,
    endLine: undefined,
    commandId: undefined,
    url: undefined,
    favicon: undefined,
    tabContexts: undefined,
    tabId: undefined,
    embeddedTabIds: undefined,
  }])
})

test('extractMentionContextsFromJSON prefers explicit tabId and kind metadata when present', () => {
  const contexts = extractMentionContextsFromJSON({
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          {
            type: 'mention',
            attrs: {
              id: 'legacy-id',
              tabId: 'tab:99',
              kind: 'browser-tab',
              label: 'Explicit tab',
              path: 'browser-tab',
              url: 'https://example.com/explicit',
            },
          },
        ],
      },
    ],
  })

  assert.equal(contexts.length, 1)
  assert.equal(contexts[0]?.kind, 'browser-tab')
  assert.equal(contexts[0]?.id, 'legacy-id')
  assert.equal(contexts[0]?.tabId, 'tab:99')
})

test('synthetic mention tabContexts preserve member favicons', () => {
  const node = buildAllTabsMentionContent({
    kind: 'all-tabs',
    label: 'All',
    tabIds: [1, 2],
    tabs: SAMPLE_TABS,
  })
  const contexts = extractMentionContextsFromJSON({
    type: 'doc',
    content: [{ type: 'paragraph', content: [node] }],
  })

  assert.equal(contexts.length, 1)
  assert.equal(
    contexts[0]?.tabContexts?.[0]?.favicon,
    'https://github.githubassets.com/favicon.ico',
  )
})

test('the host accepts a tab preview command for a tab or for none, and treats an invalid tab id as none', () => {
  for (const tabId of [0, 42, null]) {
    assert.deepEqual(toChatPageCommand({ type: 'preview-tab', tabId }), { type: 'preview-tab', tabId })
  }
  assert.deepEqual(toChatPageCommand({ type: 'preview-tab', tabId: NaN }), { type: 'preview-tab', tabId: null })
})
