import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { ReadableStream, TransformStream, WritableStream } from 'node:stream/web'
import { setTimeout as delay } from 'node:timers/promises'
import { TextDecoder, TextEncoder } from 'node:util'
import { JSDOM, requestInterceptor, VirtualConsole } from 'jsdom'
import { buildNuxChatHtml } from '../../native/macos-settings/import-prototype/build-nux-chat.mjs'

let artifact
test.before(async()=>{artifact=await buildNuxChatHtml()})
test('bundles the real shared chat surface, message, markdown and composer',()=>{
  for(const name of ['chat-surface-layout.tsx','ChatPageShell.tsx','ChatScrollableTranscript.tsx','UserMessage.tsx','SharedAgentItemRenderer.tsx','SharedInterleavedExploreView.tsx','BrowserActivityIcon.tsx','MarkdownMessage.tsx','ChatInput.tsx','TipTapEditor.tsx','T3RuntimePicker.tsx','PageReferenceCard.tsx','AttachmentCard.tsx'])
    assert(artifact.modules.some(path=>path.endsWith(name)),name)
})
test('does not bundle the Radius conversation host or IPC runtime',()=>{
  // These shared modules only describe composer choices; they do not start
  // agents. Keep this exception exact so a new runtime import fails review.
  const presentationModules = [
    '/radius/src/shared/agent-runtime/harness-model-catalog.ts',
    '/radius/src/shared/agent-runtime/harness-model-presentation-policy.ts',
    '/radius/src/shared/cursor/cursor-agent-runtime.ts',
  ]
  const forbidden = artifact.modules.filter(path =>
    /browser-shell-chat-host|settings-router|src\/(?:main|preload)\/|agent-runtime|(?:^|\/)ipc(?:\/|[-.])/.test(path)
    && !presentationModules.some(presentation => path.endsWith(presentation)))
  assert.deepEqual(forbidden, [])
})
test('assistant replay uses the app streaming pipeline and preserves its token animation', () => {
  for (const name of ['SharedAssistantTextView.tsx', 'useStreamingDrain.ts', 'rehypeStreamingTokens.ts'])
    assert(artifact.modules.some(path => path.endsWith(name)), name)
  assert.doesNotMatch(artifact.html, /#nux-chat \*\{animation:none!important/)
  assert.match(artifact.html, /#nux-chat \*:not\(\.streaming-token\)/)
  assert.match(artifact.html, /streaming-token-in/)
})
test('all CSS assets are inline, with no CDN or remote font requests',()=>{
  const css=artifact.html.split('<style>')[1].split('</style>')[0]
  assert(css.includes('.dark'))
  for(const match of css.matchAll(/url\(([^)]*)\)/g))assert(match[1].includes('data:'),match[1].slice(0,80))
  assert.doesNotMatch(css, /@import\b/)
  for (const selector of ['.internal-chat-surface', '.browser-shell-chat-composer-stack', '.t3-composer-control'])
    assert(css.includes(selector), selector)
})
test('CSP authorizes only the built script and denies network, frames, forms and workers',()=>{
  const script=artifact.html.match(/<script>([\s\S]*?)<\/script>/)[1]
  const hash=createHash('sha256').update(script).digest('base64')
  assert(artifact.html.includes(`script-src 'sha256-${hash}'`))
  for(const policy of ["default-src 'none'","connect-src 'none'","frame-src 'none'","form-action 'none'","worker-src 'none'","media-src 'none'","object-src 'none'","base-uri 'none'","img-src data:","font-src data:"])assert(artifact.html.includes(policy))
  assert(!script.includes('process.env.NODE_ENV'), 'browser bundle must resolve the React production environment')
})

// This executes the emitted production script, not a mocked React entry. JSDOM
// does not enforce CSP, inert, or real layout: the policy/markup contracts above
// and the native capture checks cover those separately. Trap side effects here
// so a silently caught bridge/storage/network access still fails the test.
function mountPreview({ theme = 'light', state = 'working', fontsReady = Promise.resolve() } = {}) {
  const accesses = []
  const errors = []
  const deny = (name) => function () {
    accesses.push(name)
    throw new Error(`Unexpected preview side effect: ${name}`)
  }
  const virtualConsole = new VirtualConsole()
  virtualConsole.on('jsdomError', error => errors.push(error.message))
  virtualConsole.on('error', error => errors.push(String(error)))
  const dom = new JSDOM(artifact.html
    .replace('data-radius-theme="light"', `data-radius-theme="${theme}"`)
    .replace('data-radius-chat-state="working"', `data-radius-chat-state="${state}"`), {
    url: 'https://nux-preview.invalid/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    resources: { interceptors: [requestInterceptor(deny('resource request'))] },
    virtualConsole,
    beforeParse(window) {
      Object.assign(window, {
        ReadableStream, TransformStream, WritableStream, TextDecoder, TextEncoder,
        structuredClone: globalThis.structuredClone,
      })
      window.document.fonts = { ready: fontsReady, addEventListener() {}, removeEventListener() {} }
      window.HTMLCanvasElement.prototype.getContext = () => null
      // Transcript growth uses browser scroll anchoring. JSDOM has no layout
      // and reports scrollTo as unimplemented; native checks cover geometry.
      window.scrollTo = () => {}
      window.matchMedia = query => ({
        media: query, matches: false, onchange: null,
        addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
      })
      window.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
      for (const name of ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'Worker', 'SharedWorker', 'open', 'postMessage'])
        window[name] = deny(name)
      for (const name of ['localStorage', 'sessionStorage', 'indexedDB', 'electron', 'ipcRenderer', 'browserShell', 'api', 'webkit', '__electronContentViewPagePostMessage'])
        Object.defineProperty(window, name, { configurable: true, get: deny(name) })
      Object.defineProperty(window.document, 'cookie', { configurable: true, get: deny('cookie read'), set: deny('cookie write') })
      window.navigator.sendBeacon = deny('sendBeacon')
      Object.defineProperty(window.navigator, 'clipboard', { get: deny('clipboard') })
    },
  })
  return { dom, accesses, errors }
}

