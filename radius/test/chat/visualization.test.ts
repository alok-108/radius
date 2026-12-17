import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { splitVisualizationMarkdown, normalizeVisualizationWidgetState, visualizationExternalUrl, VISUALIZATION_START, VISUALIZATION_END, VISUALIZATION_CSP } from '../../../packages/chat-core/src/visualization.ts'
import { ChatVisualizationStore, readVisualizationFragment } from '../../src/main/lib/chat/chat-visualization-store.ts'
import { openAgentChatDatabase } from '../../src/main/lib/chat/chat-sqlite.ts'
import { SqliteChatTurnJournal } from '../../src/main/lib/chat/chat-turn-journal.ts'
import { buildVisualizationDocument } from '../../../packages/chat-ui/src/visualization/visualization-document.ts'
import { visualizationBackground } from '../../../packages/chat-ui/src/visualization/visualization-theme.ts'

const marker = (path: string) => `${VISUALIZATION_START}${JSON.stringify({ path, mode: 'wide' })}${VISUALIZATION_END}`

test('visualization background follows the owning surface through transparent wrappers', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'getComputedStyle')
  Object.defineProperty(globalThis, 'getComputedStyle', { configurable: true, value: (node: { color: string }) => ({ backgroundColor: node.color }) })
  try {
    const colors: Record<string, number[]> = { 'rgb(255, 255, 255)': [255,255,255,255], 'rgb(0, 0, 0)': [0,0,0,255], 'rgb(245, 243, 240)': [245,243,240,255], 'rgba(0, 0, 0, 0)': [0,0,0,0], transparent: [0,0,0,0], 'rgb(255 255 255 / 50%)': [255,255,255,128], 'color(srgb 0 0 0 / 0)': [0,0,0,0] }
    const context = { fillStyle: '', clearRect() {}, fillRect() {}, getImageData() { return { data: colors[this.fillStyle] } } }
    const ownerDocument = { createElement: () => ({ getContext: () => context }) }
    const root = { color: 'rgb(255, 255, 255)', parentElement: null, ownerDocument }
    const surface = { color: 'rgb(0, 0, 0)', parentElement: root, ownerDocument }
    const wrapper = { color: 'rgba(0, 0, 0, 0)', parentElement: surface, ownerDocument }
    assert.equal(visualizationBackground(wrapper as unknown as Element), 'rgb(0, 0, 0)')
    surface.color = 'rgb(245, 243, 240)'
    assert.equal(visualizationBackground(wrapper as unknown as Element), surface.color)
    surface.color = 'transparent'
    assert.equal(visualizationBackground(wrapper as unknown as Element), root.color)
    wrapper.color = 'color(srgb 0 0 0 / 0)'
    assert.equal(visualizationBackground(wrapper as unknown as Element), root.color)
    surface.color = 'rgb(0, 0, 0)'
    wrapper.color = 'rgb(255 255 255 / 50%)'
    assert.equal(visualizationBackground(wrapper as unknown as Element), 'rgb(128, 128, 128)')
    assert.equal(visualizationBackground(null), undefined)
  } finally {
    if (original) Object.defineProperty(globalThis, 'getComputedStyle', original)
    else Reflect.deleteProperty(globalThis, 'getComputedStyle')
  }
})

test('host canvas color is transported as escaped data and remains an artifact-overridable fallback', () => {
  const assets = { css: '', kit: '<main><!--__INLINE_VISUALIZATION_FRAGMENT__--></main>', bridge: '', calendar: '', lucide: '', floatingCore: '', floatingDom: '' }
  const snapshot = { artifactId: 'canvas', html: '<button>Add</button>', widgetState: null, designState: {} }
  const doc = buildVisualizationDocument(snapshot, assets, 'dark', 80, 'rgb(0, 0, 0)')
  assert.ok(doc.includes('"background":"rgb(0, 0, 0)"'))
  const escaped = buildVisualizationDocument(snapshot, assets, 'dark', 80, '</script><script>bad()</script>')
  assert.ok(!escaped.includes('</script><script>bad()'))
})

