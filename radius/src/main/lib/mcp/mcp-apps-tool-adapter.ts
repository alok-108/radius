import type { McpAppToolCallResult, McpUiToolMeta } from '@inspector/chat-core/mcp-apps'
import type { JsonSchema, ToolDefinition, ToolResult, ToolResultContent } from '../browser-use/types.ts'
import type { DiscoveredMcpTool } from './mcp-apps-client.ts'
import { mcpAppsManager, type McpAppsManager } from './mcp-apps-manager.ts'

const MCP_TOOL_PREFIX = 'mcp__'

export type McpAppsManagerAdapterTarget = Pick<
  McpAppsManager,
  'listConfiguredServers' | 'listTools' | 'callModelTool'
>

export interface McpToolIdentity {
  serverId: string
  toolName: string
  uiMeta: McpUiToolMeta | null
  annotations?: Record<string, unknown>
}

export interface McpAppToolDefinition extends ToolDefinition {
  mcp: McpToolIdentity
}

export interface UnavailableMcpServer {
  serverId: string
  error: string
  timedOut: boolean
}

export interface McpToolNameCollision {
  requestedName: string
  assignedName: string
  serverId: string
  toolName: string
  reason: 'duplicate' | 'reserved'
}

export interface DiscoverMcpAppToolsOptions {
  manager?: McpAppsManagerAdapterTarget
  workspacePath?: string
  timeoutMs?: number
  callTimeoutMs?: number
  reservedNames?: Iterable<string>
  serverIds?: readonly string[]
}

export interface McpToolDiscoveryResult {
  tools: McpAppToolDefinition[]
  unavailableServers: UnavailableMcpServer[]
  collisions: McpToolNameCollision[]
}

export interface McpPlanModePolicyOptions {
  chatMode?: string
  allowedTools?: Iterable<string>
  allowReadOnlyHint?: boolean
}

export type McpPlanModePolicyDecision =
  | { allowed: true }
  | { allowed: false; reason: string }

function sanitizeServerSegment(serverId: string): string {
  const cleaned = serverId
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^_+|_+$/g, '')
  return cleaned || 'server'
}

function sanitizeToolSegment(toolName: string): string {
  const cleaned = toolName.trim().replace(/[^a-zA-Z0-9_-]+/g, '_')
  return cleaned || 'tool'
}

/**
 * Formats an MCP server + tool pair using Radius's canonical `mcp__<server>__<tool>`
 * naming convention so downstream event classifiers recognize it as an MCP tool.
 */
export function formatMcpToolName(serverId: string, toolName: string): string {
  return `${MCP_TOOL_PREFIX}${sanitizeServerSegment(serverId)}__${sanitizeToolSegment(toolName)}`
}

/** Parses a canonical `mcp__<server>__<tool>` tool name back into its parts. */
export function parseMcpToolName(name: string): { serverId: string; toolName: string } | null {
  if (!name.startsWith(MCP_TOOL_PREFIX)) return null
  const rest = name.slice(MCP_TOOL_PREFIX.length)
  const split = rest.indexOf('__')
  if (split <= 0 || split + 2 >= rest.length) return null
  return {
    serverId: rest.slice(0, split),
    toolName: rest.slice(split + 2),
  }
}

function normalizeInputSchema(schema: Record<string, unknown> | undefined): JsonSchema {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {} }
  }
  const normalized: JsonSchema = { ...schema }
  if (normalized.type === undefined) {
    normalized.type = 'object'
  }
  if (normalized.type === 'object' && (!normalized.properties || typeof normalized.properties !== 'object' || Array.isArray(normalized.properties))) {
    normalized.properties = {}
  }
  return normalized
}

function normalizeToolArguments(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return {}
  }
  return { ...(input as Record<string, unknown>) }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim()
  if (typeof error === 'string' && error.trim()) return error.trim()
  return 'Unknown MCP error'
}

function isTimeoutError(message: string): boolean {
  return /timed?\s*out/i.test(message)
}

function isUnavailableServerError(message: string): boolean {
  return /is not configured|failed to start|exited|not connected|client closed|client is closed|ENOENT|EACCES|EPERM|ECONNREFUSED/i.test(message)
}