async function waitForPreview(dom) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (dom.window.document.documentElement.dataset.nuxChatState !== 'loading') return
    await delay(20)
  }
  assert.fail('Preview did not report ready or error')
}

for (const theme of ['light', 'dark']) {
  for (const state of ['working', 'result']) {
    test(`${theme} ${state} renders the production bundle without host, storage or network access`, async () => {
      const { dom, accesses, errors } = mountPreview({ theme, state })
      try {
        await waitForPreview(dom)
        const { document } = dom.window
        assert.deepEqual(errors, [])
        assert.deepEqual(accesses, [])
        const store=dom.window.localStorage
        store.setItem('test-preference','ignored')
        assert.equal(store.getItem('test-preference'),null)
        assert.equal(store.length,0)
        assert.equal(Object.getOwnPropertyDescriptor(dom.window,'localStorage').configurable,false)
        assert.equal(document.title, 'RadiusChatReady')
        assert.equal(document.documentElement.classList.contains('dark'), theme === 'dark')
        assert.equal(document.documentElement.dataset.page, 'chat')
        assert(document.querySelector('#nux-chat[inert] .internal-chat-surface[data-browser-shell-chat-presentation="fullscreen"]'))
        const canvas = document.querySelector('#nux-chat [style*="--chat-page-glow"]')
        assert(canvas, 'preview explicitly configures the shared chat canvas')
        for (const channel of ['primary', 'secondary'])
          for (const stop of ['start', 'mid'])
            for (const suffix of ['', '-dark'])
              assert.equal(canvas.style.getPropertyValue(`--chat-page-glow-${channel}-${stop}${suffix}`), 'transparent',
                'neither theme may fall back to a colored chat glow')
        assert.match(document.querySelector('#nux-chat').textContent, /Look at Greptile’s comments and pls address\./)
        assert.match(document.querySelector('#nux-chat').textContent, state === 'working' ? /Read Greptile’s comments/ : /Greptile flagged two fixes/)
        if (state === 'working') {
          assert(document.querySelector('[data-streaming-style-part="interleaved-root"]'), 'real work-event component is mounted')
          assert(document.querySelector('[data-streaming-style-part="interleaved-button"] img[src^="data:"]'), 'tool event uses the bundled page favicon')
        } else {
          assert.match(document.querySelector('#nux-chat').textContent, /Worked/, 'completed work collapses using the production transcript lifecycle')
        }
        assert(document.querySelector('.ProseMirror'), 'production TipTap editor mounted')
        const action = document.querySelector(`button[aria-label="${state === 'working' ? 'Stop run' : 'Send message'}"]`)
        assert(action, 'production run/send state renders')
        assert.equal(action.disabled, state !== 'working', 'normal stop styling and empty-draft send state')
        action.click() // No-op fixture handlers, even when inert is not enforced by JSDOM.
        assert.equal(document.querySelectorAll('iframe, object, embed, script[src], link[href], img[src]:not([src^="data:"])').length, 0)
        await delay(100)
        assert.deepEqual(errors, [])
        assert.deepEqual(accesses, [])
      } finally {
        dom.window.close()
      }
    })
  }
}

