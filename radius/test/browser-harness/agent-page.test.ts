import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'

import {
  AGENT_PAGE_VIEWPORT,
  AgentPage,
  AgentPageNavigationTimeoutError,
  isSupersededNavigationAbort,
  isUsableClaimDocumentUrl,
} from '../../src/main/features/browser-harness/session/agent-page.ts'
import { FakeCdp, FakeWebContents, loadError } from './helpers/session-fakes.ts'

function makePage(overrides: { kind?: 'owned' | 'borrowed'; presentation?: 'projected' | 'headless' } = {}) {
  const wc = new FakeWebContents(11, 'about:blank')
  const cdp = new FakeCdp()
  const page = new AgentPage({
    wc: wc.asWebContents(),
    kind: overrides.kind ?? 'owned',
    presentation: overrides.presentation ?? 'projected',
    cdp,
  })
  return { wc, cdp, page }
}

test('agent page lifecycle: creating → ready → destroyed, onDestroyed fires', () => {
  const { wc, page } = makePage()
  assert.equal(page.state, 'creating')
  page.markReady()
  assert.equal(page.state, 'ready')
  assert.equal(page.isLive(), true)

  let destroyedCalls = 0
  page.onDestroyed(() => {
    destroyedCalls += 1
  })
  wc.destroy()
  assert.equal(page.state, 'destroyed')
  assert.equal(destroyedCalls, 1)

  // Late subscription on an already-destroyed page fires immediately.
  page.onDestroyed(() => {
    destroyedCalls += 1
  })
  assert.equal(destroyedCalls, 2)
})

test('goto navigates and resolves on success', async () => {
  const { wc, page } = makePage()
  page.markReady()
  await page.goto('https://example.com/', { timeoutMs: 100 })
  assert.equal(wc.getURL(), 'https://example.com/')
})

test('goto tolerates a superseded-load abort and waits for the real document', async () => {
  const { wc, cdp, page } = makePage()
  page.markReady()
  wc.loadUrlImpl = async () => {
    throw loadError(-3, 'ERR_ABORTED', 'radius://chat/')
  }
  // The superseding navigation proceeds: it commits, then its document is ready.
  let waited: { state?: string; timeoutMs?: number } | null = null
  cdp.waitForLoadStateImpl = async (state, timeoutMs) => {
    waited = { state, timeoutMs }
    await new Promise(() => undefined)
  }
  setTimeout(() => {
    wc.url = 'https://example.com/'
    wc.emit('did-navigate')
    wc.emit('dom-ready')
  }, 10)
  await page.goto('https://example.com/', { timeoutMs: 250 })
  assert.equal((waited as { state?: string } | null)?.state, 'domcontentloaded')
})

test('goto waits for the full load only when asked', async () => {
  const { wc, cdp, page } = makePage()
  page.markReady()
  wc.loadUrlImpl = async () => {
    throw loadError(-3, 'ERR_ABORTED', 'radius://chat/')
  }
  let waited: { state?: string; timeoutMs?: number } | null = null
  cdp.waitForLoadStateImpl = async (state, timeoutMs) => {
    waited = { state, timeoutMs }
  }
  setTimeout(() => {
    wc.url = 'https://example.com/'
    wc.emit('did-navigate', {}, 'https://example.com/')
  }, 5)
  await page.goto('https://example.com/', { timeoutMs: 250, waitUntil: 'load' })
  assert.equal((waited as { state?: string } | null)?.state, 'load')
})

test('goto ignores same-document navigations and dom-ready of the page being left', async () => {
  const { wc, cdp, page } = makePage()
  page.markReady()
  wc.url = 'https://www.imdb.com/'
  cdp.waitForLoadStateImpl = () => new Promise(() => undefined)
  wc.loadUrlImpl = () => new Promise(() => undefined)
  // IMDb-style pushState churn and a stray dom-ready on the old document.
  setTimeout(() => {
    wc.emit('did-navigate-in-page', {}, 'https://www.imdb.com/?ref_=nv_home', true)
    wc.emit('dom-ready')
  }, 5)
  let resolved = false
  const navigation = page.goto('https://www.rottentomatoes.com/', { timeoutMs: 400 }).then(() => { resolved = true })
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(resolved, false, 'old-page events must not complete the new navigation')
  // The real commit and its DOMContentLoaded arrive.
  wc.url = 'https://www.rottentomatoes.com/'
  wc.emit('did-navigate', {}, 'https://www.rottentomatoes.com/')
  wc.emit('dom-ready')
  await navigation
  assert.equal(resolved, true)
})

