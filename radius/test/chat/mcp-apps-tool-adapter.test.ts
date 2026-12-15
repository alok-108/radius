import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { McpAppsManager, type McpAppsClientLike } from '../../src/main/lib/mcp/mcp-apps-manager.ts'
import {
  discoverMcpAppTools,
  evaluateMcpToolPlanModeAccess,
  filterMcpToolsForPlanMode,
  formatMcpToolName,
  parseMcpToolName,
} from '../../src/main/lib/mcp/mcp-apps-tool-adapter.ts'

async function cleanupDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
}

async function withIsolatedRadiusHome<T>(radiusHome: string, run: () => Promise<T>): Promise<T> {
  const previous = process.env.RADIUS_HOME
  mkdirSync(radiusHome, { recursive: true })
  process.env.RADIUS_HOME = radiusHome
  try {
    return await run()
  } finally {
    if (previous === undefined) delete process.env.RADIUS_HOME
    else process.env.RADIUS_HOME = previous
  }
}

function writeFakeMcpServerScript(filePath: string): void {
  writeFileSync(
    filePath,
    `
import { createInterface } from 'node:readline';

const mode = process.argv[2] || 'normal';
const serverTag = process.argv[3] || 'default';
const lines = createInterface({ input: process.stdin });

for await (const line of lines) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    if (mode === 'hang-init') continue;
    if (mode === 'crash-init') process.exit(2);
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2025-06-18',
        capabilities: {
          tools: {},
          extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } },
        },
        serverInfo: { name: 'fake-' + serverTag, version: '1.0.0' },
      },
    }) + '\\n');
  } else if (msg.method === 'tools/list') {
    if (mode === 'hang-list') continue;
    const tools = mode === 'collision-clone'
      ? [
          {
            name: 'ping',
            description: 'Ping from ' + serverTag,
            inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
          },
        ]
      : [
          {
            name: 'ping',
            description: 'Ping from ' + serverTag,
            inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
            annotations: { readOnlyHint: true },
            _meta: { ui: { resourceUri: 'ui://' + serverTag + '/ping', visibility: ['model', 'app'] } },
          },
          {
            name: 'mutate_item',
            description: 'Mutating tool on ' + serverTag,
            inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
            annotations: { readOnlyHint: false, destructiveHint: true },
            _meta: { ui: { visibility: ['model'] } },
          },
          {
            name: 'app_only_refresh',
            description: 'Hidden from models',
            _meta: { ui: { visibility: ['app'] } },
          },
        ];
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { tools },
    }) + '\\n');
  } else if (msg.method === 'tools/call') {
    const toolName = msg.params?.name;
    const args = msg.params?.arguments ?? {};
    if (args.trigger === 'hang') continue;
    if (args.trigger === 'crash') process.exit(3);
    if (args.trigger === 'rpc-error') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32001, message: 'Server rejected call' },
      }) + '\\n');
      continue;
    }
    if (args.trigger === 'tool-error') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          isError: true,
          content: [{ type: 'text', text: 'Validation failed on ' + toolName }],
        },
      }) + '\\n');
      continue;
    }
    if (args.trigger === 'structured-only') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          structuredContent: { serverTag, toolName, ok: true },
          _meta: { ui: { resourceUri: 'ui://' + serverTag + '/card' } },
        },
      }) + '\\n');
      continue;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        content: [
          { type: 'text', text: serverTag + ':' + toolName + ':' + JSON.stringify(args) },
          { type: 'image', data: 'AQID', mimeType: 'image/png' },
        ],
        structuredContent: { serverTag, toolName, args },
      },
    }) + '\\n');
  }
}
`,
  )
}

test('formatMcpToolName and parseMcpToolName normalize and round-trip canonical names', () => {
  const formatted = formatMcpToolName('my__server name', 'search_items')
  assert.equal(formatted, 'mcp__my_server_name__search_items')
  assert.deepEqual(parseMcpToolName(formatted), {
    serverId: 'my_server_name',
    toolName: 'search_items',
  })
  assert.equal(parseMcpToolName('browser_run'), null)
  assert.equal(parseMcpToolName('mcp__bad'), null)
})