test('working and result update in place without replacing the document or composer', async () => {
  const { dom, accesses, errors } = mountPreview()
  try {
    await waitForPreview(dom)
    const { document } = dom.window
    const editor = document.querySelector('.browser-shell-chat-composer-stack .ProseMirror')
    const surface = document.querySelector('.internal-chat-surface')
    for (const state of ['result', 'working', 'result']) {
      document.documentElement.dataset.radiusChatState = state
      for (let attempt = 0; attempt < 100; attempt++) {
        if (document.querySelector('#nux-chat').textContent.includes(state === 'result' ? 'Greptile flagged two fixes' : 'Read Greptile’s comments')) break
        await delay(10)
      }
      assert.match(document.querySelector('#nux-chat').textContent, state === 'result' ? /Greptile flagged two fixes/ : /Read Greptile’s comments/)
      assert.equal(document.querySelector('.browser-shell-chat-composer-stack .ProseMirror'), editor)
      assert.equal(document.querySelector('.internal-chat-surface'), surface)
      assert.equal(document.title, 'RadiusChatReady')
    }
    assert.deepEqual(accesses, [])
    assert.deepEqual(errors, [])
  } finally { dom.window.close() }
})

test('the completed tool precedes word-by-word streaming without remounting or independent progression', async () => {
  const { dom, accesses, errors } = mountPreview()
  try {
    await waitForPreview(dom)
    const { document } = dom.window
    const root = document.documentElement
    const surface = document.querySelector('.internal-chat-surface')
    const transcript = () => document.querySelector('#nux-chat').textContent
    const answerText = () => document.querySelector('[data-nux-word-reveal]')?.textContent
    root.dataset.radiusChatWords = '0'
    root.dataset.radiusChatState = 'result'
    await delay(80)
    assert.match(transcript(), /Read Greptile’s comments/)
    assert.doesNotMatch(transcript(), /Greptile flagged/)
    for (const [count, expected, absent] of [[1, /Greptile/, /flagged/], [4, /Greptile flagged two fixes/, /Handle empty/], [10, /Handle empty spaces when/, /Keep the selected/]]) {
      root.dataset.radiusChatWords = String(count)
      // Markdown rendering is scheduled by React; wait for the supplied frame,
      // not a fixed wall-clock interval that depends on concurrent build load.
      for (let retry = 0; retry < 100 && !expected.test(answerText() ?? ''); retry++) await delay(20)
      assert.match(answerText(), expected)
      assert.doesNotMatch(answerText(), absent)
      assert(document.querySelector('[data-nux-word-reveal] .streaming-token'), 'app streaming token spans are present during partial response')
      assert.equal(document.querySelector('[data-nux-word-reveal]').closest('[data-streaming-style-part="worked-disclosure-body"]'), null,
        'streaming final-answer text must be outside the collapsed work drawer, as in the app')
      // The production composer's Generating dots may animate independently;
      // assert the assistant markdown itself stays fixed on the supplied word.
      const paused = answerText()
      assert.ok(paused)
      await delay(120)
      assert.equal(answerText(), paused)
      assert.equal(document.querySelector('.internal-chat-surface'), surface)
    }
    delete root.dataset.radiusChatWords
    await delay(80)
    assert.match(transcript(), /run the relevant tests/)
    root.dataset.radiusChatWords = '0'
    await delay(80)
    assert.doesNotMatch(transcript(), /Greptile flagged/)
    assert.deepEqual(accesses, [])
    assert.deepEqual(errors, [])
  } finally { dom.window.close() }
})