test('goto accepts a redirect commit that lands on a different URL', async () => {
  const { wc, cdp, page } = makePage()
  page.markReady()
  wc.url = 'https://start.example/'
  cdp.waitForLoadStateImpl = () => new Promise(() => undefined)
  wc.loadUrlImpl = () => new Promise(() => undefined)
  setTimeout(() => {
    wc.url = 'https://www.target.example/home'
    wc.emit('did-navigate', {}, 'https://www.target.example/home')
    wc.emit('dom-ready')
  }, 5)
  await page.goto('https://target.example/', { timeoutMs: 400 })
})

test('goto resolves at dom-ready while the load event is still pending', async () => {
  const { wc, page } = makePage()
  page.markReady()
  // Load never finishes (ads, trackers), but the document commits and is readable.
  wc.loadUrlImpl = () => new Promise(() => undefined)
  setTimeout(() => {
    wc.url = 'https://heavy.example/'
    wc.emit('did-navigate')
    wc.emit('dom-ready')
  }, 10)
  const startedAt = Date.now()
  await page.goto('https://heavy.example/', { timeoutMs: 500 })
  assert.ok(Date.now() - startedAt < 400, 'resolved before the timeout')
})

test('goto reports a committed navigation on timeout instead of a bare failure', async () => {
  const { wc, cdp, page } = makePage()
  page.markReady()
  // The document commits but neither dom-ready nor the CDP lifecycle arrives.
  cdp.waitForLoadStateImpl = () => new Promise(() => undefined)
  wc.loadUrlImpl = () => new Promise(() => undefined)
  setTimeout(() => {
    wc.url = 'https://heavy.example/landed'
    wc.emit('did-navigate')
  }, 5)
  await assert.rejects(
    page.goto('https://heavy.example/landed', { timeoutMs: 60, label: 'tab.goto' }),
    (error: unknown) => {
      assert.ok(error instanceof AgentPageNavigationTimeoutError)
      assert.equal(error.navigationCommitted, true)
      assert.equal(error.currentUrl, 'https://heavy.example/landed')
      assert.match(error.message, /already committed/)
      assert.match(error.message, /Current page URL: https:\/\/heavy\.example\/landed/)
      assert.match(error.message, /Do not navigate again/)
      return true
    },
  )
})

test('goto reports an uncommitted navigation on timeout', async () => {
  const { wc, page } = makePage()
  page.markReady()
  wc.loadUrlImpl = () => new Promise(() => undefined)
  await assert.rejects(
    page.goto('https://slow.example/', { timeoutMs: 25, label: 'browser_navigate' }),
    (error: unknown) => {
      assert.ok(error instanceof AgentPageNavigationTimeoutError)
      assert.equal(error.navigationCommitted, false)
      assert.match(error.message, /browser_navigate timed out after 25ms; the navigation to https:\/\/slow\.example\/ has not committed/)
      return true
    },
  )
})

test('goto removes its navigation listeners when it settles', async () => {
  const { wc, page } = makePage()
  page.markReady()
  await page.goto('https://example.com/', { timeoutMs: 100 })
  assert.equal(wc.listenerCount('did-navigate'), 0)
  assert.equal(wc.listenerCount('dom-ready'), 0)
})

test('goto throws when the abort names the target URL itself', async () => {
  const { wc, page } = makePage()
  page.markReady()
  wc.loadUrlImpl = async () => {
    throw loadError(-3, 'ERR_ABORTED', 'https://example.com/')
  }
  await assert.rejects(page.goto('https://example.com/', { timeoutMs: 100 }), /ERR_ABORTED/)
})

test('goto throws genuine load failures instead of swallowing them', async () => {
  const { wc, page } = makePage()
  page.markReady()
  wc.loadUrlImpl = async () => {
    throw loadError(-105, 'ERR_NAME_NOT_RESOLVED', 'https://nonexistent.invalid/')
  }
  await assert.rejects(
    page.goto('https://nonexistent.invalid/', { timeoutMs: 100 }),
    /ERR_NAME_NOT_RESOLVED/,
  )
})

test('goto rethrows the settle wait timeout after a tolerated abort', async () => {
  const { wc, cdp, page } = makePage()
  page.markReady()
  wc.loadUrlImpl = async () => {
    throw loadError(-3, 'ERR_ABORTED', 'radius://chat/')
  }
  cdp.waitForLoadStateImpl = async () => {
    throw new Error('waitForLoadState timed out after 250ms.')
  }
  await assert.rejects(page.goto('https://example.com/', { timeoutMs: 250 }), /timed out/)
})