test('the visualization document carries its theme, the interaction duration and reduced-motion overrides', () => {
  const assets = { css: '', kit: '<main><!--__INLINE_VISUALIZATION_FRAGMENT__--></main>', bridge: '', calendar: '', lucide: '', floatingCore: '', floatingDom: '' }
  for (const theme of ['light', 'dark'] as const) {
    const document = buildVisualizationDocument({ artifactId: 'button', html: '<button>Add</button>', widgetState: null, designState: {} }, assets, theme)
    assert.ok(document.includes(`data-theme="${theme}"`))
    assert.ok(document.includes('--radius-interaction-duration: 80ms'))
    assert.ok(document.includes('@media(prefers-reduced-motion:reduce)'))
    assert.ok(document.includes('transition:none!important'))
  }
})

test('component scripts and chart styles use the visualize CDN paths without expanding network capabilities', () => {
  const directives = new Map(VISUALIZATION_CSP.split('; ').map(directive => {
    const [name, ...sources] = directive.split(' ')
    return [name, sources]
  }))
  const componentRoot = 'https://persistent.oaistatic.com/plugins/visualize/'
  assert.ok(directives.get('script-src')?.includes(componentRoot))
  assert.ok(directives.get('style-src')?.includes(`${componentRoot}charts/`))
  assert.deepEqual(directives.get('connect-src'), ['blob:', 'data:'])
  for (const name of ['default-src', 'frame-src', 'object-src', 'base-uri', 'form-action']) {
    assert.deepEqual(directives.get(name), ["'none'"])
  }
  for (const [name, sources] of directives) {
    assert.ok(!sources.includes('*') && !sources.includes('https://persistent.oaistatic.com'))
    if (name !== 'script-src' && name !== 'style-src') {
      assert.ok(sources.every(source => !source.includes('persistent.oaistatic.com')))
    }
  }
  const assets = { css: '', kit: '<main><!--__INLINE_VISUALIZATION_FRAGMENT__--></main>', bridge: '', calendar: '', lucide: '', floatingCore: '', floatingDom: '' }
  const document = buildVisualizationDocument({ artifactId: 'component', html: '<section></section>', widgetState: null, designState: {} }, assets, 'light')
  assert.ok(document.includes(`<meta http-equiv="Content-Security-Policy" content="${VISUALIZATION_CSP}">`))
})

test('HTML and script replacement tokens are inserted verbatim into the runtime template', () => {
  const html = '<p>$$ $& $` $\'</p><script>const literal = "$$ $& $` $\'";</script>'
  const assets = { css: '', kit: '<main><!--__INLINE_VISUALIZATION_FRAGMENT__--></main>', bridge: '', calendar: '', lucide: '', floatingCore: '', floatingDom: '' }
  const result = buildVisualizationDocument({ artifactId: 'test', html, widgetState: null, designState: {} }, assets, 'light')
  assert.ok(result.includes(`<main>${html}</main>`))
  assert.equal(result.split(html).length, 2)
})

test('recognizes standalone markers, preserves Markdown and stable keys during streaming', () => {
  const first = splitVisualizationMarkdown(`Before\n\n${marker('/tmp/chart.html')}\n`, true)
  const next = splitVisualizationMarkdown(`Before\n\n${marker('/tmp/chart.html')}\nAfter`, true)
  assert.equal(first[1].kind, 'visualization')
  assert.equal(first[1].key, next[1].key)
  assert.equal(next[2].kind, 'markdown')
  assert.equal(splitVisualizationMarkdown('Before\n' + VISUALIZATION_START + '{"pa', true)[1].kind, 'pending')
  assert.equal(splitVisualizationMarkdown(VISUALIZATION_START + '{"pa', false)[0].kind, 'markdown')
})

