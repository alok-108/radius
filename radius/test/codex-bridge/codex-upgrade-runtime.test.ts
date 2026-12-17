import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { RuntimeAgentCanonicalEventInput } from '../../src/main/lib/agent-runtime/extensions/types.ts'
import { CodexAppServerClient, type CodexJsonRpcMessage } from '../../src/main/lib/codex/app-server-client.ts'
import { CodexCanonicalEventNormalizer } from '../../src/main/lib/codex/codex-canonical-events.ts'
import { readCodexRecoveryHistory, recoveryHistoryInput } from '../../src/main/lib/codex/thread-recovery.ts'
import { openChatTurnJournal } from '../../src/main/lib/chat/chat-turn-journal.ts'
import { CodexCommandOutputStore, type CommandOutputArchive } from '../../src/main/lib/codex/command-output-store.ts'
import { CodexRecoveryHistoryStore, MAX_RECOVERY_SEED_CHARACTERS } from '../../src/main/lib/codex/recovery-history-store.ts'
import { CodexRecoveryImageStore } from '../../src/main/lib/codex/recovery-images.ts'

// Explicitly opt in with the pinned executable. All model responses come from
// loopback and CODEX_HOME is isolated; no credentials or live inference are used.
const binary = process.env.RADIUS_CODEX_UPGRADE_TEST_BINARY
type FixtureEvent = Record<string, unknown>
const shellQuote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`

function message(id: string, text: string, phase: 'partial_answer' | 'final_answer') {
  return { id, type: 'message', role: 'assistant', status: 'completed', phase,
    content: [{ type: 'output_text', text, annotations: [] }] }
}

function completedResponse(id: string, items: FixtureEvent[]): FixtureEvent[] {
  return [
    { type: 'response.created', response: { id, status: 'in_progress', output: [] } },
    ...items.flatMap((item, index) => [
      { type: 'response.output_item.added', output_index: index, item: { ...item, status: 'in_progress' } },
      ...(item.type === 'message' ? [{ type: 'response.output_text.delta', item_id: item.id,
        output_index: index, content_index: 0, delta: (item.content as { text: string }[])[0].text }] : []),
      { type: 'response.output_item.done', output_index: index, item },
    ]),
    { type: 'response.completed', response: { id, status: 'completed', output: items,
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
  ]
}

async function fixture(t: TestContext, responseEvents: (requestIndex: number) => FixtureEvent[] | { httpError: FixtureEvent }) {
  const { RadiusAgentEventReducer } = await import('@inspector/chat-core')
  const { createCanonicalRadiusAgentEvent } = await import('@inspector/chat-core/agent/canonical-radius-events')
  const root = await mkdtemp(join(tmpdir(), 'radius-codex-upgrade-'))
  const journal = openChatTurnJournal({ dbPath: join(root, 'journal.sqlite') })
  const requests: unknown[] = []
  const server = createServer(async (request, response) => {
    if (!request.url?.endsWith('/responses')) {
      response.writeHead(404).end()
      return
    }
    let body = ''
    for await (const chunk of request) body += chunk
    requests.push(JSON.parse(body))
    const result = responseEvents(requests.length)
    if (!Array.isArray(result)) {
      response.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify(result.httpError))
      return
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const event of result) {
      response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    }
    response.end()
  })
  const clients: CodexAppServerClient[] = []
  t.after(async () => {
    journal.flushAll()
    for (const client of clients) {
      const exited = once(client, 'exit')
      client.close()
      await exited
    }
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    // Native background plugin setup can briefly finish writing after exit.
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const home = join(root, 'codex-home')
  await mkdir(home)
  await writeFile(join(home, 'config.toml'), `model = "gpt-5.4"