test('goto times out when the load never settles', async () => {
  const { wc, page } = makePage()
  page.markReady()
  wc.loadUrlImpl = () => new Promise(() => undefined)
  await assert.rejects(
    page.goto('https://slow.example/', { timeoutMs: 25, label: 'browser_navigate' }),
    /browser_navigate timed out after 25ms/,
  )
})

test('goto refuses a destroyed page', async () => {
  const { wc, page } = makePage()
  page.markReady()
  wc.destroy()
  await assert.rejects(page.goto('https://example.com/'), /destroyed/)
})

test('background emulation applies viewport + focus and clears on demand', async () => {
  const { wc, cdp, page } = makePage()
  page.markReady()

  await page.applyBackgroundEmulation()
  assert.equal(wc.backgroundThrottling, false)
  assert.deepEqual(cdp.sent.map((entry) => entry.method), [
    'Emulation.setDeviceMetricsOverride',
    'Emulation.setFocusEmulationEnabled',
  ])
  assert.deepEqual(cdp.sent[0]?.params, {
    width: AGENT_PAGE_VIEWPORT.width,
    height: AGENT_PAGE_VIEWPORT.height,
    deviceScaleFactor: AGENT_PAGE_VIEWPORT.deviceScaleFactor,
    mobile: false,
  })
  assert.equal(page.hasBackgroundEmulation(), true)

  await page.clearBackgroundEmulation()
  assert.deepEqual(cdp.sent.slice(2).map((entry) => entry.method), [
    'Emulation.clearDeviceMetricsOverride',
    'Emulation.setFocusEmulationEnabled',
  ])
  assert.equal(page.hasBackgroundEmulation(), false)
})

test('clearBackgroundEmulation is a no-op when emulation was never applied', async () => {
  const { cdp, page } = makePage()
  page.markReady()
  await page.clearBackgroundEmulation()
  assert.deepEqual(cdp.sent, [])
})

test('background claim waits for the restored document instead of accepting about:blank', async () => {
  const { wc, cdp, page } = makePage({ kind: 'borrowed' })
  wc.url = 'https://x.com/'
  page.markReady()
  let documentReads = 0
  cdp.evaluatePageFunctionImpl = async () => {
    documentReads += 1
    return documentReads === 1 ? 'about:blank' : 'https://x.com/home'
  }
  const waited: Array<{ state?: string; timeoutMs?: number }> = []
  cdp.waitForLoadStateImpl = async (state, timeoutMs) => {
    waited.push({ state, timeoutMs })
  }

  await page.prepareForControl({
    emulateBackground: true,
    expectedUrl: 'https://x.com/',
    timeoutMs: 100,
    pollIntervalMs: 0,
  })

  assert.equal(wc.backgroundThrottling, false)
  assert.equal(page.hasBackgroundEmulation(), true)
  assert.ok(documentReads >= 3)
  assert.equal(waited.length, 1)
  assert.equal(waited[0]?.state, 'domcontentloaded')
})

test('a restored document that is still loading at the deadline binds as pending instead of failing the claim', async () => {
  const { cdp, page } = makePage({ kind: 'borrowed' })
  page.markReady()
  // Repro (Sep 2026): origin answers after 40 s; the placeholder never gives
  // way within the 10 s budget. The claim used to throw and strand the agent.
  cdp.evaluatePageFunctionImpl = async () => 'about:blank'

  await page.prepareForControl({
    expectedUrl: 'https://slow.example/',
    timeoutMs: 60,
    pollIntervalMs: 0,
  })

  assert.equal(page.restoredDocumentPending, true)

  cdp.evaluatePageFunctionImpl = async () => 'https://slow.example/'
  cdp.waitForLoadStateImpl = async () => {}
  await page.prepareForControl({ expectedUrl: 'https://slow.example/', timeoutMs: 60, pollIntervalMs: 0 })
  assert.equal(page.restoredDocumentPending, false)
})

test('native restored claim does not apply headless device metrics by default', async () => {
  const { cdp, page } = makePage({ kind: 'borrowed' })
  page.markReady()
  cdp.evaluatePageFunctionImpl = async () => 'https://x.com/home'

  await page.prepareForControl({
    expectedUrl: 'https://x.com/',
    timeoutMs: 100,
    pollIntervalMs: 0,
  })

  assert.equal(page.hasBackgroundEmulation(), false)
  assert.deepEqual(cdp.sent, [])
})

