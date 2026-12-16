import { normalizeChatReadingPosition, type ChatReadingPosition } from '@inspector/chat-ui'

/** Separate, bounded metadata: scrolling must never serialize draft text,
 * attachment records or the full conversation. One key per surface + route. */
export function createChatReadingPosition(chatId: string | null, surfaceId: string | null) {
  const key = chatId ? `browser-shell.chat.reading.v1:${encodeURIComponent(JSON.stringify([surfaceId, chatId]))}` : null
  let initial: ChatReadingPosition | null = null
  try {
    if (key) initial = normalizeChatReadingPosition(JSON.parse(window.localStorage.getItem(key) ?? 'null'))
  } catch { /* Unavailable storage must not block the page. */ }
  let serialized = initial ? JSON.stringify(initial) : ''
  return { key: key ?? 'unbound-chat', initial, onChange(position: ChatReadingPosition) {
    if (!key) return
    const next = JSON.stringify(position)
    if (next === serialized) return
    try { window.localStorage.setItem(key, next); serialized = next } catch { /* Best effort. */ }
  } }
}
