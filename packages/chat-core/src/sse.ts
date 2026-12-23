import type { ChatMessage, ChatMessageMetadata, UIMessageChunk } from '@inspector/contracts'

function parseSSEEventBlock<TMessage = ChatMessage, TMetadata = ChatMessageMetadata>(
  block: string,
): UIMessageChunk<TMessage, TMetadata> | undefined {
  if (!block) return undefined
  const dataLines: string[] = []
  for (const line of block.split('\n')) {
    if (line === '' || line.startsWith(':')) continue
    if (line.startsWith('data:')) {
      const value = line.slice(5)
      // WHATWG SSE strips at most one leading U+0020 space after ':'.
      dataLines.push(value.startsWith(' ') ? value.slice(1) : value)
    }
  }
  if (dataLines.length === 0) return undefined
  const payload = dataLines.join('\n').trim()
  if (!payload || payload === '[DONE]') return undefined
  try {
    return JSON.parse(payload) as UIMessageChunk<TMessage, TMetadata>
  } catch {
    // Ignore invalid chunks.
    return undefined
  }
}

/** SSE chunk parser for Vercel AI SDK-formatted streams. */
export async function* parseSSEStream<TMessage = ChatMessage, TMetadata = ChatMessageMetadata>(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): AsyncGenerator<UIMessageChunk<TMessage, TMetadata>, void, unknown> {
  const decoder = new TextDecoder()
  let buffer = ''

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break

      buffer = `${buffer}${decoder.decode(value, { stream: true })}`
        .replace(/\r\n/g, '\n')
        // Defer a lone trailing '\r' until the next chunk in case '\r\n' is split.
        .replace(/\r(?!$)/g, '\n')
      const events = buffer.split('\n\n')
      buffer = events.pop() ?? ''

      for (const block of events) {
        const parsed = parseSSEEventBlock<TMessage, TMetadata>(block)
        if (parsed) yield parsed
      }
    }

    buffer = `${buffer}${decoder.decode()}`
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
    for (const block of buffer.split('\n\n')) {
      const parsed = parseSSEEventBlock<TMessage, TMetadata>(block)
      if (parsed) yield parsed
    }
  } finally {
    reader.releaseLock()
  }
}
