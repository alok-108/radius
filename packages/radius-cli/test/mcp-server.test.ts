import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import test from 'node:test'

import { RadiusCliError } from '../src/client.js'
import { createMcpServer, MCP_MANUAL_TOOL, runMcpServer, type RadiusBrowserLink } from '../src/mcp-server.js'

type Sent = { verb: string; subject?: string; options: Record<string, unknown> }

function fakeLink(handler: (sent: Sent) => unknown): RadiusBrowserLink & { sent: Sent[] } {
  const sent: Sent[] = []
  let closed = false
  return {
    sent,
    get isClosed() { return closed },
    close: () => { closed = true },
    command: async (verb, subject, options) => {
      const entry = { verb, ...(subject ? { subject } : {}), options }
      sent.push(entry)
      return handler(entry)
    },
  }
}

function harness(connect: () => Promise<RadiusBrowserLink>) {
  const written: Array<Record<string, unknown>> = []
  let unavailable = 0
  const server = createMcpServer({
    connect,
    version: '9.9.9',
    write: (message) => { written.push(message) },
    onToolsUnavailable: () => { unavailable += 1 },
  })
  return { server, written, unavailable: () => unavailable }
}

const TOOLS = [{ name: 'browser_open_tab', description: 'open', inputSchema: { type: 'object' } }]

test('initialize negotiates a supported protocol and advertises list changes', async () => {
  const { server, written } = harness(async () => fakeLink(() => ({})))
  await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })
  await server.handle({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } })
  const [first, second] = written.map((message) => message.result as Record<string, unknown>)
  assert.equal(first.protocolVersion, '2025-03-26')
  assert.equal(second.protocolVersion, '2025-06-18')
  assert.deepEqual(first.capabilities, { tools: { listChanged: true } })
  assert.match(String(first.instructions), /signed-in|sign-ins/)
})

test('tools/list relays the app list after the manual tool', async () => {
  const link = fakeLink((sent) => sent.verb === 'tools' ? { tools: TOOLS, instructions: 'MANUAL' } : {})
  const { server, written } = harness(async () => link)
  await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  const tools = (written[0].result as { tools: Array<{ name: string }> }).tools
  assert.deepEqual(tools.map((tool) => tool.name), [MCP_MANUAL_TOOL, 'browser_open_tab'])
  // The manual came with the list: reading it costs no second request.
  await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: MCP_MANUAL_TOOL } })
  assert.deepEqual(written[1].result, { content: [{ type: 'text', text: 'MANUAL' }] })
  assert.deepEqual(link.sent.map((entry) => entry.verb), ['tools'])
})

test('tools/list with Radius closed lists nothing, then notifies once it can answer', async () => {
  const { server, written, unavailable } = harness(async () => {
    throw new RadiusCliError('RADIUS_NOT_RUNNING', 'Radius is not running')
  })
  await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  assert.deepEqual(written[0].result, { tools: [] })
  assert.equal(unavailable(), 1)
  server.notifyToolsChanged()
  server.notifyToolsChanged()
  assert.deepEqual(written.slice(1), [{ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }])
})

test('tools/call opens one session and reuses it', async () => {
  const link = fakeLink((sent) => {
    if (sent.verb === 'session-open') return { sessionId: 'session-1' }
    if (sent.verb === 'call') return { content: [{ type: 'text', text: `ran ${String(sent.options.name)}` }] }
    return {}
  })
  const { server, written } = harness(async () => link)
  await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_observe', arguments: { screenshot: false } } })
  await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'browser_run', arguments: { code: '1' } } })
  assert.deepEqual(link.sent.map((entry) => entry.verb), ['session-open', 'call', 'call'])
  assert.deepEqual(link.sent[1], { verb: 'call', subject: 'session-1', options: { name: 'browser_observe', arguments: { screenshot: false } } })
  assert.deepEqual(written.map((message) => message.id), [1, 2])
  assert.equal((written[1].result as { content: Array<{ text: string }> }).content[0].text, 'ran browser_run')
})

test('a dropped session is reopened once, and errors come back as tool errors', async () => {
  let opened = 0
  const link = fakeLink((sent) => {
    if (sent.verb === 'session-open') {
      opened += 1
      return { sessionId: `session-${opened}` }
    }
    if (sent.verb === 'call' && sent.subject === 'session-1') {
      throw new RadiusCliError('INVALID_REQUEST', 'Unknown browser session; open a new one')
    }
    if (sent.verb === 'call' && sent.options.name === 'browser_tabs') {
      throw new RadiusCliError('OUTSIDE_AGENTS_DISABLED', 'Agents outside Radius are not allowed', { hint: 'The user turns it on with: radius browser enable' })
    }
    return { content: [{ type: 'text', text: 'ok' }] }
  })
  const { server, written } = harness(async () => link)
  await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_observe' } })
  assert.equal(opened, 2)
  assert.deepEqual(written[0].result, { content: [{ type: 'text', text: 'ok' }] })
  await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'browser_tabs' } })
  const failed = written[1].result as { isError: boolean; content: Array<{ text: string }> }
  assert.equal(failed.isError, true)
  assert.match(failed.content[0].text, /OUTSIDE_AGENTS_DISABLED/)
  assert.match(failed.content[0].text, /radius browser enable/)
})