function convertMcpContent(raw: unknown): ToolResultContent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const block = raw as Record<string, unknown>

  if (block.type === 'text' && typeof block.text === 'string') {
    return { type: 'text', text: block.text }
  }

  if (
    block.type === 'image' &&
    typeof block.data === 'string' &&
    typeof block.mimeType === 'string' &&
    block.mimeType.startsWith('image/')
  ) {
    return { type: 'image', data: block.data, mimeType: block.mimeType }
  }

  if (block.type === 'resource' && block.resource && typeof block.resource === 'object' && !Array.isArray(block.resource)) {
    const resource = block.resource as Record<string, unknown>
    if (typeof resource.text === 'string') {
      return { type: 'text', text: resource.text }
    }
    if (typeof resource.uri === 'string') {
      return { type: 'text', text: `Resource: ${resource.uri}` }
    }
  }

  try {
    return { type: 'text', text: JSON.stringify(block) }
  } catch {
    return null
  }
}

function toToolResult(
  result: McpAppToolCallResult,
  identity: McpToolIdentity,
): ToolResult {
  const content: ToolResultContent[] = []
  for (const rawItem of result.content ?? []) {
    const item = convertMcpContent(rawItem)
    if (item) content.push(item)
  }

  if (content.length === 0 && result.structuredContent) {
    try {
      content.push({ type: 'text', text: JSON.stringify(result.structuredContent) })
    } catch {
      // Ignore non-serializable structured content; fallback text below covers it.
    }
  }

  if (content.length === 0) {
    content.push({
      type: 'text',
      text: result.isError ? 'MCP tool returned an error.' : 'OK',
    })
  }

  const details: Record<string, unknown> = {
    serverId: identity.serverId,
    toolName: identity.toolName,
    ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
    ...(result._meta !== undefined ? { _meta: result._meta } : {}),
    ...(identity.uiMeta ? { uiMeta: identity.uiMeta } : {}),
  }

  return {
    content,
    details,
    ...(result.isError === true ? { isError: true } : {}),
  }
}