test('playback owns work duration, continuous text, caret and drawer folding', async () => {
  const { dom, accesses, errors } = mountPreview()
  try {
    await waitForPreview(dom)
    const { document } = dom.window
    const root = document.documentElement
    root.dataset.radiusChatState = 'result'
    root.dataset.radiusChatWords = '4'
    root.dataset.radiusChatMotion = JSON.stringify({ elapsed: 3, reveal: 0.5, open: 1, caret: false })
    await delay(100)
    assert.match(document.querySelector('[data-streaming-style-part="worked-disclosure-title"]').textContent, /Worked for 3s/)
    assert.equal(document.querySelectorAll('[data-nux-word-tail]').length, 0, 'visible text is never re-masked')
    const text = () => document.querySelector('[data-nux-word-reveal]').textContent
    let previous = text()
    for (const progress of [6, 6.25, 6.5, 6.75, 7]) {
      root.dataset.radiusChatWords = String(progress)
      await delay(80)
      const next = text()
      assert.ok(next.startsWith(previous.trimEnd()), 'streaming only appends; existing words never disappear')
      previous = next
    }
    root.dataset.radiusChatWords = '6.5'
    await delay(80)
    const halfway = text()
    root.dataset.radiusChatWords = '6'
    await delay(80)
    assert.ok(halfway.length > text().length, 'fractional progress reveals characters between whole-word ticks')
    root.dataset.radiusChatWords = '6.5'
    await delay(80)
    assert.equal(text(), halfway, 'seeking reproduces the same text')
    await delay(1100)
    assert.match(document.querySelector('[data-streaming-style-part="worked-disclosure-title"]').textContent, /Worked for 3s/)
    delete root.dataset.radiusChatWords
    root.dataset.radiusChatMotion = JSON.stringify({ elapsed: 7, reveal: 1, open: 0.5, caret: true })
    await delay(100)
    assert.match(document.querySelector('[data-streaming-style-part="worked-disclosure-title"]').textContent, /Worked for 7s/)
    const drawer = document.querySelector('[data-streaming-style-part="worked-disclosure-body"]')
    assert.equal(drawer.style.gridTemplateRows, '0.5fr')
    assert.match(drawer.textContent, /Read Greptile’s comments/)
    root.dataset.radiusChatMotion = JSON.stringify({ elapsed: 7, reveal: 1, open: 0, caret: true })
    await delay(100)
    assert.equal(drawer.style.gridTemplateRows, '0fr')
    assert.equal(drawer.isConnected, true, 'tool activity remains inside the folding drawer')
    assert.deepEqual(accesses, [])
    assert.deepEqual(errors, [])
  } finally { dom.window.close() }
})