test('unknown methods fail; notifications get no answer', async () => {
  const { server, written } = harness(async () => fakeLink(() => ({})))
  await server.handle({ jsonrpc: '2.0', method: 'notifications/initialized' })
  await server.handle({ jsonrpc: '2.0', id: 7, method: 'resources/list' })
  assert.deepEqual(written, [{ jsonrpc: '2.0', id: 7, error: { code: -32601, message: 'Method not found: resources/list' } }])
})

test('parallel first calls share one connection and one browser session', async () => {
  let connects = 0
  let opens = 0
  const link = fakeLink(async (sent) => {
    if (sent.verb === 'session-open') {
      opens += 1
      await new Promise((resolve) => setTimeout(resolve, 10))
      return { sessionId: `s${opens}` }
    }
    return { content: [{ type: 'text', text: String(sent.subject) }] }
  })
  const { server, written } = harness(async () => {
    connects += 1
    await new Promise((resolve) => setTimeout(resolve, 10))
    return link
  })
  await Promise.all([1, 2, 3].map((id) => server.handle({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'browser_tabs' } })))
  assert.equal(connects, 1)
  assert.equal(opens, 1)
  assert.deepEqual(written.map((message) => (message.result as { content: Array<{ text: string }> }).content[0].text), ['s1', 's1', 's1'])
})

test('close drops the connection at once, even with a call still running', async () => {
  let finish: (value: unknown) => void = () => undefined
  const link = fakeLink((sent) => sent.verb === 'session-open'
    ? { sessionId: 's1' }
    : new Promise((resolve) => { finish = resolve }))
  const { server } = harness(async () => link)
  const pending = server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_run' } })
  await new Promise((resolve) => setTimeout(resolve, 10))
  server.close()
  assert.equal(link.isClosed, true)
  finish({ content: [] })
  await pending
})

test('notifyToolsChanged is ignored after close and array arguments normalize to an empty object', async () => {
  const link = fakeLink((sent) => {
    if (sent.verb === 'session-open') return { sessionId: 's1' }
    if (sent.verb === 'tools') throw new RadiusCliError('RADIUS_NOT_RUNNING', 'Radius is not running')
    return { content: [{ type: 'text', text: JSON.stringify(sent.options.arguments) }] }
  })
  const { server, written } = harness(async () => link)
  await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_tabs', arguments: ['bad'] as unknown as Record<string, unknown> } })
  assert.equal((written[0].result as { content: Array<{ text: string }> }).content[0].text, '{}')

  await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  server.close()
  server.notifyToolsChanged()
  assert.equal(written.some((msg) => msg.method === 'notifications/tools/list_changed'), false)
})

test('close while connect is pending closes the late connection and surfaces a shutdown tool error', async () => {
  let resolveConnect: (link: RadiusBrowserLink) => void = () => undefined
  const lateLink = fakeLink(() => ({}))
  const { server, written } = harness(() => new Promise((resolve) => { resolveConnect = resolve }))

  const pending = server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_tabs' } })
  await new Promise((resolve) => setTimeout(resolve, 10))
  server.close()
  resolveConnect(lateLink)
  await pending

  assert.equal(lateLink.isClosed, true)
  const result = written[0].result as { isError?: boolean; content: Array<{ text: string }> }
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /not running/i)
})

test('runMcpServer poller handles canReachRadius rejections without crashing and stops cleanly on EOF', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const lines: Array<Record<string, unknown>> = []
  let buffer = ''
  stdout.setEncoding('utf8')
  stdout.on('data', (chunk: string) => {
    buffer += chunk
    for (;;) {
      const nl = buffer.indexOf('\n')
      if (nl < 0) break
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      if (line) lines.push(JSON.parse(line) as Record<string, unknown>)
    }
  })

  let pollAttempts = 0
  const runPromise = runMcpServer({
    version: '9.9.9',
    stdin,
    stdout,
    pollIntervalMs: 15,
    connect: async () => {
      throw new RadiusCliError('RADIUS_NOT_RUNNING', 'Radius is not running')
    },
    canReachRadius: async () => {
      pollAttempts += 1
      if (pollAttempts === 1) {
        throw new Error('transient socket error')
      }
      return pollAttempts >= 2
    },
  })

  stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`)
  await new Promise((resolve) => setTimeout(resolve, 80))
  stdin.end()
  await runPromise

  assert.equal(pollAttempts, 2)
  assert.deepEqual(lines[0], { jsonrpc: '2.0', id: 1, result: { tools: [] } })
  assert.deepEqual(lines[1], { jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
})
