import http from 'node:http'
import https from 'node:https'

import { BROWSER_RUN_TIMEOUT_MS } from '../../features/browser-harness/operations/browser-harness-constants.ts'
import { browserHarnessToolResult } from './redaction.ts'
import type { ToolResult } from './types.ts'

// HTTP JSON-RPC transport to the main process's browser-harness RPC server, for tool
// definitions that execute OUTSIDE the Electron main process (the pi child process and
// the external agent-harness worker hosting codex/cursor). In-process consumers call
// browserHarnessService directly; out-of-process consumers must use this — importing
// the service pulls in electron, which does not exist in a plain Node process.
// Pure node: this module is bundled into the pi runtime extension.

export interface BrowserHarnessRpcEndpoint {
  url: string
  token: string
}

interface RpcPayload {
  jsonrpc: '2.0'
  id: string
  method: string
  params: {
    input: unknown
    context: Record<string, unknown> | null
  }
}

interface RpcResponse {
  result?: unknown
  error?: { message?: string }
}

// Most browser-harness RPCs are quick. A few drive multi-step editor flows that
// can legitimately run longer (figma_copy_svg navigates the Figma editor, retries
// flaky selection, walks the menu, and polls the clipboard), so they get a longer
// client timeout than the default.
const DEFAULT_RPC_TIMEOUT_MS = 35_000
const SLOW_RPC_METHOD_TIMEOUTS: Record<string, number> = {
  browser_claim_tab: 45_000,
  browser_navigate: 45_000,
  figma_copy_svg: 120_000,
}

// Allow the cell deadline and post-action settlement to report their own outcome.
const BROWSER_RUN_RPC_SLACK_MS = 15_000

export function browserRunRpcTimeoutMs(input: unknown): number {
  const requested = input && typeof input === 'object'
    ? (input as { timeoutMs?: unknown }).timeoutMs
    : undefined
  const cellMs = typeof requested === 'number' && Number.isFinite(requested)
    ? Math.min(Math.max(requested, 1_000), BROWSER_RUN_TIMEOUT_MS)
    : BROWSER_RUN_TIMEOUT_MS
  return cellMs + BROWSER_RUN_RPC_SLACK_MS
}

function callBrowserHarnessRpc(
  endpointConfig: BrowserHarnessRpcEndpoint,
  payload: RpcPayload,
  timeoutMs: number = DEFAULT_RPC_TIMEOUT_MS,
): Promise<unknown> {
  return new Promise((resolve, settleReject) => {
    let endpoint: URL
    try {
      endpoint = new URL(endpointConfig.url)
    } catch {
      settleReject(new Error('Browser harness RPC URL is invalid.'))
      return
    }

    let settled = false
    let overallTimer: ReturnType<typeof setTimeout> | null = null
    let request: http.ClientRequest | undefined
    const reject = (error: unknown) => {
      if (settled) return
      settled = true
      if (overallTimer) {
        clearTimeout(overallTimer)
        overallTimer = null
      }
      settleReject(error instanceof Error ? error : new Error(String(error)))
    }
    const succeed = (value: unknown) => {
      if (settled) return
      settled = true
      if (overallTimer) {
        clearTimeout(overallTimer)
        overallTimer = null
      }
      resolve(value)
    }

    const body = JSON.stringify(payload)
    const transport = endpoint.protocol === 'https:' ? https : http
    overallTimer = setTimeout(() => {
      request?.destroy(new Error('Browser harness RPC request timed out.'))
      reject(new Error('Browser harness RPC request timed out.'))
    }, timeoutMs)

    request = transport.request(
      {
        protocol: endpoint.protocol,
        hostname: endpoint.hostname,
        port: endpoint.port,
        path: endpoint.pathname + endpoint.search,
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + endpointConfig.token,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
        timeout: timeoutMs,
      },
      (response) => {
        const chunks: string[] = []
        response.setEncoding('utf8')
        response.on('data', (chunk: string) => {
          chunks.push(chunk)
        })
        response.on('error', reject)
        response.on('aborted', () => {
          reject(new Error('Browser harness RPC response aborted.'))
        })
        response.on('close', () => {
          if (!response.complete) {
            reject(new Error('Browser harness RPC response closed prematurely.'))
          }
        })
        response.on('end', () => {
          const statusCode = response.statusCode ?? 0
          if (statusCode < 200 || statusCode >= 300) {
            reject(new Error(`Browser harness RPC failed with HTTP ${statusCode || 'unknown'}.`))
            return
          }

          let parsed: RpcResponse
          try {
            parsed = JSON.parse(chunks.join('') || '{}') as RpcResponse
          } catch {
            reject(new Error('Browser harness RPC returned invalid JSON.'))
            return
          }
          if (parsed && parsed.error) {
            reject(new Error(parsed.error.message || 'Browser harness RPC failed.'))
            return
          }
          succeed(parsed ? parsed.result : undefined)
        })
      },
    )
    request.on('timeout', () => {
      request.destroy(new Error('Browser harness RPC request timed out.'))
      reject(new Error('Browser harness RPC request timed out.'))
    })
    request.on('error', reject)
    request.end(body)
  })
}

export async function browserHarnessRpcRequest(
  endpoint: BrowserHarnessRpcEndpoint,
  method: string,
  input: unknown,
  context: Record<string, unknown> | null,
  timeoutMs?: number,
): Promise<unknown> {
  return callBrowserHarnessRpc(
    endpoint,
    {
      jsonrpc: '2.0',
      id: 'browser-harness-' + Date.now() + '-' + Math.random().toString(16).slice(2),
      method,
      params: { input, context },
    },
    timeoutMs ?? (method === 'browser_run' ? browserRunRpcTimeoutMs(input) : undefined) ?? SLOW_RPC_METHOD_TIMEOUTS[method] ?? DEFAULT_RPC_TIMEOUT_MS,
  )
}

export function createBrowserHarnessRpcExecutor(
  endpoint: BrowserHarnessRpcEndpoint,
  getContext: () => Record<string, unknown> | null,
): (method: string, params: Record<string, unknown> | undefined) => Promise<ToolResult> {
  return async (method, params) =>
    browserHarnessToolResult(await browserHarnessRpcRequest(endpoint, method, params || {}, getContext()))
}