test('discoverMcpAppTools discovers configured stdio servers, excludes app-only tools, and routes calls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'radius-mcp-adapter-'))
  const radiusHome = join(dir, 'radius-home')
  const workspace = join(dir, 'workspace')
  const serverScript = join(dir, 'fake-mcp.mjs')
  writeFakeMcpServerScript(serverScript)

  // Discovery precedence: extraConfigPaths > .radius/mcp.json > .mcp.json > $RADIUS_HOME/mcp.json.
  mkdirSync(radiusHome, { recursive: true })
  writeFileSync(
    join(radiusHome, 'mcp.json'),
    JSON.stringify({
      mcpServers: {
        alpha: { command: process.execPath, args: [serverScript, 'normal', 'user-shadowed'] },
        beta: { command: process.execPath, args: [serverScript, 'normal', 'user-shadowed-beta'] },
        gamma: { command: process.execPath, args: [serverScript, 'normal', 'user-home'] },
      },
    }),
  )
  mkdirSync(join(workspace, '.radius'), { recursive: true })
  writeFileSync(
    join(workspace, '.radius', 'mcp.json'),
    JSON.stringify({
      mcpServers: {
        alpha: { command: process.execPath, args: [serverScript, 'normal', 'ws-radius'] },
      },
    }),
  )
  writeFileSync(
    join(workspace, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        alpha: { command: process.execPath, args: [serverScript, 'normal', 'should-be-shadowed'] },
        beta: { command: process.execPath, args: [serverScript, 'normal', 'ws-dot-mcp'] },
        invalidEntry: { args: ['missing-command'] },
      },
    }),
  )
  const extraBrokenJson = join(dir, 'broken.mcp.json')
  writeFileSync(extraBrokenJson, '{not valid json')

  const manager = new McpAppsManager({ extraConfigPaths: [extraBrokenJson] })
  try {
    await withIsolatedRadiusHome(radiusHome, async () => {
      const discovery = await discoverMcpAppTools({
        manager,
        workspacePath: workspace,
      })

      assert.deepEqual(discovery.unavailableServers, [])
      assert.deepEqual(discovery.collisions, [])
      assert.deepEqual(
        discovery.tools.map((tool) => tool.name),
        [
          'mcp__alpha__ping',
          'mcp__alpha__mutate_item',
          'mcp__beta__ping',
          'mcp__beta__mutate_item',
          'mcp__gamma__ping',
          'mcp__gamma__mutate_item',
        ],
      )

      const alphaPing = discovery.tools.find((tool) => tool.name === 'mcp__alpha__ping')!
      assert.equal(alphaPing.mcp.serverId, 'alpha')
      assert.equal(alphaPing.mcp.toolName, 'ping')
      assert.equal(alphaPing.mcp.uiMeta?.resourceUri, 'ui://ws-radius/ping')
      assert.deepEqual(alphaPing.parameters.required, ['value'])

      const gammaPing = discovery.tools.find((tool) => tool.name === 'mcp__gamma__ping')!
      assert.equal(gammaPing.mcp.uiMeta?.resourceUri, 'ui://user-home/ping')

      const okResult = await alphaPing.execute('call-1', { value: 'hello' })
      assert.equal(okResult.isError, undefined)
      assert.deepEqual(okResult.content, [
        { type: 'text', text: 'ws-radius:ping:{"value":"hello"}' },
        { type: 'image', data: 'AQID', mimeType: 'image/png' },
      ])
      assert.deepEqual((okResult.details as { structuredContent?: unknown }).structuredContent, {
        serverTag: 'ws-radius',
        toolName: 'ping',
        args: { value: 'hello' },
      })

      // Structured-only result falls back to serialized text content while preserving metadata.
      const betaMutate = discovery.tools.find((tool) => tool.name === 'mcp__beta__mutate_item')!
      const structuredResult = await betaMutate.execute('call-2', { trigger: 'structured-only' })
      assert.equal(structuredResult.isError, undefined)
      assert.deepEqual(structuredResult.content, [
        { type: 'text', text: '{"serverTag":"ws-dot-mcp","toolName":"mutate_item","ok":true}' },
      ])

      // Tool-level isError is preserved without throwing.
      const toolErrorResult = await alphaPing.execute('call-3', { trigger: 'tool-error' })
      assert.equal(toolErrorResult.isError, true)
      assert.deepEqual(toolErrorResult.content, [{ type: 'text', text: 'Validation failed on ping' }])
    })
  } finally {
    manager.closeAll()
    await cleanupDir(dir)
  }
})