test('keystrokes appear in the real composer before Return submits the passive fixture', async () => {
  const { dom, accesses, errors } = mountPreview()
  try {
    await waitForPreview(dom)
    const { document } = dom.window
    const editor = document.querySelector('.browser-shell-chat-composer-stack .ProseMirror')
    const prompt = 'Look at Greptile’s comments and pls address.'
    for (let count = 0; count <= prompt.length; count++) {
      document.documentElement.dataset.radiusChatDraft = prompt.slice(0, count)
      await delay(20)
      for (let retry = 0; retry < 100; retry++) {
        if (editor.textContent === prompt.slice(0, count).trimEnd()) break
        await delay(10)
      }
      // TipTap's HTML parser normalizes trailing whitespace, but the draft
      // retains it and it becomes visible between words on the next key.
      assert.equal(editor.textContent, prompt.slice(0, count).trimEnd())
      assert.equal(document.documentElement.dataset.radiusChatDraft, prompt.slice(0, count))
      assert.equal(document.querySelector('.browser-shell-chat-composer-stack').dataset.nuxTyping, 'true')
      assert.notEqual(document.activeElement, editor, 'the illustrative caret never focuses the real editor')
      assert.equal(document.querySelector('.browser-shell-chat-composer-stack .ProseMirror'), editor)
      assert.doesNotMatch(document.querySelector('#nux-chat').textContent, /Read Greptile’s comments/)
      const shell=document.querySelector('[data-chat-input-shell]')
      const card=shell.querySelector('[data-attachment-card]')
      assert(card, 'production page reference card stays above the draft throughout typing')
      assert.equal(card.querySelector('[data-attachment-card-title]').textContent, 'Pull requests')
      assert.equal(card.querySelector('[data-attachment-card-subtitle]').textContent, 'github.com')
      const favicon=card.querySelector('img')
      assert(favicon.src.startsWith('data:image/png;base64,'), 'bundled GitHub favicon, no resolver/network')
      assert.equal(favicon.className, 'h-6 w-6 rounded-md')
      assert(card.compareDocumentPosition(editor) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING,
        'page card precedes the production editor')
      assert.equal(shell.querySelector('[aria-label="Send message"]').disabled, count === 0,
        'typed draft gets the real enabled send appearance; page alone does not enable send')
      card.querySelector('[aria-label="Remove page reference"]').click()
      assert.equal(shell.querySelector('[data-attachment-card]'),card, 'inert fixture removal is a no-op')
    }
    delete document.documentElement.dataset.radiusChatDraft
    await delay(100)
    assert.equal(document.querySelector('.browser-shell-chat-composer-stack .ProseMirror'), editor)
    assert.equal(editor.textContent, '')
    assert.equal(document.querySelector('.browser-shell-chat-composer-stack').dataset.nuxTyping, undefined,
      'the typing caret disappears when the prompt is submitted')
    assert.match(document.querySelector('#nux-chat').textContent, /Read Greptile’s comments/)
    assert.equal(document.querySelector('[data-chat-input-shell] [data-attachment-card]'),null,
      'sent context leaves the composer, matching production submission')
    assert(document.querySelector('[data-attachment-card]'), 'sent message retains its page reference')
    assert.deepEqual(accesses, [])
    assert.deepEqual(errors, [])
  } finally { dom.window.close() }
})

test('a runtime error cannot be overwritten by the delayed ready signal', async () => {
  let resolveFonts
  const fontsReady = new Promise(resolve => { resolveFonts = resolve })
  const { dom, accesses, errors } = mountPreview({ fontsReady })
  try {
    const { window } = dom
    window.dispatchEvent(new window.ErrorEvent('error', { message: 'injected failure' }))
    resolveFonts()
    await delay(150)
    assert.equal(window.document.documentElement.dataset.nuxChatState, 'error')
    assert.equal(window.document.title, 'RadiusChatFailed')
    assert.deepEqual(errors, [])
    assert.deepEqual(accesses, [])
  } finally {
    dom.window.close()
  }
})
test('working/result and appearance are explicit native document inputs',()=>{
  assert(artifact.html.includes('data-radius-chat-state="working"'))
  assert(artifact.html.includes('data-radius-theme="light"'))
  assert(artifact.html.includes('id="nux-chat" inert'))
  for(const title of ['RadiusChatReady','RadiusChatFailed'])assert(artifact.html.includes(title))
})