test('claim document readiness accepts external redirects but rejects restore placeholders', () => {
  assert.equal(isUsableClaimDocumentUrl('about:blank', 'https://x.com/'), false)
  assert.equal(isUsableClaimDocumentUrl('browser-shell://newtab/', 'https://x.com/'), false)
  assert.equal(isUsableClaimDocumentUrl('https://x.com/home', 'https://x.com/'), true)
  assert.equal(isUsableClaimDocumentUrl('https://www.reddit.com/?js_challenge=1', 'https://reddit.com/'), true)
  assert.equal(isUsableClaimDocumentUrl('https://example.com/', 'https://x.com/'), false)
})

test('promote and demote delegate to the presenter and track presentation', async () => {
  const wc = new FakeWebContents(12)
  const cdp = new FakeCdp()
  const calls: string[] = []
  const page = new AgentPage({
    wc: wc.asWebContents(),
    kind: 'owned',
    presentation: 'headless',
    cdp,
    presenter: {
      project: async () => {
        calls.push('project')
        return true
      },
      conceal: async () => {
        calls.push('conceal')
      },
    },
  })
  page.markReady()

  await page.promote()
  assert.equal(page.presentation, 'projected')
  await page.promote()
  assert.deepEqual(calls, ['project'])

  await page.demote()
  assert.equal(page.presentation, 'headless')
  assert.deepEqual(calls, ['project', 'conceal'])
})

test('promote stays headless when the presenter degrades', async () => {
  const wc = new FakeWebContents(13)
  const page = new AgentPage({
    wc: wc.asWebContents(),
    kind: 'owned',
    presentation: 'headless',
    cdp: new FakeCdp(),
    presenter: {
      project: async () => false,
      conceal: async () => undefined,
    },
  })
  page.markReady()
  await page.promote()
  assert.equal(page.presentation, 'headless')
})

test('isSupersededNavigationAbort matches only foreign-URL aborts', () => {
  assert.equal(
    isSupersededNavigationAbort(loadError(-3, 'ERR_ABORTED', 'radius://chat/'), 'https://example.com/'),
    true,
  )
  assert.equal(
    isSupersededNavigationAbort(loadError(-3, 'ERR_ABORTED', 'https://example.com/#frag'), 'https://example.com/'),
    false,
  )
  assert.equal(
    isSupersededNavigationAbort(loadError(-105, 'ERR_NAME_NOT_RESOLVED', 'https://x.invalid/'), 'https://x.invalid/'),
    false,
  )
  assert.equal(isSupersededNavigationAbort(new Error('plain'), 'https://example.com/'), false)
  // An abort with no URL info cannot be proven genuine — tolerated.
  const bare = new Error('aborted') as Error & { errno: number }
  bare.errno = -3
  assert.equal(isSupersededNavigationAbort(bare, 'https://example.com/'), true)
})

test('background input emulation disables throttling and focus-emulates without device metrics', async () => {
  const { wc, cdp, page } = makePage({ kind: 'borrowed' })
  page.markReady()
  await page.applyBackgroundInputEmulation()
  assert.equal(wc.backgroundThrottling, false)
  assert.equal(page.hasBackgroundInputEmulation(), true)
  assert.equal(page.hasBackgroundEmulation(), false)
  assert.ok(cdp.sent.some((entry) => entry.method === 'Emulation.setFocusEmulationEnabled'))
  assert.ok(!cdp.sent.some((entry) => entry.method === 'Emulation.setDeviceMetricsOverride'))
  await page.clearBackgroundEmulation()
  assert.equal(page.hasBackgroundInputEmulation(), false)
  assert.equal(wc.backgroundThrottling, false, 'presentation focus does not release rendering')
  await page.releaseBackgroundControl()
  assert.equal(wc.backgroundThrottling, true)
})

type PaneResizeListener = (pane?: { width: number; height: number }) => void

function makeNarrowPanePage(options: { onPaneResize?: (listener: PaneResizeListener) => () => void } = {}) {
  const wc = new FakeWebContents(21, 'https://example.com/')
  const cdp = new FakeCdp()
  cdp.evaluatePageFunctionImpl = async () => ({ width: 616, height: 778 })
  const page = new AgentPage({
    wc: wc.asWebContents(),
    kind: 'borrowed',
    presentation: 'projected',
    cdp,
    ...(options.onPaneResize ? { onPaneResize: options.onPaneResize } : {}),
  })
  page.markReady()
  return { wc, cdp, page }
}

