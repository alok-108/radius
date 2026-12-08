import assert from 'node:assert/strict'
import test from 'node:test'
import type { BrowserWindow, WebContents } from 'electron'

import {
  classifyContextMenuLinkUrl,
  routeContextMenuLink,
} from '../../src/main/lib/text-context-menu-routing'
import type { ExternalProtocolDialogRequest } from '../../src/shared/navigation/contracts'

function fakeWebContents(url = 'https://example.com/page'): WebContents {
  return { getURL: () => url } as unknown as WebContents
}

function fakeWindow(destroyed = false): BrowserWindow {
  return { isDestroyed: () => destroyed } as unknown as BrowserWindow
}

test('classifyContextMenuLinkUrl routes http and https to open-in-tab', () => {
  assert.deepEqual(classifyContextMenuLinkUrl('http://example.com/a'), {
    action: 'open-in-tab',
    url: 'http://example.com/a',
    scheme: 'http',
  })
  assert.deepEqual(classifyContextMenuLinkUrl('  HTTPS://Example.com/docs?q=1  '), {
    action: 'open-in-tab',
    url: 'https://example.com/docs?q=1',
    scheme: 'https',
  })
})

test('classifyContextMenuLinkUrl routes allowed external schemes to external-protocol', () => {
  for (const [raw, scheme] of [
    ['mailto:founders@tryinspector.com', 'mailto'],
    ['slack://open?team=T123', 'slack'],
    ['zoommtg://zoom.us/join?confno=123', 'zoommtg'],
    ['tel:+14155550100', 'tel'],
  ] as const) {
    const result = classifyContextMenuLinkUrl(raw)
    assert.equal(result.action, 'external-protocol')
    assert.equal(result.scheme, scheme)
  }
})

test('classifyContextMenuLinkUrl rejects file, javascript, data, and malformed URLs', () => {
  for (const [raw, scheme] of [
    ['file:///etc/passwd', 'file'],
    ['FILE:///C:/Windows/System32', 'file'],
    ['javascript:alert(1)', 'javascript'],
    ['JAVASCRIPT:void(0)', 'javascript'],
    ['data:text/html,<script>alert(1)</script>', 'data'],
    ['vbscript:msgbox(1)', 'vbscript'],
    ['blob:https://example.com/123', 'blob'],
    ['about:blank', 'about'],
  ] as const) {
    assert.deepEqual(classifyContextMenuLinkUrl(raw), {
      action: 'reject',
      reason: 'blocked-scheme',
      scheme,
    })
  }

  assert.deepEqual(classifyContextMenuLinkUrl('   '), {
    action: 'reject',
    reason: 'empty',
  })
  assert.deepEqual(classifyContextMenuLinkUrl('not a valid url'), {
    action: 'reject',
    reason: 'invalid-url',
  })
})

test('routeContextMenuLink opens http/https links in a new Radius tab without calling external handlers', async () => {
  const openedTabs: string[] = []
  const dialogs: ExternalProtocolDialogRequest[] = []
  const externals: string[] = []
  const ownerWindow = fakeWindow()

  const route = await routeContextMenuLink('https://github.com/sandbox-technologies/radius', fakeWebContents(), {
    getOwnerWindow: () => ownerWindow,
    openUrlInNewTab: (url, ctx) => {
      assert.equal(ctx.ownerWindow, ownerWindow)
      openedTabs.push(url)
    },
    confirmExternalProtocol: async (_parent, req) => {
      dialogs.push(req)
      return { action: 'cancel' }
    },
    openExternal: async (url) => {
      externals.push(url)
    },
  })

  assert.equal(route.action, 'open-in-tab')
  assert.deepEqual(openedTabs, ['https://github.com/sandbox-technologies/radius'])
  assert.deepEqual(dialogs, [])
  assert.deepEqual(externals, [])
})

test('routeContextMenuLink confirms allowed external schemes and opens only on user approval', async () => {
  const dialogs: ExternalProtocolDialogRequest[] = []
  const externals: string[] = []
  const openedTabs: string[] = []
  const wc = fakeWebContents('https://app.example.com/inbox')
  const ownerWindow = fakeWindow()

  await routeContextMenuLink('mailto:michael@tryinspector.com', wc, {
    getOwnerWindow: () => ownerWindow,
    openUrlInNewTab: (url) => {
      openedTabs.push(url)
    },
    confirmExternalProtocol: async (_parent, req) => {
      dialogs.push(req)
      return { action: 'cancel' }
    },
    openExternal: async (url) => {
      externals.push(url)
    },
  })

  assert.equal(dialogs.length, 1)
  assert.deepEqual(dialogs[0], {
    origin: 'https://app.example.com',
    url: 'mailto:michael@tryinspector.com',
    scheme: 'mailto',
    initiatingOrigin: 'https://app.example.com',
  })
  assert.deepEqual(externals, [])
  assert.deepEqual(openedTabs, [])

  await routeContextMenuLink('slack://open?team=T1', wc, {
    getOwnerWindow: () => ownerWindow,
    confirmExternalProtocol: async () => ({ action: 'open', rememberChoice: false }),
    openExternal: async (url) => {
      externals.push(url)
    },
  })

  assert.deepEqual(externals, ['slack://open?team=T1'])
})

test('routeContextMenuLink blocks unsafe schemes and skips external open when owner window is unavailable', async () => {
  const openedTabs: string[] = []
  const dialogs: ExternalProtocolDialogRequest[] = []
  const externals: string[] = []

  for (const unsafeUrl of [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,hi',
  ]) {
    const route = await routeContextMenuLink(unsafeUrl, fakeWebContents(), {
      getOwnerWindow: () => fakeWindow(),
      openUrlInNewTab: (url) => {
        openedTabs.push(url)
      },
      confirmExternalProtocol: async (_parent, req) => {
        dialogs.push(req)
        return { action: 'open' }
      },
      openExternal: async (url) => {
        externals.push(url)
      },
    })
    assert.equal(route.action, 'reject')
  }

  await routeContextMenuLink('mailto:test@example.com', fakeWebContents(), {
    getOwnerWindow: () => fakeWindow(true),
    confirmExternalProtocol: async (_parent, req) => {
      dialogs.push(req)
      return { action: 'open' }
    },
    openExternal: async (url) => {
      externals.push(url)
    },
  })

  assert.deepEqual(openedTabs, [])
  assert.deepEqual(dialogs, [])
  assert.deepEqual(externals, [])
})