test('discoverMcpAppTools disambiguates colliding and reserved tool names while preserving routing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'radius-mcp-collisions-'))
  const workspace = join(dir, 'workspace')
  const serverScript = join(dir, 'fake-mcp.mjs')
  writeFakeMcpServerScript(serverScript)

  mkdirSync(workspace, { recursive: true })
  writeFileSync(
    join(workspace, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        'team server': { command: process.execPath, args: [serverScript, 'collision-clone', 'space-id'] },
        team_server: { command: process.execPath, args: [serverScript, 'collision-clone', 'underscore-id'] },
        reserved_srv: { command: process.execPath, args: [serverScript, 'collision-clone', 'reserved-srv'] },
      },
    }),
  )

  const manager = new McpAppsManager()
  try {
    await withIsolatedRadiusHome(join(dir, 'radius-home'), async () => {
      const discovery = await discoverMcpAppTools({
        manager,
        workspacePath: workspace,
        reservedNames: ['mcp__reserved_srv__ping'],
      })

      assert.deepEqual(
        discovery.tools.map((tool) => tool.name),
        [
          'mcp__team_server__ping',
          'mcp__team_server__ping__2',
          'mcp__reserved_srv__ping__2',
        ],
      )
      assert.deepEqual(
        discovery.collisions.map((c) => [c.requestedName, c.assignedName, c.reason, c.serverId]),
        [
          ['mcp__team_server__ping', 'mcp__team_server__ping__2', 'duplicate', 'team_server'],
          ['mcp__reserved_srv__ping', 'mcp__reserved_srv__ping__2', 'reserved', 'reserved_srv'],
        ],
      )

      const first = await discovery.tools[0].execute('c1', { value: 'one' })
      const second = await discovery.tools[1].execute('c2', { value: 'two' })
      assert.equal(first.content[0].text, 'space-id:ping:{"value":"one"}')
      assert.equal(second.content[0].text, 'underscore-id:ping:{"value":"two"}')
    })
  } finally {
    manager.closeAll()
    await cleanupDir(dir)
  }
})

test('discoverMcpAppTools and execute handle unavailable servers, crashes, timeouts, and aborts cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'radius-mcp-errors-'))
  const workspace = join(dir, 'workspace')
  const serverScript = join(dir, 'fake-mcp.mjs')
  writeFakeMcpServerScript(serverScript)

  mkdirSync(workspace, { recursive: true })
  writeFileSync(
    join(workspace, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        healthy: { command: process.execPath, args: [serverScript, 'normal', 'healthy'] },
        missingBin: { command: join(dir, 'does-not-exist-binary') },
        crashesOnInit: { command: process.execPath, args: [serverScript, 'crash-init', 'crash'] },
        hangsOnInit: { command: process.execPath, args: [serverScript, 'hang-init', 'hang'] },
      },
    }),
  )

  const manager = new McpAppsManager()
  try {
    await withIsolatedRadiusHome(join(dir, 'radius-home'), async () => {
      const discovery = await discoverMcpAppTools({
        manager,
        workspacePath: workspace,
        timeoutMs: 250,
      })

      // Healthy server tools are still returned even when sibling servers fail/timeout.
      assert.deepEqual(discovery.tools.map((tool) => tool.name), [
        'mcp__healthy__ping',
        'mcp__healthy__mutate_item',
      ])
      assert.deepEqual(
        discovery.unavailableServers.map((entry) => [entry.serverId, entry.timedOut]),
        [
          ['missingBin', false],
          ['crashesOnInit', false],
          ['hangsOnInit', true],
        ],
      )

      const ping = discovery.tools[0]

      // JSON-RPC error returns ToolResult with isError: true.
      const rpcErr = await ping.execute('e1', { trigger: 'rpc-error' })
      assert.equal(rpcErr.isError, true)
      assert.match(rpcErr.content[0].text ?? '', /Server rejected call/)

      // Pre-aborted signal returns aborted error without hanging.
      const preAborted = new AbortController()
      preAborted.abort()
      const abortedPre = await ping.execute('e2', { value: 'x' }, preAborted.signal)
      assert.equal(abortedPre.isError, true)
      assert.equal((abortedPre.details as { aborted?: boolean }).aborted, true)

      // In-flight abort cancels wait promptly.
      const inflightAbort = new AbortController()
      setTimeout(() => inflightAbort.abort(), 30)
      const abortedMid = await ping.execute('e3', { trigger: 'hang' }, inflightAbort.signal)
      assert.equal(abortedMid.isError, true)
      assert.equal((abortedMid.details as { aborted?: boolean }).aborted, true)

      // Server timeout during tools/call returns timedOut: true.
      const timedOut = await ping.execute('e4', { trigger: 'hang' })
      assert.equal(timedOut.isError, true)
      assert.equal((timedOut.details as { timedOut?: boolean }).timedOut, true)

      // Server crash during tools/call returns unavailable: true.
      const crashed = await ping.execute('e5', { trigger: 'crash' })
      assert.equal(crashed.isError, true)
      assert.equal((crashed.details as { unavailable?: boolean }).unavailable, true)
    })
  } finally {
    manager.closeAll()
    await cleanupDir(dir)
  }
})