test('a narrow claimed tab keeps its viewport and never subscribes to resizing by default', async () => {
  const previous = process.env.INSPECTOR_AGENT_DESKTOP_VIEWPORT
  delete process.env.INSPECTOR_AGENT_DESKTOP_VIEWPORT
  try {
    let subscriptions = 0
    const { cdp, page } = makeNarrowPanePage({ onPaneResize: () => { subscriptions++; return () => {} } })
    let probes = 0
    cdp.evaluatePageFunctionImpl = async () => { probes++; return { width: 320, height: 778 } }
    assert.equal(await page.ensureDesktopViewport(), false)
    assert.equal(page.hasDesktopViewport(), false)
    assert.equal(probes, 0)
    assert.equal(subscriptions, 0)
    assert.deepEqual(cdp.sent, [])
  } finally {
    if (previous === undefined) delete process.env.INSPECTOR_AGENT_DESKTOP_VIEWPORT
    else process.env.INSPECTOR_AGENT_DESKTOP_VIEWPORT = previous
  }
})

function enableDesktopViewport(t: TestContext): void {
  const viewportFlag = process.env.INSPECTOR_AGENT_DESKTOP_VIEWPORT
  process.env.INSPECTOR_AGENT_DESKTOP_VIEWPORT = '1'
  t.after(() => {
    if (viewportFlag === undefined) delete process.env.INSPECTOR_AGENT_DESKTOP_VIEWPORT
    else process.env.INSPECTOR_AGENT_DESKTOP_VIEWPORT = viewportFlag
  })
}

test('ensureDesktopViewport letterboxes a narrow borrowed pane and rescales input', async (t) => {
  enableDesktopViewport(t)
  const { cdp, page } = makeNarrowPanePage()
  assert.equal(await page.ensureDesktopViewport(), true)
  assert.equal(page.hasDesktopViewport(), true)
  assert.deepEqual(cdp.sent.map((entry) => entry.method), ['Emulation.setDeviceMetricsOverride'])
  assert.deepEqual(cdp.sent[0]?.params, {
    width: 1024,
    height: 640,
    deviceScaleFactor: 0,
    mobile: false,
    scale: 616 / 1024,
    screenWidth: 1024,
    screenHeight: 640,
    // Never resize the native view: it sits beside the docked chat view.
    dontSetVisibleSize: true,
  })
  assert.deepEqual(cdp.inputScales, [616 / 1024])

  // Idempotent: a second call neither re-measures nor re-applies.
  assert.equal(await page.ensureDesktopViewport(), true)
  assert.equal(cdp.sent.length, 1)

  await page.clearDesktopViewport()
  assert.equal(page.hasDesktopViewport(), false)
  assert.deepEqual(cdp.sent.map((entry) => entry.method), [
    'Emulation.setDeviceMetricsOverride',
    'Emulation.clearDeviceMetricsOverride',
  ])
  // Clearing twice is a no-op.
  await page.clearDesktopViewport()
  assert.equal(cdp.sent.length, 2)
})

test('ensureDesktopViewport leaves a desktop-width pane alone and stops probing', async (t) => {
  enableDesktopViewport(t)
  const { cdp, page } = makeNarrowPanePage()
  let probes = 0
  cdp.evaluatePageFunctionImpl = async () => {
    probes += 1
    return { width: 1280, height: 800 }
  }
  assert.equal(await page.ensureDesktopViewport(), false)
  assert.equal(await page.ensureDesktopViewport(), false)
  assert.equal(probes, 1)
  assert.deepEqual(cdp.sent, [])
})

test('ensureDesktopViewport retries while the pane cannot be measured', async (t) => {
  enableDesktopViewport(t)
  const { cdp, page } = makeNarrowPanePage()
  let probes = 0
  cdp.evaluatePageFunctionImpl = async () => {
    probes += 1
    return probes < 2 ? 'https://example.com/' : { width: 616, height: 778 }
  }
  assert.equal(await page.ensureDesktopViewport(), false)
  assert.equal(await page.ensureDesktopViewport(), true)
  assert.equal(probes, 2)
})

test('ensureDesktopViewport yields to background emulation and to the kill switch', async (t) => {
  enableDesktopViewport(t)
  const background = makeNarrowPanePage()
  await background.page.applyBackgroundEmulation()
  assert.equal(await background.page.ensureDesktopViewport(), false)
  assert.equal(background.cdp.sent.filter((entry) => entry.method === 'Emulation.setDeviceMetricsOverride').length, 1)

  const previous = process.env.INSPECTOR_AGENT_DESKTOP_VIEWPORT
  process.env.INSPECTOR_AGENT_DESKTOP_VIEWPORT = '0'
  try {
    const disabled = makeNarrowPanePage()
    assert.equal(await disabled.page.ensureDesktopViewport(), false)
    assert.deepEqual(disabled.cdp.sent, [])
  } finally {
    if (previous === undefined) delete process.env.INSPECTOR_AGENT_DESKTOP_VIEWPORT
    else process.env.INSPECTOR_AGENT_DESKTOP_VIEWPORT = previous
  }
})

