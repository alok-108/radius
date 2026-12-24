import { createInterface } from 'node:readline'

import { RadiusCliError } from './client.js'

/**
 * `radius mcp`: a stdio MCP server that lets an agent outside Radius (Claude
 * Code, Codex, Cursor) use the Radius browser tools. It is a relay: the tool
 * list, descriptions, schemas, results and the operating manual all come from
 * the running app, which runs every call through the same browser harness a
 * Radius chat uses. Messages are newline-delimited JSON-RPC 2.0 (MCP stdio).
 */

export const MCP_SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const
const MCP_DEFAULT_PROTOCOL_VERSION = MCP_SUPPORTED_PROTOCOL_VERSIONS[0]

export const MCP_MANUAL_TOOL = 'browser_manual'

const CALL_TIMEOUT_MS = 10 * 60_000
const LIST_TIMEOUT_MS = 15_000
const RECONNECT_POLL_MS = 5_000

export const MCP_SERVER_INSTRUCTIONS = [
  'Radius is the user\'s own web browser: its tabs carry their real sign-ins, cookies and saved passwords.',
  'Use these tools for browser work on sites the user is signed in to (mail, chat, dashboards, accounts, internal tools).',
  `Before the first browser action in a session, call ${MCP_MANUAL_TOOL} and follow it.`,
  'Open pages with browser_open_tab: it opens a background tab of your own. Touch the user\'s existing tabs only when they ask.',
  'Only send, post, buy, pay or delete when the user asked for that.',
].join(' ')

type JsonRpcId = string | number
type JsonRpcMessage = {
  jsonrpc?: string
  id?: JsonRpcId | null
  method?: string
  params?: Record<string, unknown>
}

export type McpTool = { name: string; description: string; inputSchema: Record<string, unknown> }
export type McpCallResult = { content: Array<Record<string, unknown>>; isError?: boolean }

/** What the server needs from the app: one connection's worth of `browser` commands. */
export type RadiusBrowserLink = {
  command(verb: string, subject: string | undefined, options: Record<string, unknown>, timeoutMs: number): Promise<unknown>
  close(): void
  isClosed: boolean
}

export type McpServerOptions = {
  connect: () => Promise<RadiusBrowserLink>
  version: string
  write: (message: Record<string, unknown>) => void
  /** Called with true when a list could not reach Radius; the caller re-checks and calls notifyToolsChanged. */
  onToolsUnavailable?: () => void
}

const MANUAL_TOOL: McpTool = {
  name: MCP_MANUAL_TOOL,
  description: 'Read the Radius browser operating manual: how tabs, browser_run and the other tools work from outside Radius. Call it once before the first browser action.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
}

function textResult(text: string, isError = false): McpCallResult {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) }
}

function errorText(error: unknown): string {
  if (error instanceof RadiusCliError) {
    const hint = typeof error.details?.hint === 'string' ? `\n${error.details.hint}` : ''
    if (error.code === 'RADIUS_NOT_RUNNING') {
      return 'Radius is not running. Ask the user to open Radius, then try again.'
    }
    return `${error.code}: ${error.message}${hint}`
  }
  return error instanceof Error ? error.message : String(error)
}

