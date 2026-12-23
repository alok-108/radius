import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes, randomUUID } from 'node:crypto'

export type BrowserHarnessRpcConfig = {
  url: string
  token: string
}

export type BrowserHarnessRpcPayload = {
  method?: string
  params?: unknown
}

export type BrowserHarnessRpcHandler = (payload: BrowserHarnessRpcPayload) => Promise<unknown>
export type RecordingGeometrySubscription = (targetId: string, send: (value: unknown) => void) => () => void

type JsonRpcRequest = {
  jsonrpc?: '2.0'
  id?: string | number | null
  method?: string
  params?: unknown
}

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = ''
    let settled = false
    const fail = (error: Error) => {
      if (settled) return
      settled = true
      reject(error)
    }
    req.setEncoding('utf8')
    req.on('data', (chunk) => {
      if (settled) return
      body += chunk
      if (body.length > 1_000_000) {
        fail(new Error('Browser harness RPC payload is too large.'))
        req.destroy()
      }
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      resolve(body)
    })
    req.on('close', () => {
      if (!settled && !req.complete) {
        fail(new Error('Browser harness RPC request closed before completion.'))
      }
    })
    req.on('error', (error) => {
      fail(error instanceof Error ? error : new Error(String(error)))
    })
  })
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify(payload))
}

export class BrowserHarnessRpcServer {
  private server: Server | null = null
  private pendingServer: Server | null = null
  private config: BrowserHarnessRpcConfig | null = null
  private starting: Promise<BrowserHarnessRpcConfig> | null = null
  private startGeneration = 0
  private readonly handleRpc: BrowserHarnessRpcHandler
  private readonly streams = new Set<ServerResponse>()
  private readonly subscribeGeometry?: RecordingGeometrySubscription

  constructor(handleRpc: BrowserHarnessRpcHandler, subscribeGeometry?: RecordingGeometrySubscription) {
    this.handleRpc = handleRpc
    this.subscribeGeometry = subscribeGeometry
  }

  async ensureStarted(): Promise<BrowserHarnessRpcConfig> {
    if (this.config) return this.config
    if (this.starting) return this.starting

    const generation = this.startGeneration
    this.starting = new Promise<BrowserHarnessRpcConfig>((resolve, reject) => {
      const token = `${randomUUID()}-${randomBytes(16).toString('hex')}`
      const server = createServer((req, res) => {
        void this.handleRequest(req, res, token)
      })
      this.pendingServer = server
      let settled = false
      const settleReject = (error: Error) => {
        if (settled) return
        settled = true
        if (this.pendingServer === server) this.pendingServer = null
        reject(error)
      }
      server.once('error', (error) => {
        settleReject(error instanceof Error ? error : new Error(String(error)))
      })
      server.once('close', () => {
        if (!settled && generation !== this.startGeneration) {
          settleReject(new Error('Browser harness RPC server was closed before startup completed.'))
        }
      })
      server.listen(0, '127.0.0.1', () => {
        if (settled) return
        if (generation !== this.startGeneration) {
          server.close()
          settleReject(new Error('Browser harness RPC server was closed before startup completed.'))
          return
        }
        const address = server.address()
        if (!address || typeof address === 'string') {
          server.close()
          settleReject(new Error('Browser harness RPC server did not bind to a TCP port.'))
          return
        }
        settled = true
        this.pendingServer = null
        this.server = server
        this.config = {
          url: `http://127.0.0.1:${address.port}/rpc`,
          token,
        }
        resolve(this.config)
      })
    }).finally(() => {
      this.starting = null
    })

    return this.starting
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse, token: string): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const geometryRequest = req.method === 'GET' && url.pathname === '/recording-geometry' && this.subscribeGeometry
      if (!geometryRequest && (req.method !== 'POST' || req.url !== '/rpc')) {
        sendJson(res, 404, { error: 'not_found' })
        return
      }

      const authorization = req.headers.authorization
      const expected = `Bearer ${token}`
      if (authorization !== expected && req.headers['x-inspector-browser-harness-token'] !== token) {
        sendJson(res, 401, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32001, message: 'Unauthorized browser harness RPC request.' },
        })
        return
      }

      if (geometryRequest && this.subscribeGeometry) {
        const targetId = url.searchParams.get('targetId')
        if (!targetId || targetId.length > 256) throw new Error('Invalid recording target ID.')
        let dispose: (() => void) | undefined
        let disposed = false
        const cleanup = () => {
          if (disposed) return
          disposed = true
          const fn = dispose
          dispose = undefined
          fn?.()
          this.streams.delete(res)
        }
        res.once('close', cleanup)
        this.streams.add(res)
        res.setHeader('content-type', 'application/x-ndjson')
        res.setHeader('cache-control', 'no-store')
        try {
          dispose = this.subscribeGeometry(targetId, value => {
            // A disconnected/slow recorder must not accumulate memory in Radius.
            // One initial history batch can legitimately exceed the stream's
            // high-water mark. Bound queued bytes instead of rejecting it.
            if (!res.destroyed) {
              res.write(`${JSON.stringify(value)}\n`)
              if (res.writableLength > 1_000_000) res.destroy()
            }
          })
          if (res.destroyed) cleanup()
        } catch (error) {
          cleanup()
          throw error
        }
        return
      }

      const body = await readRequestBody(req)
      const parsed: unknown = JSON.parse(body)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Invalid JSON-RPC request.')
      }
      const request = parsed as JsonRpcRequest
      const result = await this.handleRpc({
        method: request.method,
        params: request.params,
      })
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id: request.id ?? null,
        result,
      })
    } catch (error) {
      if (res.headersSent || res.writableEnded) {
        if (!res.destroyed) res.destroy()
        return
      }
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32000,
          message: error instanceof Error ? error.message : String(error),
        },
      })
    }
  }

  close(): void {
    this.startGeneration += 1
    for (const stream of this.streams) stream.destroy()
    this.streams.clear()
    this.pendingServer?.close()
    this.pendingServer = null
    this.server?.close()
    this.server = null
    this.config = null
  }
}