test('a pane resize re-measures the letterbox and drops it once the pane is wide', async (t) => {
  enableDesktopViewport(t)
  let resize: (() => void) | null = null
  let unsubscribed = 0
  const { cdp, page } = makeNarrowPanePage({
    onPaneResize: (listener) => {
      resize = listener
      return () => {
        unsubscribed += 1
      }
    },
  })
  assert.equal(await page.ensureDesktopViewport(), true)
  assert.ok(resize)

  cdp.evaluatePageFunctionImpl = async () => ({ width: 1300, height: 800 })
  resize()
  await new Promise((resolve) => setTimeout(resolve, 400))
  assert.equal(page.hasDesktopViewport(), false)
  assert.deepEqual(cdp.sent.map((entry) => entry.method), [
    'Emulation.setDeviceMetricsOverride',
    'Emulation.clearDeviceMetricsOverride',
  ])

  cdp.evaluatePageFunctionImpl = async () => ({ width: 700, height: 778 })
  resize()
  await new Promise((resolve) => setTimeout(resolve, 400))
  assert.equal(page.hasDesktopViewport(), true)
  assert.equal(page.desktopViewportPlan?.inputScale, 700 / 1024)

  await page.clearDesktopViewport()
  assert.equal(unsubscribed, 1)
})

// Docked chat toggled or a split divider dragged: the shell reports the pane's
// new size (the page cannot see it under the override), so the letterbox is
// re-planned in place — one override update, no clear, no phone-layout flash.
test('a shell-reported pane size re-plans the letterbox in place and drops it once wide', async (t) => {
  enableDesktopViewport(t)
  let resize: PaneResizeListener | null = null
  const { cdp, page } = makeNarrowPanePage({
    onPaneResize: (listener) => {
      resize = listener
      return () => undefined
    },
  })
  assert.equal(await page.ensureDesktopViewport(), true)
  assert.ok(resize)
  // The page must never be asked to re-measure: its metrics are emulated.
  cdp.evaluatePageFunctionImpl = async () => { throw new Error('pane re-measured through the page') }

  resize({ width: 800, height: 778 })
  await new Promise((resolve) => setTimeout(resolve, 400))
  assert.equal(page.hasDesktopViewport(), true)
  assert.equal(page.desktopViewportPlan?.inputScale, 800 / 1024)
  assert.deepEqual(cdp.sent.map((entry) => entry.method), [
    'Emulation.setDeviceMetricsOverride',
    'Emulation.setDeviceMetricsOverride',
  ])
  assert.deepEqual(cdp.inputScales, [616 / 1024, 800 / 1024])

  // Same size again: nothing to do.
  resize({ width: 800, height: 778 })
  await new Promise((resolve) => setTimeout(resolve, 400))
  assert.equal(cdp.sent.length, 2)

  // Chat closed → desktop-width pane → the override goes away.
  resize({ width: 1300, height: 800 })
  await new Promise((resolve) => setTimeout(resolve, 400))
  assert.equal(page.hasDesktopViewport(), false)
  assert.equal(cdp.sent.at(-1)?.method, 'Emulation.clearDeviceMetricsOverride')

  // Chat reopened → narrow again → letterbox comes back from the reported size.
  resize({ width: 616, height: 778 })
  await new Promise((resolve) => setTimeout(resolve, 400))
  assert.equal(page.hasDesktopViewport(), true)
  assert.equal(page.desktopViewportPlan?.inputScale, 616 / 1024)
  await page.clearDesktopViewport()
})

// A wide-pane report racing a slow apply (first claim still applying when the
// user closes the docked chat): the late apply must not re-letterbox the pane.
test('a wide pane reported during an in-flight apply ends with no override', async (t) => {
  enableDesktopViewport(t)
  let resize: PaneResizeListener | null = null
  const { cdp, page } = makeNarrowPanePage({
    onPaneResize: (listener) => {
      resize = listener
      return () => undefined
    },
  })
  // Slower than the 250 ms resize debounce, so the sized refresh runs while
  // the first apply is still in flight (the ordering the race needs).
  const apply = cdp.applyViewportEmulation.bind(cdp)
  cdp.applyViewportEmulation = async (params, inputScale) => {
    await new Promise((resolve) => setTimeout(resolve, 450))
    return apply(params, inputScale)
  }
  const applying = page.ensureDesktopViewport()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.ok(resize)
  resize({ width: 1300, height: 800 })
  await new Promise((resolve) => setTimeout(resolve, 900))
  // Viewport work is serialized: the first apply completes (true) and the
  // queued clear runs after it. The final state is what matters.
  await applying
  assert.equal(page.hasDesktopViewport(), false)
  assert.deepEqual(cdp.sent.map((entry) => entry.method), [
    'Emulation.setDeviceMetricsOverride',
    'Emulation.clearDeviceMetricsOverride',
  ])
  await page.clearDesktopViewport()
})