export function createMcpServer(options: McpServerOptions) {
  // One connection and one browser session at a time. Concurrent first calls
  // share the pending promises, so they never open two sessions (the second
  // would lose the first one's claimed tab and workbench state).
  type LinkEntry = { pending: Promise<RadiusBrowserLink>; current?: RadiusBrowserLink }
  type SessionEntry = { link: RadiusBrowserLink; pending: Promise<string> }
  let link: LinkEntry | null = null
  let session: SessionEntry | null = null
  let closed = false
  let manual: string | null = null
  let toolsListedEmpty = false

  async function ensureLink(): Promise<RadiusBrowserLink> {
    for (let attempt = 0; ; attempt += 1) {
      if (closed) throw new RadiusCliError('RADIUS_NOT_RUNNING', 'The MCP server is shutting down')
      if (!link) {
        const entry: LinkEntry = { pending: options.connect() }
        link = entry
        entry.pending.then((opened) => {
          entry.current = opened
          // Shut down while connecting: do not leave the socket (and its session) open.
          if (closed) opened.close()
        }, () => {
          if (link === entry) link = null
        })
      }
      const entry = link
      const opened = await entry.pending
      if (!opened.isClosed || attempt > 0) return opened
      // The app went away: a new connection is a new app process, and its sessions are new too.
      if (link === entry) link = null
    }
  }

  function ensureSession(current: RadiusBrowserLink): Promise<string> {
    if (session?.link === current) return session.pending
    const entry: SessionEntry = {
      link: current,
      pending: current.command('session-open', undefined, {}, LIST_TIMEOUT_MS).then((opened) => {
        const id = (opened as { sessionId?: unknown } | null)?.sessionId
        if (typeof id !== 'string') throw new RadiusCliError('INTERNAL_ERROR', 'Radius opened no browser session')
        return id
      }),
    }
    session = entry
    entry.pending.catch(() => { if (session === entry) session = null })
    return entry.pending
  }

  function resetLink(current: RadiusBrowserLink, clearLink: boolean): void {
    if (session?.link === current) session = null
    if (clearLink && link?.current === current) link = null
    if (clearLink && !current.isClosed) current.close()
  }

  async function listTools(): Promise<McpTool[]> {
    for (let attempt = 0; ; attempt += 1) {
      let current: RadiusBrowserLink | undefined
      try {
        current = await ensureLink()
        const listed = await current.command('tools', undefined, {}, LIST_TIMEOUT_MS) as { tools?: McpTool[]; instructions?: string }
        if (typeof listed?.instructions === 'string') manual = listed.instructions
        toolsListedEmpty = false
        return [MANUAL_TOOL, ...(Array.isArray(listed?.tools) ? listed.tools : [])]
      } catch (error) {
        const notRunning = error instanceof RadiusCliError && error.code === 'RADIUS_NOT_RUNNING'
        if (current && notRunning) resetLink(current, true)
        if (notRunning && attempt === 0 && !closed) continue
        // Radius is closed (or too old to have the browser resource). List nothing
        // and say so once it can answer, so the client fetches the list again.
        toolsListedEmpty = true
        options.onToolsUnavailable?.()
        return []
      }
    }
  }

  async function callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult> {
    try {
      if (name === MCP_MANUAL_TOOL) {
        if (!manual) {
          for (let attempt = 0; ; attempt += 1) {
            const current = await ensureLink()
            try {
              const read = await current.command('manual', undefined, {}, LIST_TIMEOUT_MS) as { text?: string }
              manual = typeof read?.text === 'string' ? read.text : null
              break
            } catch (error) {
              const notRunning = error instanceof RadiusCliError && error.code === 'RADIUS_NOT_RUNNING'
              if (!notRunning || attempt > 0 || closed) {
                if (notRunning) resetLink(current, true)
                throw error
              }
              resetLink(current, true)
            }
          }
        }
        return manual ? textResult(manual) : textResult('The Radius browser manual is unavailable.', true)
      }
      for (let attempt = 0; ; attempt += 1) {
        const current = await ensureLink()
        try {
          const sessionId = await ensureSession(current)
          return await current.command('call', sessionId, { name, arguments: args }, CALL_TIMEOUT_MS) as McpCallResult
        } catch (error) {
          // Radius restarted under us, or dropped the session: open a fresh one once.
          const isNotRunning = error instanceof RadiusCliError && error.code === 'RADIUS_NOT_RUNNING'
          const isStaleSession = error instanceof RadiusCliError
            && error.code === 'INVALID_REQUEST' && /browser session/i.test(error.message)
          if ((!isNotRunning && !isStaleSession) || attempt > 0 || closed) {
            if (isNotRunning) resetLink(current, true)
            throw error
          }
          resetLink(current, isNotRunning)
        }
      }
    } catch (error) {
      return textResult(errorText(error), true)
    }
  }

  function respond(id: JsonRpcId, result: unknown): void {
    options.write({ jsonrpc: '2.0', id, result })
  }

  function fail(id: JsonRpcId, code: number, message: string): void {
    options.write({ jsonrpc: '2.0', id, error: { code, message } })
  }

  async function handle(message: JsonRpcMessage): Promise<void> {
    const { id, method } = message
    const hasId = id !== undefined && id !== null
    if (!method) return
    switch (method) {
      case 'initialize': {
        const requested = typeof message.params?.protocolVersion === 'string' ? message.params.protocolVersion : ''
        const protocolVersion = (MCP_SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
          ? requested
          : MCP_DEFAULT_PROTOCOL_VERSION
        if (hasId) respond(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: 'radius', title: 'Radius browser', version: options.version },
          instructions: MCP_SERVER_INSTRUCTIONS,
        })
        return
      }
      case 'ping':
        if (hasId) respond(id, {})
        return
      case 'tools/list':
        if (hasId) respond(id, { tools: await listTools() })
        return
      case 'tools/call': {
        const name = typeof message.params?.name === 'string' ? message.params.name : ''
        const rawArgs = message.params?.arguments
        const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
          ? rawArgs as Record<string, unknown>
          : {}
        if (hasId) respond(id, await callTool(name, args))
        return
      }
      default:
        // Notifications (initialized, cancelled) need no answer.
        if (method.startsWith('notifications/')) return
        if (hasId) fail(id, -32601, `Method not found: ${method}`)
    }
  }

  return {
    handle,
    /** Tell the client to list tools again (Radius became reachable after an empty list). */
    notifyToolsChanged(): void {
      if (closed || !toolsListedEmpty) return
      toolsListedEmpty = false
      options.write({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
    },
    /** Close the connection now: Radius ends the session, releasing its tabs and stopping any call in progress. */
    close(): void {
      closed = true
      link?.current?.close()
      link = null
      session = null
    },
  }
}

/** Run the server on stdin/stdout until stdin ends. `canReachRadius` is polled after an empty tool list. */
export async function runMcpServer(input: {
  connect: () => Promise<RadiusBrowserLink>
  canReachRadius: () => Promise<boolean>
  version: string
}): Promise<void> {
  let poller: ReturnType<typeof setInterval> | null = null
  const server = createMcpServer({
    connect: input.connect,
    version: input.version,
    write: (message) => { process.stdout.write(`${JSON.stringify(message)}\n`) },
    onToolsUnavailable: () => {
      if (poller) return
      poller = setInterval(() => {
        void input.canReachRadius().then((reachable) => {
          if (!reachable || !poller) return
          clearInterval(poller)
          poller = null
          server.notifyToolsChanged()
        }).catch(() => {
          // Keep polling on transient reachability errors.
        })
      }, RECONNECT_POLL_MS)
      poller.unref?.()
    },
  })
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const inFlight = new Set<Promise<void>>()
  for await (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let message: JsonRpcMessage
    try {
      message = JSON.parse(trimmed) as JsonRpcMessage
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`)
      continue
    }
    // Calls run concurrently, as MCP clients expect; answers carry their ids.
    const task = server.handle(message).catch((error) => {
      if (message.id !== undefined && message.id !== null) {
        process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: errorText(error) } })}\n`)
      }
    }).finally(() => { inFlight.delete(task) })
    inFlight.add(task)
  }
  // The client is gone. Close the connection first so Radius stops its browser
  // work and releases the tabs, then let pending calls settle.
  const activePoller = poller
  poller = null
  if (activePoller) clearInterval(activePoller)
  server.close()
  await Promise.all(inFlight)
}
