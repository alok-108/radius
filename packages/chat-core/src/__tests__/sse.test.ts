import { describe, expect, it } from 'vitest'
import type { ChatMessage, UIMessageChunk } from '@inspector/contracts'
import { parseSSEStream } from '../sse'

function streamFromChunks(chunks: Uint8Array[]) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  })
}

async function collect(chunks: Uint8Array[]): Promise<UIMessageChunk<ChatMessage>[]> {
  const reader = streamFromChunks(chunks).getReader()
  const out: UIMessageChunk<ChatMessage>[] = []
  for await (const item of parseSSEStream<ChatMessage>(reader)) {
    out.push(item)
  }
  return out
}

describe('parseSSEStream', () => {
  it('streams CRLF events incrementally while open, including CRLF pairs split across chunks', async () => {
    const encoder = new TextEncoder()
    let streamController!: ReadableStreamDefaultController<Uint8Array>
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller
        controller.enqueue(encoder.encode('data: {"type":"start"}\r'))
        controller.enqueue(encoder.encode('\n\r\n'))
      },
    })

    const iterator = parseSSEStream<ChatMessage>(stream.getReader())
    const first = await iterator.next()
    expect(first).toEqual({ done: false, value: { type: 'start' } })

    streamController.enqueue(encoder.encode(': keepalive\r\n\r\ndata: {"type":"text-delta","id":"t1","delta":"hi"}\r\n\r\n'))
    const second = await iterator.next()
    expect(second).toEqual({ done: false, value: { type: 'text-delta', id: 't1', delta: 'hi' } })

    streamController.enqueue(encoder.encode('data: [DONE]\r\n\r\n'))
    streamController.close()
    const done = await iterator.next()
    expect(done.done).toBe(true)
  })

  it('supports data: without optional space and multi-line data blocks', async () => {
    const encoder = new TextEncoder()
    const items = await collect([
      encoder.encode('data:{"type":"start"}\n\n'),
      encoder.encode('data: {"type":"text-delta",\ndata: "id":"t1",\ndata: "delta":"hello"}\n\n'),
      encoder.encode('data: {malformed}\n\n'),
      encoder.encode('data: {"type":"finish"}'),
    ])

    expect(items).toEqual([
      { type: 'start' },
      { type: 'text-delta', id: 't1', delta: 'hello' },
      { type: 'finish' },
    ])
  })

  it('preserves multi-byte UTF-8 sequences split across chunks and releases reader lock', async () => {
    const encoded = new TextEncoder().encode('data: {"type":"text-delta","id":"t1","delta":"🚀 café"}\n\n')
    const emojiAt = encoded.indexOf(0xf0)
    const splitA = encoded.subarray(0, emojiAt + 2)
    const splitB = encoded.subarray(emojiAt + 2)

    const stream = streamFromChunks([splitA, splitB])
    const reader = stream.getReader()
    const items: UIMessageChunk<ChatMessage>[] = []
    for await (const item of parseSSEStream<ChatMessage>(reader)) {
      items.push(item)
    }

    expect(items).toEqual([
      { type: 'text-delta', id: 't1', delta: '🚀 café' },
    ])
    // Verify lock was released by acquiring a fresh reader without throwing.
    stream.getReader().releaseLock()
  })
})
