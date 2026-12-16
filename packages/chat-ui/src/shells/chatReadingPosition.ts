/** A stable message identity and its pixel offset, not an absolute scrollTop. */
export type ChatReadingPosition = { kind: 'bottom' } | { kind: 'turn'; key: string; offsetTop: number }

export function normalizeChatReadingPosition(value: unknown): ChatReadingPosition | null {
  if (!value || typeof value !== 'object' || !('kind' in value)) return null
  if (value.kind === 'bottom') return { kind: 'bottom' }
  if (value.kind !== 'turn' || !('key' in value) || !('offsetTop' in value)
    || typeof value.key !== 'string' || !value.key || value.key.length > 2048
    || typeof value.offsetTop !== 'number' || !Number.isFinite(value.offsetTop)
    || Math.abs(value.offsetTop) > 10_000_000) return null
  return { kind: 'turn', key: value.key, offsetTop: value.offsetTop }
}
