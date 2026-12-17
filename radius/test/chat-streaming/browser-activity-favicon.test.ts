import assert from 'node:assert/strict'
import test from 'node:test'

import {
  faviconForBrowserActivityTarget,
  faviconSourceForBrowserActivityTarget,
} from '../../src/renderer/features/chat/components/browser-activity-favicon.ts'
import { CHAT_PAGE_STREAMING_FAVICON_DATA_URI } from '../../src/renderer/features/tabs/lib/chat-page-favicon.ts'

const tabs = [
  { tabId: 12, browserTabId: 42, url: 'https://x.com/home', favicon: 'https://abs.twimg.com/favicons/twitter.3.ico' },
  { tabId: 20, browserTabId: 50, url: 'https://example.com/', favicon: 'data:image/png;base64,example' },
]
const eventXDataUri = 'data:image/png;base64,event-x-favicon'

test('browser activity favicon keeps the renderable event snapshot until the exact live tab has a render-ready favicon', () => {
  assert.equal(faviconSourceForBrowserActivityTarget({
    tabId: '12',
    browserTabId: '42',
    url: 'https://x.com/home',
    favicon: eventXDataUri,
  }, tabs), eventXDataUri)
})

test('browser activity favicon does not cross-match other identity namespaces when renderer tab identity is present', () => {
  assert.equal(faviconSourceForBrowserActivityTarget({
    tabId: '999',
    browserTabId: '42',
    webContentsId: 112,
    url: 'https://x.com/home',
    favicon: eventXDataUri,
  }, tabs), eventXDataUri)
})

test('browser activity favicon resolves from live tab identity on the same origin', () => {
  assert.equal(faviconForBrowserActivityTarget({
    browserTabId: '42',
    url: 'https://x.com/i/flow/login',
  }, tabs), 'https://abs.twimg.com/favicons/twitter.3.ico')
})

test('browser activity favicon never trusts an id match across origins', () => {
  // Native fork tab ids, main-process WebContents ids, and renderer handle ids
  // are separate sequential namespaces. Reddit's main WebContents id 7 must not
  // resolve to the chat tab whose renderer handle id is 7 (real session data).
  const chatTab = {
    tabId: 7,
    browserTabId: 7,
    url: 'radius://chat/',
    favicon: 'data:image/svg+xml;charset=utf-8,chat-streaming-dots',
  }
  const xTab = { tabId: 4, browserTabId: 4, url: 'https://x.com/', favicon: 'x-icon' }
  const reddit = { id: 7, webContentsId: 7, targetId: 'wc:7', browserTabId: '10', url: 'https://www.reddit.com/' }
  assert.equal(faviconForBrowserActivityTarget(reddit, [chatTab, xTab]), undefined)
  assert.equal(faviconForBrowserActivityTarget({ ...reddit, browserTabId: '4' }, [chatTab, xTab]), undefined)
  assert.equal(faviconSourceForBrowserActivityTarget({
    ...reddit,
    favicon: 'https://www.redditstatic.com/shreddit/assets/favicon/192x192.png',
  }, [chatTab, xTab]), 'https://www.redditstatic.com/shreddit/assets/favicon/192x192.png')
})

test('browser activity favicon matches argument-only targets by the strip listing ids', () => {
  // A failed/pending browser_claim_tab row only knows the id the model passed,
  // which came from the browser_tabs listing (renderer strip namespace).
  assert.equal(faviconForBrowserActivityTarget({ browserTabId: '20' }, tabs), 'data:image/png;base64,example')
  assert.equal(faviconForBrowserActivityTarget({ tabId: '12' }, tabs), 'https://abs.twimg.com/favicons/twitter.3.ico')
  // The CLI hands out `tab_<id>` handles; the strip lists the bare number.
  assert.equal(faviconForBrowserActivityTarget({ tabId: 'tab_12' }, tabs), 'https://abs.twimg.com/favicons/twitter.3.ico')
  // Main WebContents ids never take part in that lookup.
  assert.equal(faviconForBrowserActivityTarget({ webContentsId: 112 }, tabs), undefined)
})

test('browser activity favicon replaces a stale New Tab event favicon with the live site favicon', () => {
  assert.equal(faviconSourceForBrowserActivityTarget({
    browserTabId: '42',
    url: 'https://x.com/home',
    favicon: 'radius://assets/favicon.png',
  }, tabs), 'https://abs.twimg.com/favicons/twitter.3.ico')
})

test('browser activity favicon never renders Radius chrome artwork for an external site', () => {
  assert.equal(faviconSourceForBrowserActivityTarget({
    browserTabId: '99',
    url: 'https://www.reddit.com/r/programming/',
    favicon: 'radius://newtab/assets/favicon.svg',
  }, []), 'https://www.reddit.com/r/programming/')
  // A same-origin strip entry that still shows internal artwork (tab strip
  // lagging a navigation) is skipped in favor of the event favicon.
  assert.equal(faviconSourceForBrowserActivityTarget({
    browserTabId: '99',
    url: 'https://www.reddit.com/',
    favicon: 'https://www.redditstatic.com/favicon.png',
  }, [{ tabId: 1, browserTabId: 99, url: 'https://www.reddit.com/', favicon: CHAT_PAGE_STREAMING_FAVICON_DATA_URI }]),
  'https://www.redditstatic.com/favicon.png')
})

test('browser activity favicon does not confuse native browser ids with renderer tab ids', () => {
  assert.equal(faviconForBrowserActivityTarget({
    browserTabId: '5',
    webContentsId: 105,
    url: 'https://x.com/',
  }, [
    { tabId: 2, browserTabId: 5, url: 'https://x.com/', favicon: 'x-icon' },
    { tabId: 5, browserTabId: 8, url: 'https://github.com/', favicon: 'github-icon' },
  ]), 'x-icon')
})

test('browser activity favicon resolves exact and unique same-origin tab URLs', () => {
  assert.equal(faviconForBrowserActivityTarget({
    url: 'https://x.com/home#timeline',
  }, tabs), 'https://abs.twimg.com/favicons/twitter.3.ico')
  assert.equal(faviconForBrowserActivityTarget({
    url: 'https://x.com/i/lists',
  }, tabs), 'https://abs.twimg.com/favicons/twitter.3.ico')
})

test('browser activity favicon avoids ambiguous same-origin matches', () => {
  assert.equal(faviconForBrowserActivityTarget({ url: 'https://x.com/i/lists' }, [
    ...tabs,
    { tabId: 13, url: 'https://x.com/explore', favicon: 'data:image/png;base64,other' },
  ]), undefined)
})

test('browser activity favicon keeps same-origin tabs isolated by native identity across redirects', () => {
  assert.equal(faviconForBrowserActivityTarget({
    browserTabId: '71',
    webContentsId: 501,
    url: 'https://x.com/i/flow/login',
  }, [
    { tabId: 21, browserTabId: 71, url: 'https://x.com/home', favicon: 'x-home-icon' },
    { tabId: 22, browserTabId: 72, url: 'https://x.com/explore', favicon: 'x-explore-icon' },
  ]), 'x-home-icon')
})
