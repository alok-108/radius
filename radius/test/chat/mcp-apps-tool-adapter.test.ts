import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

async function cleanupDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
}

import { McpAppsManager } from '../../src/main/lib/mcp/mcp-apps-manager.ts'
import {
  discoverMcpAppTools,
  evaluateMcpToolPlanModeAccess,
  filterMcpToolsForPlanMode,
  formatMcpToolName,
  parseMcpToolName,
} from '../../src/main/lib/mcp/mcp-apps-tool-adapter.ts'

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
  const workspace = join(dir, 'workspace')
  const serverScript = join(dir, 'fake-mcp.mjs')
  writeFakeMcpServerScript(serverScript)

  // Workspace precedence: .radius/mcp.json > .mcp.json > extra/user config.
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
      ],
    )

    const alphaPing = discovery.tools.find((tool) => tool.name === 'mcp__alpha__ping')!
    assert.equal(alphaPing.mcp.serverId, 'alpha')
    assert.equal(alphaPing.mcp.toolName, 'ping')
    assert.equal(alphaPing.mcp.uiMeta?.resourceUri, 'ui://ws-radius/ping')
    assert.deepEqual(alphaPing.parameters.required, ['value'])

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
  } finally {
    manager.closeAll()
    await cleanupDir(dir)
  }
})