test('plan-mode policy gates MCP tools by default and supports explicit allowlists or read-only hints', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'radius-mcp-plan-'))
  const workspace = join(dir, 'workspace')
  const serverScript = join(dir, 'fake-mcp.mjs')
  writeFakeMcpServerScript(serverScript)

  mkdirSync(workspace, { recursive: true })
  writeFileSync(
    join(workspace, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        alpha: { command: process.execPath, args: [serverScript, 'normal', 'plan-test'] },
      },
    }),
  )

  const manager = new McpAppsManager()
  try {
    await withIsolatedRadiusHome(join(dir, 'radius-home'), async () => {
      const { tools } = await discoverMcpAppTools({ manager, workspacePath: workspace })
      assert.equal(tools.length, 2)

      // Agent mode allows everything.
      assert.deepEqual(
        filterMcpToolsForPlanMode(tools, { chatMode: 'agent' }).map((t) => t.name),
        ['mcp__alpha__ping', 'mcp__alpha__mutate_item'],
      )

      // Plan mode blocks all MCP tools by default (both tool definitions and tool-name checks).
      assert.deepEqual(filterMcpToolsForPlanMode(tools, { chatMode: 'plan' }), [])
      const blocked = evaluateMcpToolPlanModeAccess(tools[0], { chatMode: 'plan' })
      assert.equal(blocked.allowed, false)
      if (!blocked.allowed) {
        assert.match(blocked.reason, /read-only plan mode/)
      }
      assert.equal(evaluateMcpToolPlanModeAccess('mcp__alpha__ping', { chatMode: 'plan' }).allowed, false)
      assert.equal(
        evaluateMcpToolPlanModeAccess('mcp__alpha__ping', {
          chatMode: 'plan',
          allowedTools: ['mcp__alpha__ping'],
        }).allowed,
        true,
      )

      // Explicit allowlist permits named tools.
      assert.deepEqual(
        filterMcpToolsForPlanMode(tools, {
          chatMode: 'plan',
          allowedTools: ['mcp__alpha__mutate_item'],
        }).map((t) => t.name),
        ['mcp__alpha__mutate_item'],
      )

      // allowReadOnlyHint permits only tools marked readOnlyHint: true and not destructiveHint: true.
      assert.deepEqual(
        filterMcpToolsForPlanMode(tools, {
          chatMode: 'plan',
          allowReadOnlyHint: true,
        }).map((t) => t.name),
        ['mcp__alpha__ping'],
      )
    })
  } finally {
    manager.closeAll()
    await cleanupDir(dir)
  }
})

