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
    const chunks: string[] = []
    let bodyLength = 0
    let settled = false
    const finishError = (err: Error) => {
      if (settled) return
      settled = true
      reject(err)
    }
    const finishSuccess = () => {
      if (settled) return
      settled = true
      resolve(chunks.join(''))
    }
    req.setEncoding('utf8')
    req.on('data', (chunk: string) => {
      if (settled) return
      bodyLength += chunk.length
      if (bodyLength > 1_000_000) {
        finishError(new Error('Browser harness RPC payload is too large.'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', finishSuccess)
    req.on('aborted', () => finishError(new Error('Browser harness RPC request aborted.')))
    req.on('close', () => {
      if (!req.complete) {
        finishError(new Error('Browser harness RPC request closed before completion.'))
      }
    })
    req.on('error', finishError)
  })
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.destroyed || res.writableEnded) return
  if (res.headersSent) {
    res.destroy()
    return
  }
  try {
    res.statusCode = status
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(payload))
  } catch {
    res.destroy()
  }
}

export class BrowserHarnessRpcServer {
  private server: Server | null = null
  private startingServer: Server | null = null
  private config: BrowserHarnessRpcConfig | null = null
  private starting: Promise<BrowserHarnessRpcConfig> | null = null
  private epoch = 0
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

    const startEpoch = this.epoch
    this.starting = new Promise<BrowserHarnessRpcConfig>((resolve, reject) => {
      const token = `${randomUUID()}-${randomBytes(16).toString('hex')}`
      const server = createServer((req, res) => {
        void this.handleRequest(req, res, token)
      })
      this.startingServer = server
      let settled = false
      const failStart = (err: Error) => {
        if (settled) return
        settled = true
        if (this.startingServer === server) this.startingServer = null
        try { server.close() } catch { /* ignore */ }
        reject(err)
      }
      server.once('error', failStart)
      server.once('close', () => {
        if (!settled) {
          failStart(new Error('Browser harness RPC server closed before listening.'))
        }
      })
      server.listen(0, '127.0.0.1', () => {
        if (startEpoch !== this.epoch) {
          failStart(new Error('Browser harness RPC server closed before listening.'))
          return
        }
        const address = server.address()
        if (!address || typeof address === 'string') {
          failStart(new Error('Browser harness RPC server did not bind to a TCP port.'))
          return
        }
        settled = true
        if (this.startingServer === server) this.startingServer = null
        server.off('error', failStart)
        server.on('error', () => { /* prevent unhandled post-bind server error events */ })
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
        const cleanup = () => { dispose?.(); this.streams.delete(res) }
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
      const request = JSON.parse(body) as JsonRpcRequest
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
    this.epoch += 1
    for (const stream of this.streams) stream.destroy()
    this.streams.clear()
    const active = this.server ?? this.startingServer
    this.server = null
    this.startingServer = null
    this.config = null
    if (active) {
      try { active.closeAllConnections?.() } catch { /* ignore */ }
      try { active.close() } catch { /* ignore */ }
    }
  }
}
