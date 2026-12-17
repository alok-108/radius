import test from 'node:test'
import assert from 'node:assert/strict'

import { preparePiPrompt } from '../../../src/main/lib/pi/pi-prompt-builder.ts'
import type { BrowserShellChatStartRequest } from '../../../src/shared/chat/contracts.ts'
import type { ResolvedAttachmentContent } from '@inspector/contracts'

const BASE_REQUEST: BrowserShellChatStartRequest = {
  requestId: 'rq-1',
  conversationId: 'conv-1',
  sessionId: 'sess-1',
  context: {
    identity: {
      browserTabId: 1,
      conversationId: 'conv-1',
      sessionId: 'sess-1',
      scopeId: 'scope:default',
      persistenceRootPath: '/tmp/root',
    },
    runtime: {
      provider: 'pi',
      model: 'm',
      intelligenceLevel: 'xhigh',
      speed: 'standard',
      agentExecutionMode: 'no-project-browsing',
    },
    openBrowserTabs: [],
  },
  request: {
    scopeId: 'scope:default',
    messages: [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Tell me about this tab.' }] },
    ],
  },
}

const RESOLVED_TAB: ResolvedAttachmentContent = {
  descriptor: {
    kind: 'browser-tab',
    tabId: 'tab:42',
    tabIds: ['tab:42'],
    url: 'https://example.com/blog/post',
    title: 'Hello Post',
  },
  canonicalUrl: 'https://example.com/blog/post',
  urlTransformHash: 'deadbeef',
  title: 'Hello Post',
  contentMarkdown: '# Hello Post\n\nThis is the body.\n',
  methods: ['generic'],
  conversionStrategy: 'convertHTMLToMarkdown',
  linkStyle: 'inline',
  fetchedAt: 0,
  truncated: false,
}