async function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    throw new Error('MCP tool call aborted.')
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new Error('MCP tool call aborted.'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function buildToolDefinition(
  assignedName: string,
  serverId: string,
  discovered: DiscoveredMcpTool,
  manager: McpAppsManagerAdapterTarget,
  options: { workspacePath?: string; timeoutMs?: number },
): McpAppToolDefinition {
  const identity: McpToolIdentity = {
    serverId,
    toolName: discovered.name,
    uiMeta: discovered.uiMeta,
    ...(discovered.annotations ? { annotations: discovered.annotations } : {}),
  }

  return {
    name: assignedName,
    label: `${serverId}: ${discovered.name}`,
    description: discovered.description?.trim() || `Invoke MCP tool "${discovered.name}" on server "${serverId}".`,
    parameters: normalizeInputSchema(discovered.inputSchema),
    prepareArguments: normalizeToolArguments,
    mcp: identity,
    execute: async (_toolCallId, params, signal) => {
      if (signal?.aborted) {
        return {
          isError: true,
          content: [{ type: 'text', text: `MCP tool "${discovered.name}" on server "${serverId}" was aborted.` }],
          details: { serverId, toolName: discovered.name, aborted: true },
        }
      }

      const args = normalizeToolArguments(params)
      try {
        const result = await raceWithAbort(
          manager.callModelTool({
            serverId,
            name: discovered.name,
            arguments: args,
            workspacePath: options.workspacePath,
            timeoutMs: options.timeoutMs,
          }),
          signal,
        )
        return toToolResult(result, identity)
      } catch (error) {
        const message = errorMessage(error)
        const aborted = signal?.aborted === true || message === 'MCP tool call aborted.'
        const timedOut = !aborted && isTimeoutError(message)
        const unavailable = !aborted && isUnavailableServerError(message)
        return {
          isError: true,
          content: [{
            type: 'text',
            text: `MCP tool "${discovered.name}" on server "${serverId}" failed: ${message}`,
          }],
          details: {
            serverId,
            toolName: discovered.name,
            error: message,
            ...(aborted ? { aborted: true } : {}),
            ...(timedOut ? { timedOut: true } : {}),
            ...(unavailable ? { unavailable: true } : {}),
          },
        }
      }
    },
  }
}

/**
 * Discovers model-visible tools from configured MCP Apps servers via `McpAppsManager`
 * (`.radius/mcp.json` > `.mcp.json` > `~/.radius/mcp.json`) and adapts them into
 * harness-agnostic `ToolDefinition`s with `mcp__<server>__<tool>` naming, collision
 * disambiguation, and resilient error/unavailable-server handling.
 */
export async function discoverMcpAppTools(
  options: DiscoverMcpAppToolsOptions = {},
): Promise<McpToolDiscoveryResult> {
  const manager = options.manager ?? mcpAppsManager
  const serverIds = options.serverIds
    ? Array.from(new Set(options.serverIds))
    : manager.listConfiguredServers(options.workspacePath).map((server) => server.id)
  const callTimeoutMs = options.callTimeoutMs ?? options.timeoutMs

  const settled = await Promise.allSettled(
    serverIds.map(async (serverId) => ({
      serverId,
      tools: await manager.listTools({
        serverId,
        caller: 'model',
        workspacePath: options.workspacePath,
        timeoutMs: options.timeoutMs,
      }),
    })),
  )

  const reserved = new Set<string>(options.reservedNames ?? [])
  const used = new Set<string>(reserved)
  const tools: McpAppToolDefinition[] = []
  const unavailableServers: UnavailableMcpServer[] = []
  const collisions: McpToolNameCollision[] = []

  for (let index = 0; index < settled.length; index++) {
    const outcome = settled[index]
    const serverId = serverIds[index]
    if (outcome.status === 'rejected') {
      const message = errorMessage(outcome.reason)
      unavailableServers.push({
        serverId,
        error: message,
        timedOut: isTimeoutError(message),
      })
      continue
    }

    for (const discovered of outcome.value.tools) {
      const requestedName = formatMcpToolName(serverId, discovered.name)
      let assignedName = requestedName
      if (used.has(assignedName)) {
        const reason = reserved.has(assignedName) ? 'reserved' : 'duplicate'
        let suffix = 2
        while (used.has(`${requestedName}__${suffix}`)) {
          suffix += 1
        }
        assignedName = `${requestedName}__${suffix}`
        collisions.push({
          requestedName,
          assignedName,
          serverId,
          toolName: discovered.name,
          reason,
        })
      }
      used.add(assignedName)
      tools.push(buildToolDefinition(assignedName, serverId, discovered, manager, {
        workspacePath: options.workspacePath,
        timeoutMs: callTimeoutMs,
      }))
    }
  }

  return { tools, unavailableServers, collisions }
}

/**
 * Harness-agnostic plan-mode policy for adapted MCP Apps tools.
 * Blocks MCP tools by default in `plan` mode because external MCP tools may
 * mutate remote or local state; callers can explicitly opt in specific tool names
 * or trust MCP `annotations.readOnlyHint` when `allowReadOnlyHint` is true.
 */
export function evaluateMcpToolPlanModeAccess(
  tool: { name: string; mcp?: Partial<McpToolIdentity> } | string,
  options: McpPlanModePolicyOptions = {},
): McpPlanModePolicyDecision {
  const toolName = typeof tool === 'string' ? tool : tool.name
  const annotations = typeof tool === 'string' ? undefined : tool.mcp?.annotations

  if (options.chatMode !== 'plan') {
    return { allowed: true }
  }

  const allowedSet = options.allowedTools ? new Set(options.allowedTools) : null
  if (allowedSet?.has(toolName)) {
    return { allowed: true }
  }

  if (
    options.allowReadOnlyHint === true &&
    annotations?.readOnlyHint === true &&
    annotations?.destructiveHint !== true
  ) {
    return { allowed: true }
  }

  return {
    allowed: false,
    reason: `Plan mode: MCP server tool "${toolName}" is disabled in read-only plan mode. Switch to agent mode to run it.`,
  }
}

/** Filters adapted MCP Apps tool definitions through `evaluateMcpToolPlanModeAccess`. */
export function filterMcpToolsForPlanMode(
  tools: readonly McpAppToolDefinition[],
  options: McpPlanModePolicyOptions = {},
): McpAppToolDefinition[] {
  return tools.filter((tool) => evaluateMcpToolPlanModeAccess(tool, options).allowed)
}