test('McpAppsManager deduplicates concurrent connects and closes clients on failed reconnects', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'radius-mcp-concurrent-'))
  const radiusHome = join(dir, 'radius-home')
  const configPath = join(dir, 'mcp.json')
  writeFileSync(
    configPath,
    JSON.stringify({
      mcpServers: {
        alpha: { command: process.execPath, args: ['noop.mjs'] },
      },
    }),
  )

  let created = 0
  let closed = 0
  let failReconnect = false

  const manager = new McpAppsManager({
    extraConfigPaths: [configPath],
    clientFactory: (config) => {
      created += 1
      const instanceIndex = created
      let connected = false
      let clientClosed = false
      const client: McpAppsClientLike = {
        serverId: config.id,
        get isConnected() {
          return connected && !clientClosed
        },
        async connect() {
          await new Promise((resolve) => setTimeout(resolve, 25))
          if (instanceIndex === 1 && failReconnect) {
            throw new Error('reconnect timed out')
          }
          connected = true
        },
        async listTools() {
          return [{ name: 'ping', uiMeta: null }]
        },
        async callTool(name) {
          return { content: [{ type: 'text', text: `${name}:${instanceIndex}` }] }
        },
        async readResource() {
          return { contents: [] }
        },
        async readUiResource(uri) {
          return { uri, html: '<p>ok</p>', mimeType: 'text/html;profile=mcp-app', uiMeta: {} }
        },
        close() {
          if (!clientClosed) {
            clientClosed = true
            connected = false
            closed += 1
          }
        },
      }
      createdClients.push({ client, drop: () => { connected = false } })
      return client
    },
  })
  const createdClients: Array<{ client: McpAppsClientLike; drop: () => void }> = []

  try {
    await withIsolatedRadiusHome(radiusHome, async () => {
      // Concurrent cold starts for the same server must share a single client connection.
      const [first, second] = await Promise.all([
        manager.listTools({ serverId: 'alpha' }),
        manager.listTools({ serverId: 'alpha' }),
      ])
      assert.equal(first.length, 1)
      assert.equal(second.length, 1)
      assert.equal(created, 1)
      assert.equal(closed, 0)

      // Drop the connection and verify concurrent reconnects share one attempt and close/evict on failure.
      createdClients[0].drop()
      failReconnect = true
      const reconnects = await Promise.allSettled([
        manager.callModelTool({ serverId: 'alpha', name: 'ping' }),
        manager.callModelTool({ serverId: 'alpha', name: 'ping' }),
      ])
      assert.equal(reconnects.every((r) => r.status === 'rejected'), true)
      assert.equal(created, 1)
      assert.equal(closed, 1)

      // Because the failed client was evicted, the next call spawns a fresh replacement client cleanly.
      failReconnect = false
      const recovered = await manager.callModelTool({ serverId: 'alpha', name: 'ping' })
      assert.equal(created, 2)
      assert.deepEqual(recovered.content, [{ type: 'text', text: 'ping:2' }])

      manager.closeAll()
      assert.equal(closed, 2)
    })
  } finally {
    manager.closeAll()
    await cleanupDir(dir)
  }
})

test('discoverMcpAppTools honors explicit serverIds, normalizes malformed schemas/args, and blocks destructive+readOnly contradictions', async () => {
  const seenTimeouts: Array<number | undefined> = []
  let listConfiguredCalled = 0

  const fakeManager = {
    listConfiguredServers() {
      listConfiguredCalled += 1
      return []
    },
    async listTools(input: { serverId: string; timeoutMs?: number }) {
      seenTimeouts.push(input.timeoutMs)
      return [
        {
          name: 'contradictory',
          inputSchema: { type: 'object', properties: [] as unknown as Record<string, unknown> },
          annotations: { readOnlyHint: true, destructiveHint: true },
          uiMeta: null,
        },
      ]
    },
    async callModelTool(input: { name: string; arguments?: Record<string, unknown>; timeoutMs?: number }) {
      seenTimeouts.push(input.timeoutMs)
      return { content: [{ type: 'text', text: `${input.name}:${JSON.stringify(input.arguments)}` }] }
    },
  }

  const { tools } = await discoverMcpAppTools({
    manager: fakeManager,
    serverIds: ['mem', 'mem'],
    timeoutMs: 250,
    callTimeoutMs: 1_500,
  })

  assert.equal(listConfiguredCalled, 0)
  assert.equal(tools.length, 1)
  assert.deepEqual(tools[0].parameters, { type: 'object', properties: {} })
  assert.deepEqual(tools[0].prepareArguments(null), {})
  assert.deepEqual(tools[0].prepareArguments(['ignored']), {})

  // destructiveHint: true must stay blocked even when readOnlyHint: true and allowReadOnlyHint: true.
  assert.equal(
    evaluateMcpToolPlanModeAccess(tools[0], { chatMode: 'plan', allowReadOnlyHint: true }).allowed,
    false,
  )

  const res = await tools[0].execute('c1', ['not-an-object'] as unknown as Record<string, unknown>)
  assert.equal(res.content[0].text, 'contradictory:{}')
  assert.deepEqual(seenTimeouts, [250, 1_500])
})