// Two sized refreshes whose applies overlap (divider dragged twice while the
// override is slow to apply): the later plan must win on the page AND in the
// recorded state; the earlier apply must never clear the newer override.
test('overlapping sized refreshes leave the latest plan applied and recorded', async (t) => {
  enableDesktopViewport(t)
  let resize: PaneResizeListener | null = null
  const { cdp, page } = makeNarrowPanePage({
    onPaneResize: (listener) => {
      resize = listener
      return () => undefined
    },
  })
  assert.equal(await page.ensureDesktopViewport(), true)
  assert.ok(resize)
  cdp.evaluatePageFunctionImpl = async () => { throw new Error('pane re-measured through the page') }
  // Applies outlast the 250 ms debounce so the second refresh starts while the
  // first is still applying.
  const apply = cdp.applyViewportEmulation.bind(cdp)
  cdp.applyViewportEmulation = async (params, inputScale) => {
    await new Promise((resolve) => setTimeout(resolve, 400))
    return apply(params, inputScale)
  }
  resize({ width: 700, height: 778 })
  await new Promise((resolve) => setTimeout(resolve, 300))   // first refresh is applying (700)
  resize({ width: 800, height: 778 })
  await new Promise((resolve) => setTimeout(resolve, 1400))  // both settle
  assert.equal(page.hasDesktopViewport(), true)
  assert.equal(page.desktopViewportPlan?.inputScale, 800 / 1024)
  // The page's last override is the recorded one: no trailing clear, and the
  // final set carries the 800-wide scale.
  const metrics = cdp.sent.filter((entry) => entry.method.includes('DeviceMetricsOverride'))
  assert.equal(metrics.at(-1)?.method, 'Emulation.setDeviceMetricsOverride')
  assert.equal(cdp.inputScales.at(-1), 800 / 1024)
  await page.clearDesktopViewport()
})

// Two sized reports arrive while the FIRST apply is still in flight: both
// refreshes queue behind it, the first one plans from the latest size, the
// second finds nothing to do. Exactly one re-plan, recorded and applied.
test('sized refreshes queued behind a slow first apply coalesce to the latest pane', async (t) => {
  enableDesktopViewport(t)
  let resize: PaneResizeListener | null = null
  const { cdp, page } = makeNarrowPanePage({
    onPaneResize: (listener) => {
      resize = listener
      return () => undefined
    },
  })
  const apply = cdp.applyViewportEmulation.bind(cdp)
  cdp.applyViewportEmulation = async (params, inputScale) => {
    await new Promise((resolve) => setTimeout(resolve, 700))
    return apply(params, inputScale)
  }
  const applying = page.ensureDesktopViewport()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.ok(resize)
  resize({ width: 700, height: 778 })
  await new Promise((resolve) => setTimeout(resolve, 300))
  resize({ width: 800, height: 778 })
  await new Promise((resolve) => setTimeout(resolve, 1900))
  await applying
  assert.equal(page.hasDesktopViewport(), true)
  assert.equal(page.desktopViewportPlan?.inputScale, 800 / 1024)
  assert.deepEqual(cdp.inputScales, [616 / 1024, 800 / 1024])
  assert.deepEqual(cdp.sent.map((entry) => entry.method), [
    'Emulation.setDeviceMetricsOverride',
    'Emulation.setDeviceMetricsOverride',
  ])
  await page.clearDesktopViewport()
})

// A sized refresh is queued behind a slow apply when the tab is released: the
// release disarms the listener, so the refresh no-ops when its turn comes and
// the queued clear leaves the tab with no override.
test('release while a sized refresh is queued ends with no override', async (t) => {
  enableDesktopViewport(t)
  let resize: PaneResizeListener | null = null
  const { cdp, page } = makeNarrowPanePage({
    onPaneResize: (listener) => {
      resize = listener
      return () => undefined
    },
  })
  const apply = cdp.applyViewportEmulation.bind(cdp)
  cdp.applyViewportEmulation = async (params, inputScale) => {
    await new Promise((resolve) => setTimeout(resolve, 600))
    return apply(params, inputScale)
  }
  const applying = page.ensureDesktopViewport()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.ok(resize)
  resize({ width: 700, height: 778 })
  await new Promise((resolve) => setTimeout(resolve, 300))   // refresh is now queued behind the apply
  const releasing = page.clearDesktopViewport()
  await Promise.all([applying, releasing])
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(page.hasDesktopViewport(), false)
  assert.deepEqual(cdp.sent.map((entry) => entry.method), [
    'Emulation.setDeviceMetricsOverride',
    'Emulation.clearDeviceMetricsOverride',
  ])
})