test('never executes quoted, inline, fenced, indented, or malformed markers', () => {
  for (const text of [`\`${marker('/tmp/a.html')}\``, `Example ${marker('/tmp/a.html')}`, `> ${marker('/tmp/a.html')}`,
    `    ${marker('/tmp/a.html')}`, `\t${marker('/tmp/a.html')}`, `\`\`\`text\n${marker('/tmp/a.html')}\n\`\`\``,
    `~~~~\n${marker('/tmp/a.html')}\n~~~~`, `${VISUALIZATION_START}{bad}${VISUALIZATION_END}`, marker('/etc/passwd')]) {
    assert.ok(splitVisualizationMarkdown(text).every(part => part.kind === 'markdown'), text)
  }
})

test('rejects invalid state and external URL schemes; private and model fields stay distinct', () => {
  assert.deepEqual(normalizeVisualizationWidgetState({ modelContent: { choice: 3 } }), { modelContent: { choice: 3 }, privateContent: null })
  for (const state of [null, [], { modelContent: NaN }, { modelContent: 'x'.repeat(17000) }, { imageIds: ['x'] }]) {
    assert.throws(() => normalizeVisualizationWidgetState(state))
  }
  for (const href of ['javascript:alert(1)', 'file:///etc/passwd', 'radius://settings', 'data:text/html,hi', 'https://a:b@example.com']) assert.equal(visualizationExternalUrl(href), null)
  assert.equal(visualizationExternalUrl('https://example.com'), 'https://example.com/')
})