test('preparePiPrompt emits a [Tab Context] block when resolvedTabAttachments are present', async () => {
  const request: BrowserShellChatStartRequest = {
    ...BASE_REQUEST,
    request: {
      ...BASE_REQUEST.request,
      resolvedTabAttachments: [RESOLVED_TAB],
    },
  }
  const prepared = await preparePiPrompt(request, '/tmp/root')
  assert.ok(prepared)
  const text = prepared.parts.map((p) => (p.type === 'text' ? p.text : '')).join('\n')
  assert.match(text, /\[Tab Context\]/)
  assert.match(text, /1\. Hello Post — https:\/\/example\.com\/blog\/post/)
  assert.match(text, /This is the body\./)
  assert.match(text, /```markdown/)
})

test('preparePiPrompt emits an [Other Browser Tabs Available] block when non-visible open tabs are present', async () => {
  const request: BrowserShellChatStartRequest = {
    ...BASE_REQUEST,
    context: {
      ...BASE_REQUEST.context,
      openBrowserTabs: [
        { tabId: '101', title: 'Docs', url: 'https://docs.example.com' },
        { tabId: '102', title: 'Issues', url: 'https://issues.example.com' },
      ],
    },
  }
  const prepared = await preparePiPrompt(request, '/tmp/root')
  assert.ok(prepared)
  const text = prepared.parts.map((p) => (p.type === 'text' ? p.text : '')).join('\n')
  assert.match(text, /\[Other Browser Tabs Available\]/)
  assert.match(text, /Docs \(https:\/\/docs\.example\.com\)/)
  assert.match(text, /Issues \(https:\/\/issues\.example\.com\)/)
})

test('preparePiPrompt summarizes and truncates internal diff tab URLs in browser context', async () => {
  const longTurnFiles = encodeURIComponent(JSON.stringify([
    {
      path: 'radius/src/renderer/assets/brand/logomark-blue.svg',
      additions: 0,
      deletions: 0,
      displayDiffContent: '+ hidden prompt payload',
      diffContent: 'diff --git a/secret b/secret',
    },
  ]))
  const turnDiffUrl = `radius://diffs/?projectPath=${encodeURIComponent('/Users/dev/projects/sample-repo')}&projectLabel=sample-repo&turnId=turn-00000000-0000-4000-8000-000000000001&turnFiles=${longTurnFiles}`
  const branchDiffUrl = `radius://diffs/?projectPath=${encodeURIComponent('/tmp/agentPasswordAutofill')}&projectLabel=agentPasswordAutofill&mode=branch&baseBranch=main`
  const stagedDiffUrl = `radius://diffs/?projectPath=${encodeURIComponent('/tmp/sample-repo')}&projectLabel=sample-repo&mode=staged`
  const unstagedDiffUrl = `radius://diffs/?projectPath=${encodeURIComponent('/tmp/sample-repo')}&projectLabel=sample-repo&mode=unstaged`
  const request: BrowserShellChatStartRequest = {
    ...BASE_REQUEST,
    context: {
      ...BASE_REQUEST.context,
      openBrowserTabs: [
        { tabId: '105', title: 'chrome-extension://extension/pages/diffs/index.html', url: turnDiffUrl },
        { tabId: '106', title: 'Branch Diff', url: branchDiffUrl },
        { tabId: '107', title: 'Staged Diff', url: stagedDiffUrl },
        { tabId: '108', title: 'Unstaged Diff', url: unstagedDiffUrl },
      ],
    },
  }

  const prepared = await preparePiPrompt(request, '/tmp/root')
  assert.ok(prepared)
  const text = prepared.parts.map((p) => (p.type === 'text' ? p.text : '')).join('\n')
  assert.match(text, /Diffs: worktree=sample-repo, mode=last turn, turn=turn-00000000/)
  assert.match(text, /\[truncated\]/)
  assert.doesNotMatch(text, /hidden prompt payload/)
  assert.doesNotMatch(text, /logomark-blue\.svg/)
  assert.doesNotMatch(text, /chrome-extension:\/\/extension\/pages\/diffs\/index\.html/)
  assert.match(text, /Diffs: worktree=agentPasswordAutofill, mode=branch, branch=main/)
  assert.match(text, /Diffs: worktree=sample-repo, mode=staged/)
  assert.match(text, /Diffs: worktree=sample-repo, mode=unstaged/)
  assert.match(text, /\[tabId: 105\]/)
  assert.match(text, /\[tabId: 106\]/)
  assert.match(text, /\[tabId: 107\]/)
  assert.match(text, /\[tabId: 108\]/)
})

test('preparePiPrompt prioritizes visible browser-view tabs over global open tabs', async () => {
  const request: BrowserShellChatStartRequest = {
    ...BASE_REQUEST,
    context: {
      ...BASE_REQUEST.context,
      currentBrowserTab: { tabId: '101', title: 'Docs', url: 'https://docs.example.com' },
      visibleBrowserTabs: [
        { tabId: '101', title: 'Docs', url: 'https://docs.example.com' },
        { tabId: '102', title: 'Preview', url: 'https://preview.example.com' },
        { tabId: '103', title: 'New Chat', url: 'radius://chat/?id=chat%3Aone' },
      ],
      browserViewContext: {
        id: 'tab-slot:slot-a',
        slotId: 'slot-a',
        focusedBrowserTabId: 101,
        visibleBrowserTabIds: [101, 102, 103],
      },
      openBrowserTabs: [
        { tabId: '101', title: 'Docs', url: 'https://docs.example.com' },
        { tabId: '102', title: 'Preview', url: 'https://preview.example.com' },
        { tabId: '103', title: 'New Chat', url: 'radius://chat/?id=chat%3Aone' },
        { tabId: '104', title: 'Issues', url: 'https://issues.example.com' },
      ],
    },
  }
  const prepared = await preparePiPrompt(request, '/tmp/root')
  assert.ok(prepared)
  const text = prepared.parts.map((p) => (p.type === 'text' ? p.text : '')).join('\n')
  assert.match(text, /Focused visible tab:/)
  assert.match(text, /Docs \(https:\/\/docs\.example\.com\)/)
  assert.match(text, /Also visible in this browser view \(2\):/)
  assert.match(text, /Preview \(https:\/\/preview\.example\.com\)/)
  assert.match(text, /New Chat \(radius:\/\/chat\/\?id=chat%3Aone\)/)
  assert.match(text, /\[Other Browser Tabs Available\]/)
  assert.match(text, /Issues \(https:\/\/issues\.example\.com\)/)
  const availableBlock = text.split('[Other Browser Tabs Available]')[1] ?? ''
  assert.doesNotMatch(availableBlock, /New Chat \(radius:\/\/chat/)
  assert.doesNotMatch(availableBlock, /Docs \(https:\/\/docs\.example\.com\)/)
  assert.doesNotMatch(availableBlock, /Preview \(https:\/\/preview\.example\.com\)/)
})

test('preparePiPrompt anchors BTW mode to attached internal Radius pages', async () => {
  const request: BrowserShellChatStartRequest = {
    ...BASE_REQUEST,
    context: {
      ...BASE_REQUEST.context,
      surfaceMode: 'btw',
      currentBrowserTab: { tabId: 'tab:103', title: 'Chat', url: 'radius://chat/' },
      visibleBrowserTabs: [
        { tabId: 'tab:103', title: 'Chat', url: 'radius://chat/' },
      ],
      openBrowserTabs: [
        { tabId: 'tab:103', title: 'Chat', url: 'radius://chat/' },
        { tabId: 'tab:201', title: 'Example on X', url: 'https://x.com/example' },
      ],
    },
    request: {
      ...BASE_REQUEST.request,
      surfaceMode: 'btw',
      attachedPages: [
        {
          id: 'tab:103',
          path: 'browser-tab',
          label: 'Chat',
          url: 'radius://chat/',
          tabId: 'tab:103',
          source: 'implicit-current-page',
        },
      ],
      messages: [
        {
          id: 'u1',
          role: 'user',
          parts: [{ type: 'text', text: 'what is on this attached page?' }],
        },
      ],
    },
  }

  const prepared = await preparePiPrompt(request, '/tmp/root')
  assert.ok(prepared)
  const text = prepared.parts.map((p) => (p.type === 'text' ? p.text : '')).join('\n')
  assert.match(text, /\[BTW Mode\]/)
  assert.match(text, /Treat attached pages as the primary referent/)
  assert.match(text, /Do not choose another open tab/)
  assert.match(text, /\[Attached Page Context\]/)
  assert.match(text, /Chat - radius:\/\/chat\//)
  assert.match(text, /Internal Radius chat page; message transcript appears in \[Attached Chat Page Messages\]/)
  assert.match(text, /Focused visible tab:/)
  assert.match(text, /Chat \(radius:\/\/chat\/\)/)
  assert.match(text, /\[Other Browser Tabs Available\]/)
  assert.match(text, /Example on X \(https:\/\/x\.com\/example\)/)
})

test('preparePiPrompt emits attached Radius chat page messages when present', async () => {
  const request: BrowserShellChatStartRequest = {
    ...BASE_REQUEST,
    context: {
      ...BASE_REQUEST.context,
      surfaceMode: 'btw',
      currentBrowserTab: { tabId: 'tab:7', title: 'Green Send Button', url: 'radius://chat/?id=chat%3Atarget' },
      visibleBrowserTabs: [
        { tabId: 'tab:7', title: 'Green Send Button', url: 'radius://chat/?id=chat%3Atarget' },
      ],
    },
    request: {
      ...BASE_REQUEST.request,
      surfaceMode: 'btw',
      attachedPages: [
        {
          id: 'tab:7',
          path: 'browser-tab',
          label: 'Green Send Button',
          url: 'radius://chat/?id=chat%3Atarget',
          tabId: 'tab:7',
          source: 'implicit-current-page',
        },
      ],
      attachedChatPages: [
        {
          id: 'tab:7',
          conversationId: 'chat:target',
          scopeId: 'scope:default',
          label: 'Green Send Button',
          url: 'radius://chat/?id=chat%3Atarget',
          tabId: 'tab:7',
          messageCount: 2,
          messages: [
            {
              id: 'target-u1',
              role: 'user',
              parts: [{ type: 'text', text: 'explain what is on the page' }],
            },
            {
              id: 'target-a1',
              role: 'assistant',
              parts: [{ type: 'text', text: 'You asked about the page contents.' }],
            },
          ],
        },
      ],
      messages: [
        {
          id: 'u1',
          role: 'user',
          parts: [{ type: 'text', text: 'what did I ask in the chat page?' }],
        },
      ],
    },
  }

  const prepared = await preparePiPrompt(request, '/tmp/root')
  assert.ok(prepared)
  const text = prepared.parts.map((p) => (p.type === 'text' ? p.text : '')).join('\n')
  assert.match(text, /\[Attached Chat Page Messages\]/)
  assert.match(text, /Green Send Button - radius:\/\/chat\/\?id=chat%3Atarget/)
  assert.match(text, /\[conversationId: chat:target\]/)
  assert.match(text, /User:\nexplain what is on the page/)
  assert.match(text, /Assistant:\nYou asked about the page contents\./)
})

test('preparePiPrompt emits [Tab Context Failed] block when buildTabContext throws', async () => {
  const explodingTab = {
    ...RESOLVED_TAB,
    get title(): string {
      throw new Error('boom')
    },
  } as unknown as ResolvedAttachmentContent
  const request: BrowserShellChatStartRequest = {
    ...BASE_REQUEST,
    request: {
      ...BASE_REQUEST.request,
      resolvedTabAttachments: [explodingTab],
    },
  }
  const prepared = await preparePiPrompt(request, '/tmp/root')
  assert.ok(prepared)
  const text = prepared.parts.map((p) => (p.type === 'text' ? p.text : '')).join('\n')
  assert.match(text, /\[Tab Context Failed\]/)
  assert.match(text, /boom/)
})

test('preparePiPrompt filters tab mentions out of file mention context resolution', async () => {
  const request: BrowserShellChatStartRequest = {
    ...BASE_REQUEST,
    request: {
      ...BASE_REQUEST.request,
      mentionContexts: [
        { path: 'browser-tab', kind: 'browser-tab', id: 'tab:42', label: 'Hello' },
        { path: 'tab-group', kind: 'tab-group', id: 'group:1' },
        { path: 'all-tabs', kind: 'all-tabs', id: 'all' },
      ],
      resolvedTabAttachments: [RESOLVED_TAB],
    },
  }
  const prepared = await preparePiPrompt(request, '/tmp/root')
  assert.ok(prepared)
  const text = prepared.parts.map((p) => (p.type === 'text' ? p.text : '')).join('\n')
  assert.doesNotMatch(text, /\[Mention Context\]/)
})