// Release racing a slow apply: the user's tab must not stay letterboxed.
test('clearDesktopViewport during an in-flight apply undoes the override', async (t) => {
  enableDesktopViewport(t)
  const { cdp, page } = makeNarrowPanePage()
  const apply = cdp.applyViewportEmulation.bind(cdp)
  cdp.applyViewportEmulation = async (params, inputScale) => {
    await new Promise((resolve) => setTimeout(resolve, 120))
    return apply(params, inputScale)
  }
  const applying = page.ensureDesktopViewport()
  await new Promise((resolve) => setTimeout(resolve, 10))
  await page.clearDesktopViewport()
  // Viewport work is serialized: the first apply completes (true) and the
  // queued clear runs after it. The final state is what matters.
  await applying
  assert.equal(page.hasDesktopViewport(), false)
  assert.deepEqual(cdp.sent.map((entry) => entry.method), [
    'Emulation.setDeviceMetricsOverride',
    'Emulation.clearDeviceMetricsOverride',
  ])
})

test('a committed restored document whose domcontentloaded wait times out binds as pending instead of throwing', async () => {
  const { cdp, page } = makePage({ kind: 'borrowed' })
  page.markReady()
  cdp.evaluatePageFunctionImpl = async () => 'https://slow.example/app'
  cdp.waitForLoadStateImpl = async () => new Promise<void>(() => undefined)

  await page.prepareForControl({
    expectedUrl: 'https://slow.example/',
    timeoutMs: 60,
    pollIntervalMs: 0,
  })

  assert.equal(page.restoredDocumentPending, true)
})

test('prepareForControl throws when a waiting restored target is destroyed mid-load', async () => {
  const { wc, cdp, page } = makePage({ kind: 'borrowed' })
  page.markReady()
  cdp.evaluatePageFunctionImpl = async () => 'https://slow.example/app'
  cdp.waitForLoadStateImpl = async () => {
    wc.destroy()
    throw new Error('target closed')
  }

  await assert.rejects(
    page.prepareForControl({ expectedUrl: 'https://slow.example/', timeoutMs: 200, pollIntervalMs: 0 }),
    /destroyed while materializing/,
  )
})

test('clearBackgroundEmulation restores viewport override even if focus emulation failed during apply', async () => {
  const { cdp, page } = makePage({ kind: 'owned', presentation: 'headless' })
  page.markReady()
  const originalSendJson = cdp.sendJson.bind(cdp)
  let failFocus = true
  cdp.sendJson = async (method, params) => {
    if (method === 'Emulation.setFocusEmulationEnabled' && failFocus) {
      throw new Error('focus emulation unavailable')
    }
    return originalSendJson(method, params)
  }

  await page.applyBackgroundEmulation()
  assert.equal(page.hasBackgroundEmulation(), true)
  assert.equal(page.hasBackgroundInputEmulation(), false)

  failFocus = false
  await page.clearBackgroundEmulation()
  assert.equal(page.hasBackgroundEmulation(), false)
  assert.ok(cdp.sent.some((entry) => entry.method === 'Emulation.clearDeviceMetricsOverride'))
})

test('demote requested during an in-flight promote conceals cleanly and ends headless', async () => {
  const wc = new FakeWebContents(25)
  const calls: string[] = []
  let markStarted!: () => void
  const projectStarted = new Promise<void>((resolve) => { markStarted = resolve })
  let finishProject!: () => void
  const page = new AgentPage({
    wc: wc.asWebContents(),
    kind: 'owned',
    presentation: 'headless',
    cdp: new FakeCdp(),
    presenter: {
      project: async () => {
        calls.push('project:start')
        markStarted()
        await new Promise<void>((resolve) => { finishProject = resolve })
        calls.push('project:done')
        return true
      },
      conceal: async () => {
        calls.push('conceal')
      },
    },
  })
  page.markReady()

  const promoting = page.promote()
  await projectStarted
  const demoting = page.demote()
  finishProject()
  await Promise.all([promoting, demoting])

  assert.equal(page.presentation, 'headless')
  assert.deepEqual(calls, ['project:start', 'project:done', 'conceal'])
})