model_provider = "upgrade-fixture"
[model_providers.upgrade-fixture]
name = "Upgrade fixture"
base_url = "http://127.0.0.1:${address.port}/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
stream_max_retries = 2
request_max_retries = 0
`)
  const client = new CodexAppServerClient({ command: binary, cwd: root, env: {
    // Guest/host login-shell setup must not pollute the deterministic tool output.
    PATH: process.env.PATH, HOME: root, ZDOTDIR: root, CODEX_HOME: home,
    RADIUS_HOME: join(root, 'radius-home'), OTEL_SDK_DISABLED: 'true',
  } })
  clients.push(client)
  client.on('error', () => {})
  await client.initialize()
  const { thread } = await client.request<{ thread: { id: string } }>('thread/start', {
    cwd: root, approvalPolicy: 'never', sandbox: 'read-only',
    dynamicTools: [{ name: 'upgrade_probe', description: 'Synthetic compatibility check',
      inputSchema: { type: 'object', properties: {} } }],
  })
  const notifications: CodexJsonRpcMessage[] = []
  const normalizer = new CodexCanonicalEventNormalizer('upgrade-audit')
  const reducer = new RadiusAgentEventReducer()
  journal.createTurn({ id: 'audit-turn', conversationId: thread.id, requestId: 'audit', status: 'running',
    model: 'gpt-5.4', activeTurnIndex: 0, createdAt: Date.now() })
  let seq = 0
  const canonical = (event: RuntimeAgentCanonicalEventInput) => {
    const receipt = journal.fileBackEventImages(createCanonicalRadiusAgentEvent({ conversationId: thread.id, turnId: 'audit-turn',
      runId: 'upgrade-audit', source: 'codex-bridge', ...event, seq: ++seq }))
    journal.appendEvents([receipt])
    reducer.apply([receipt])
    return receipt
  }
  const receipts = [canonical({ kind: 'turn.started', payload: {} })]
  const done = new Promise<CodexJsonRpcMessage>((resolve) => {
    client.on('notification', (event) => {
      const params = event.params as { threadId?: string } | undefined
      if (params?.threadId && params.threadId !== thread.id) return
      notifications.push(event)
      for (const normalized of normalizer.normalize(event)) receipts.push(canonical(normalized))
      if (event.method === 'turn/completed') resolve(event)
    })
  })
  return { client, root, journal, threadId: thread.id, notifications, requests, reducer, receipts, done, RadiusAgentEventReducer,
    start: () => client.request('turn/start', { threadId: thread.id,
      input: [{ type: 'text', text: 'Synthetic compatibility check', text_elements: [] }] }) }
}

test('bundled app-server keeps partial answers nonterminal through tool execution and history', {
  skip: !binary, timeout: 60_000,
}, async (t) => {
  const partialText = 'Stable partial answer.'
  const finalText = 'Finished after the tool.'
  const f = await fixture(t, (index) => completedResponse(`response-${index}`, index === 1 ? [
    message('partial', partialText, 'partial_answer'),
    { type: 'function_call', id: 'probe', call_id: 'probe', name: 'upgrade_probe', arguments: '{}' },
  ] : [message('final', finalText, 'final_answer')]))
  let calls = 0
  f.client.onServerRequest('item/tool/call', () => {
    calls += 1
    assert.equal(f.reducer.getState().terminalStatus, 'running')
    assert.ok(f.receipts.some((event) => event.kind === 'message.completed'
      && event.payload.phase === 'partial_answer' && event.payload.text === partialText))
    assert.equal(f.notifications.some((event) => event.method === 'turn/completed'), false)
    return { success: true, contentItems: [{ type: 'inputText', text: 'Synthetic tool completed.' }] }
  })
  await f.start()
  const completed = await f.done
  assert.equal((completed.params as { turn: { status: string } }).turn.status, 'completed')
  assert.equal(calls, 1)
  assert.equal(f.requests.length, 2)
  for (const phase of ['partial_answer', 'final_answer']) {
    assert.ok(f.receipts.some((event) => event.kind === 'message.delta' && event.payload.phase === phase))
  }
  assert.equal(f.reducer.getState().terminalStatus, 'running', 'only the runner completes the turn, not a message item')
  const history = await readCodexRecoveryHistory(f.client, f.threadId)
  assert.ok(history.items.some((item) => item.type === 'agentMessage' && item.phase === 'partial_answer' && item.text === partialText))
  assert.ok(history.items.some((item) => item.type === 'agentMessage' && item.phase === 'final_answer' && item.text === finalText))
  const replay = new f.RadiusAgentEventReducer()
  replay.apply(f.receipts)
  assert.deepEqual(replay.getState().agentItems.filter((item) => item.kind === 'assistant'),
    f.reducer.getState().agentItems.filter((item) => item.kind === 'assistant'))
  assert.deepEqual(replay.getState().tools, f.reducer.getState().tools)
})

test('bundled app-server can exceed the provider image limit within one native tool loop', {
  skip: !binary, timeout: 60_000,
}, async (t) => {
  const batches = [6, 6, 8, 4, 12, 12, 5]
  const failure = 'Exceeded maximum number of images (50) allowed in the request.'
  const f = await fixture(t, (index) => index <= batches.length
    ? completedResponse(`images-${index}`, Array.from({ length: batches[index - 1] }, (_, offset) => ({
      type: 'function_call', id: `image-${index}-${offset}`, call_id: `image-${index}-${offset}`,
      name: 'view_image', arguments: JSON.stringify({ path: imagePath }),
    })))
    : { httpError: { error: { message: failure, type: 'invalid_request_error', param: 'input', code: null } } })
  const imagePath = join(f.root, 'probe.png')
  await writeFile(imagePath, Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64'))
  await f.start()
  const completed = await f.done
  const turn = (completed.params as { turn: { status: string; error: { message: string } } }).turn
  assert.equal(turn.status, 'failed')
  assert.ok(turn.error.message.includes(failure), turn.error.message)
  function imageCount(value: unknown): number {
    if (Array.isArray(value)) return value.reduce((total, item) => total + imageCount(item), 0)
    if (!value || typeof value !== 'object') return 0
    const record = value as Record<string, unknown>
    return (record.type === 'input_image' ? 1 : 0) + Object.values(record).reduce<number>((total, item) => total + imageCount(item), 0)
  }
  assert.deepEqual(f.requests.map(imageCount), [0, 6, 12, 20, 24, 36, 48, 53],
    JSON.stringify((f.requests[1] as { input: unknown[] }).input.slice(-6)))
  assert.equal(f.notifications.some((event) => event.method === 'thread/compacted'), false)
  assert.equal(f.notifications.filter((event) => event.method === 'turn/started').length, 1)
  const errors = f.notifications.filter((event) => event.method === 'error')
  assert.equal(errors.length, 1, 'the count-limit rejection fails terminally without image-pruning recovery')
  assert.equal((errors[0].params as { willRetry: boolean }).willRetry, false)
})

test('bundled app-server recovers image-limit history into a text-only seed without replaying image tools', {
  skip: !binary, timeout: 60_000,
}, async (t) => {
  const batches = [6, 6, 8, 4, 12, 12, 5]
  const failure = 'Exceeded maximum number of images (50) allowed in the request.'
  const f = await fixture(t, (index) => {
    if (index === 8) return { httpError: { error: { message: failure, type: 'invalid_request_error', param: 'input', code: null } } }
    if (index > 8) return completedResponse(`recovered-${index}`, [message('recovered', 'Continued from completed work.', 'final_answer')])
    return completedResponse(`images-${index}`, Array.from({ length: batches[index - 1] }, (_, offset) => ({
      type: 'function_call', id: `image-${index}-${offset}`, call_id: `image-${index}-${offset}`,
      name: 'view_image', arguments: JSON.stringify({ path: imagePath }),
    })))
  })
  const imagePath = join(f.root, 'probe.png')
  await writeFile(imagePath, Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64'))
  await f.start()
  const failed = (await f.done).params as { turn: { status: string } }
  assert.equal(failed.turn.status, 'failed')
  const source = await readCodexRecoveryHistory(f.client, f.threadId, { conversationId: 'images', archiveImages: true })
  assert.equal(source.items.filter((item) => item.type === 'imageView').length, 53)
  assert.ok(source.text.includes(imagePath))
  const { thread } = await f.client.request<{ thread: { id: string } }>('thread/start', {
    cwd: f.root, approvalPolicy: 'never', sandbox: 'read-only',
  })
  const completed = new Promise<CodexJsonRpcMessage>((resolve) => {
    const receive = (event: CodexJsonRpcMessage) => {
      if (event.method !== 'turn/completed' || (event.params as { threadId?: string })?.threadId !== thread.id) return
      f.client.off('notification', receive)
      resolve(event)
    }
    f.client.on('notification', receive)
  })
  await f.client.request('turn/start', { threadId: thread.id, clientUserMessageId: 'image-recovery-seed',
    input: [recoveryHistoryInput(source.text), { type: 'text', text: 'Continue from the last completed step.', text_elements: [] }] })
  assert.equal(((await completed).params as { turn: { status: string } }).turn.status, 'completed')
  assert.equal(f.requests.length, 9)
  const input = (f.requests[8] as { input: unknown[] }).input
  const serialized = JSON.stringify(input)
  assert.ok(serialized.includes(imagePath) && serialized.includes('Synthetic compatibility check'))
  assert.doesNotMatch(serialized, /"type":"input_image"|"type":"function_call"/)
  const original = await readCodexRecoveryHistory(f.client, f.threadId)
  assert.equal(original.text, source.text, 'the original native history remains intact')
})

test('bundled app-server continues oversized archived history and can read saved results', {
  skip: !binary, timeout: 60_000,
}, async (t) => {
  let archivePath = ''
  let archiveLine = 0
  const readArchive = 'const lines=require("node:fs").readFileSync(process.argv[1],"utf8").split("\\n"); '
    + 'const value=JSON.parse(lines[Number(process.argv[2])-1]).aggregatedOutput; '
    + 'console.log("ARCHIVE_ITEMS="+lines.length); '
    + 'console.log("ARCHIVE_FIELD_SHA256="+require("node:crypto").createHash("sha256").update(value).digest("hex"))'
  const f = await fixture(t, (index) => completedResponse(`archive-${index}`, index === 1 ? [
    { type: 'function_call', id: 'read-archive', call_id: 'read-archive', name: 'exec_command',
      arguments: JSON.stringify({ cmd: `${shellQuote(process.execPath)} -e ${shellQuote(readArchive)} ${shellQuote(archivePath)} ${archiveLine}`,
        login: false, max_output_tokens: 100 }) },
  ] : [message('continued', 'Continued after reading the saved completed work.', 'final_answer')]))
  const sourceItems = [
    { type: 'userMessage', content: [{ type: 'text', text: 'Continue the completed work.' }] },
    ...Array.from({ length: 604 }, (_, i) => ({ type: 'commandExecution', id: `completed-${i}`,
      command: 'already-ran', aggregatedOutput: 'x'.repeat(9_000), exitCode: 0 })),
  ]
  // An optional private local capture exercises incident data without committing
  // it or sending it to a provider. Inference remains the loopback fixture above.
  const capturePath = process.env.RADIUS_CODEX_RECOVERY_HISTORY_CAPTURE
  const capture = capturePath ? JSON.parse(await readFile(capturePath, 'utf8')) : null
  const before = JSON.stringify(capture ?? sourceItems)
  let page = 0
  const sourceClient = { request: async (method: string) => capture
    ? method === 'thread/read' ? capture.response : capture.pages[page++]
    : { thread: { id: 'oversized-source', turns: [{ items: sourceItems }] } }
  } as Parameters<typeof readCodexRecoveryHistory>[0]
  const history = await readCodexRecoveryHistory(sourceClient, capture?.response.thread.id ?? 'oversized-source', {
    conversationId: 'oversized-fixture', archiveImages: true,
    historyStore: new CodexRecoveryHistoryStore(join(f.root, 'history')),
    imageStore: new CodexRecoveryImageStore(join(f.root, 'images')),
    store: new CodexCommandOutputStore(join(f.root, 'outputs')),
  })
  const [header, ...entries] = history.text.split('\n').map(line => JSON.parse(line))
  archivePath = header.path
  const archivedText = await readFile(archivePath, 'utf8')
  const archived = archivedText.split('\n').map(line => JSON.parse(line))
  const referenced = entries.find(item => item.aggregatedOutput?.archiveField === 'aggregatedOutput')
  assert.ok(referenced, 'verbose native outputs are replaced at field level before excerpt selection')
  archiveLine = referenced.archiveLine
  const output = archived[archiveLine - 1].aggregatedOutput
  assert.equal(typeof output, 'string')
  const outputHash = createHash('sha256').update(output).digest('hex')
  assert.ok(history.text.length <= MAX_RECOVERY_SEED_CHARACTERS)
  assert.ok(archivedText.length > 2_000_000)
  assert.equal(archived.length, history.items.length)
  assert.equal(header.includedItems, entries.length)
  assert.deepEqual(entries.map(item => item.archiveLine), entries.map(item => item.archiveLine).sort((a, b) => a - b))
  assert.equal(JSON.stringify(capture ?? sourceItems), before)
  await f.client.request('turn/start', { threadId: f.threadId, clientUserMessageId: 'large-history-seed',
    input: [recoveryHistoryInput(history.text), { type: 'text', text: 'Continue the interrupted task.', text_elements: [] }] })
  assert.equal(((await f.done).params as { turn: { status: string } }).turn.status, 'completed')
  assert.equal(f.requests.length, 2, 'only the new archive read runs; earlier tools are not replayed')
  const request = JSON.stringify(f.requests[0])
  assert.ok(request.includes(archivePath))
  assert.doesNotMatch(request, /"type":"input_image"/)
  assert.ok(JSON.stringify(f.requests[1]).includes(`ARCHIVE_ITEMS=${history.items.length}`), 'native tools can read the complete saved history')
  assert.ok(JSON.stringify(f.requests[1]).includes(`ARCHIVE_FIELD_SHA256=${outputHash}`), 'the native tool retrieves the exact saved field through its reference')
  t.diagnostic(JSON.stringify({ pages: page, readableItems: history.items.length,
    archiveCharacters: archivedText.length, seedCharacters: history.text.length, includedItems: entries.length,
    fieldReferences: entries.reduce((count, item) => count + Object.values(item).filter(value =>
      value && typeof value === 'object' && 'archiveField' in value).length, 0),
    sourceUnchanged: true, completed: true, nativeArchiveReadVerified: true, replayedTools: 0 }))
  const saved = await readCodexRecoveryHistory(f.client, f.threadId, {
    conversationId: 'oversized-fixture', historyStore: new CodexRecoveryHistoryStore(join(f.root, 'history')),
    store: new CodexCommandOutputStore(join(f.root, 'outputs')),
  })
  assert.ok(saved.items.some(item => item.type === 'userMessage' && item.clientId === 'large-history-seed'))
})

test('bundled app-server command output is archived before native and Radius persistence caps', {
  skip: !binary, timeout: 60_000,
}, async (t) => {
  const output = `START${'x'.repeat(250_000)}END\n`
  const f = await fixture(t, (index) => completedResponse(`large-output-${index}`, index === 1 ? [
    { type: 'function_call', id: 'exec-output', call_id: 'exec-output', name: 'exec_command',
      arguments: JSON.stringify({ cmd: `${shellQuote(process.execPath)} -e 'console.log("START" + "x".repeat(250000) + "END")'`,
        login: false, max_output_tokens: 300_000 }) },
  ] : [message('final', 'Command completed.', 'final_answer')]))
  await f.start()
  await f.done
  const command = f.receipts.find((event) => event.kind === 'tool.completed' && event.payload.toolName === 'CodexCommandExec')
  assert.ok(command, 'the real app-server executed the native command')
  const success = (command.payload.result as { success: { stdout: string; outputArchive: CommandOutputArchive } }).success
  assert.ok(success.outputArchive, 'live output was saved before either persistence cap')
  assert.equal(await readFile(success.outputArchive.path, 'utf8'), output)
  assert.ok(success.stdout.length < 34_000)
  f.journal.completeTurn('audit-turn', 'completed')
  const saved = f.journal.getConversationTurns(f.threadId)[0].events.find((event) => event.eventId === command.eventId)
  assert.deepEqual(saved?.payload.result, command.payload.result)
  const history = await readCodexRecoveryHistory(f.client, f.threadId, {
    conversationId: f.threadId, store: new CodexCommandOutputStore(join(f.root, 'codex-command-output')),
  })
  const nativeCommand = history.items.find((item) => item.type === 'commandExecution')
  assert.deepEqual(nativeCommand?.outputArchive, success.outputArchive)
})

test('bundled app-server reports incomplete responses as terminal failures with usage and no retry', {
  skip: !binary, timeout: 60_000,
}, async (t) => {
  const f = await fixture(t, (index) => [
    ...completedResponse(`incomplete-${index}`, [message('partial', 'Answer stopped at the limit.', 'partial_answer')]).slice(0, -1),
    { type: 'response.incomplete', response: { id: `incomplete-${index}`, status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
      usage: { input_tokens: 120, output_tokens: 30, total_tokens: 150 } } },
  ])
  await f.start()
  const completed = await f.done
  const turn = (completed.params as { turn: { status: string; error: { message: string } } }).turn
  assert.equal(turn.status, 'failed')
  assert.match(turn.error.message, /max_output_tokens/)
  assert.equal(f.requests.length, 1, '0.164 does not retry incomplete responses even with stream retries enabled')
  const errors = f.notifications.filter((event) => event.method === 'error')
  assert.equal(errors.length, 1)
  assert.equal((errors[0].params as { willRetry: boolean }).willRetry, false)
  assert.equal(f.reducer.getState().terminalStatus, 'failed')
  const errorItem = f.reducer.getState().agentItems.find((item) => item.kind === 'error')
  assert.ok(errorItem?.kind === 'error')
  assert.equal(errorItem.details?.reason, 'max_output_tokens')
  assert.match(String(errorItem.details?.guidance), /Send “Continue”/)
  const usage = f.receipts.find((event) => event.kind === 'context.updated')
  assert.ok(usage)
  const providerUsage = usage.payload.providerUsage as { total: { totalTokens: number }; last: { totalTokens: number } }
  // Incomplete usage updates cumulative billing totals, not the last successful
  // context window. Substituting totals for occupancy would inflate the meter.
  assert.equal(providerUsage.total.totalTokens, 150)
  assert.equal(providerUsage.last.totalTokens, 0)
})

test('bundled app-server delivers parallel dynamic calls before either response is available', {
  skip: !binary, timeout: 60_000,
}, async (t) => {
  const ids = ['parallel-a', 'parallel-b']
  const f = await fixture(t, (index) => completedResponse(`parallel-${index}`, index === 1
    ? ids.map((id) => ({ type: 'function_call', id, call_id: id, name: 'upgrade_probe', arguments: '{}' }))
    : [message('final', 'Both tools completed.', 'final_answer')]))
  const pending: { callId: string; resolve: (result: unknown) => void }[] = []
  f.client.onServerRequest('item/tool/call', (params) => new Promise((resolve) => {
    const callId = (params as { callId: string }).callId
    pending.push({ callId, resolve })
    if (pending.length === 2) {
      for (const call of [...pending].reverse()) call.resolve({ success: true,
        contentItems: [{ type: 'inputText', text: `Result for ${call.callId}` }] })
    }
  }))
  await f.start()
  const completed = await f.done
  assert.equal((completed.params as { turn: { status: string } }).turn.status, 'completed')
  assert.deepEqual(pending.map((call) => call.callId).sort(), ids)
  assert.equal(f.requests.length, 2)
  const tools = f.reducer.getState().tools
  assert.equal(tools.length, 2)
  for (const id of ids) {
    const tool = tools.find((entry) => entry.toolId === id)
    assert.ok(tool)
    assert.equal(tool.status, 'completed')
    assert.ok(JSON.stringify(tool.result).includes(`Result for ${id}`))
  }
})