test('artifact snapshots survive source changes/deletion and store reconstruction, scoped by conversation and source', () => {
  const dir = mkdtempSync(join(tmpdir(), 'radius-viz-'))
  const db = openAgentChatDatabase({ dbPath: join(dir, 'chat.sqlite') })
  try {
    const file = join(dir, 'chart.html')
    writeFileSync(file, '<button>First</button>')
    const store = new ChatVisualizationStore(db)
    const identity = { conversationId: 'chat', sourceId: 'run-1', path: file }
    assert.throws(() => store.load(identity), /not available/)
    const first = store.capture(identity)
    store.saveState({ conversationId: 'chat', artifactId: first.artifactId, widgetState: { modelContent: { choice: 2 }, privateContent: { tab: 'a' } }, designState: { values: { x: 5 } } })
    writeFileSync(file, '<button>Second</button>')
    assert.equal(store.capture(identity).html, '<button>First</button>')
    assert.equal(store.capture({ ...identity, sourceId: 'run-2' }).html, '<button>Second</button>')
    rmSync(file)
    const restored = new ChatVisualizationStore(db).load(identity)
    assert.equal(restored.html, '<button>First</button>')
    assert.deepEqual(restored.widgetState, { modelContent: { choice: 2 }, privateContent: { tab: 'a' } })
    assert.deepEqual(restored.designState, { values: { x: 5 } })
    assert.throws(() => store.saveState({ conversationId: 'other', artifactId: first.artifactId, designState: {} }), /does not belong/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('load recovers an uncaptured artifact from the journaled completed message', () => {
  const dir = mkdtempSync(join(tmpdir(), 'radius-viz-fallback-'))
  const db = openAgentChatDatabase({ dbPath: join(dir, 'chat.sqlite') })
  try {
    const file = join(dir, 'chart.html')
    writeFileSync(file, '<div>Recovered</div>')
    const journal = new SqliteChatTurnJournal(db, join(dir, 'blobs'))
    journal.createTurn({ id: 'turn', conversationId: 'chat', requestId: 'request', model: 'test', createdAt: 1, status: 'running', activeTurnIndex: 0 })
    const message = (seq: number, runId: string, text: string) => ({ protocolVersion: 1, eventId: `message-${seq}`, turnId: 'turn', runId,
      conversationId: 'chat', seq, kind: 'message.completed', createdAt: seq, source: 'test', status: 'completed', payload: { text } }) as never
    journal.appendEvents([message(1, 'run', `Here it is\n${marker(file)}`), message(2, 'other-run', 'A later reply without markers')])
    journal.flushAll()
    // Messages journaled before capture existed have no artifact row yet.
    db.prepare('DELETE FROM chat_visualizations').run()
    const store = new ChatVisualizationStore(db)
    assert.equal(store.load({ conversationId: 'chat', sourceId: 'run', path: file }).html, '<div>Recovered</div>')
    assert.throws(() => store.load({ conversationId: 'chat', sourceId: 'other-run', path: join(dir, 'missing.html') }), /not available/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('completed canonical messages capture artifacts before any renderer loads them and pruning deletes them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'radius-viz-journal-'))
  const db = openAgentChatDatabase({ dbPath: join(dir, 'chat.sqlite') })
  try {
    const file = join(dir, 'chart.html')
    writeFileSync(file, '<div>Saved by the journal</div>')
    const journal = new SqliteChatTurnJournal(db, join(dir, 'blobs'))
    journal.createTurn({ id: 'turn', conversationId: 'chat', requestId: 'request', model: 'test', createdAt: 1, status: 'running', activeTurnIndex: 0 })
    journal.appendEvents([{ protocolVersion: 1, eventId: 'message', turnId: 'turn', runId: 'run', conversationId: 'chat', seq: 1,
      kind: 'message.completed', createdAt: 2, source: 'test', status: 'completed', payload: { text: marker(file) } } as never])
    rmSync(file)
    const store = new ChatVisualizationStore(db)
    assert.equal(store.load({ conversationId: 'chat', sourceId: 'run', path: file }).html, '<div>Saved by the journal</div>')
    journal.flushAll()
    db.prepare('DELETE FROM turns WHERE id = ?').run('turn')
    assert.equal((db.prepare('SELECT count(*) AS n FROM chat_visualizations').get() as { n: number }).n, 0)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('design state persists twenty full Unicode annotations while widget state remains limited to 16 KiB', () => {
  const dir = mkdtempSync(join(tmpdir(), 'radius-viz-design-'))
  const db = openAgentChatDatabase({ dbPath: join(dir, 'chat.sqlite') })
  try {
    const path = join(dir, 'chart.html')
    writeFileSync(path, '<div>Design</div>')
    const identity = { conversationId: 'chat', sourceId: 'run', path }
    const store = new ChatVisualizationStore(db)
    const { artifactId } = store.capture(identity)
    const designState = { values: { accent: '#112233' }, annotations: Array.from({ length: 20 }, () => ({
      label: '界'.repeat(250), selector: '界'.repeat(1000), variant: '界'.repeat(250), note: '界'.repeat(2000),
    })) }
    store.saveState({ conversationId: 'chat', artifactId, designState })
    assert.deepEqual(new ChatVisualizationStore(db).load(identity).designState, designState)
    assert.throws(() => store.saveState({ conversationId: 'chat', artifactId, widgetState: { modelContent: 'x'.repeat(17000) } }), /16 KiB/)
    // Both UTF-8 encoding and JSON syntax count toward the design budget.
    const atLimit = { text: '界'.repeat(87370), pad: '' }
    atLimit.pad = 'x'.repeat(256 * 1024 - Buffer.byteLength(JSON.stringify(atLimit)))
    assert.equal(Buffer.byteLength(JSON.stringify(atLimit)), 256 * 1024)
    store.saveState({ conversationId: 'chat', artifactId, designState: atLimit })
    assert.throws(() => store.saveState({ conversationId: 'chat', artifactId, designState: { ...atLimit, pad: atLimit.pad + 'x' } }), /256 KiB/)
    assert.deepEqual(store.load(identity).designState, atLimit)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('file reader rejects symlinks, documents, invalid UTF-8, and oversized files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'radius-viz-files-'))
  try {
    const file = join(dir, 'chart.html')
    for (const content of ['<!doctype html><p>full document</p>', '<body>body</body>', 'x'.repeat(1_000_001), Buffer.from([0xff])]) {
      writeFileSync(file, content)
      assert.throws(() => readVisualizationFragment(file))
    }
    writeFileSync(file, '<p>Valid</p>')
    symlinkSync(file, join(dir, 'link.html'))
    assert.throws(() => readVisualizationFragment(join(dir, 'link.html')))
    assert.equal(readVisualizationFragment(file), '<p>Valid</p>')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
