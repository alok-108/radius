import { createHash } from 'node:crypto'
import path from 'node:path'
import { ChatVisualizationStore } from './chat-visualization-store.ts'

import type { CanonicalRadiusAgentEvent, NormalizedFilePatch } from '@inspector/chat-core'
// Namespace import + unwrap (mirrors pi-event-normalizer): chat-core value
// imports only link reliably via subpath + CJS default-interop unwrapping
// under the node:test tsx loader.
import * as canonicalRadiusEventsModule from '@inspector/chat-core/agent/canonical-radius-events'

type CanonicalRadiusEventsModule = typeof import('@inspector/chat-core/agent/canonical-radius-events')

function unwrapModuleNamespace<T extends object>(module: T): T {
  const defaultExport = Reflect.get(module, 'default')
  return defaultExport && typeof defaultExport === 'object' ? defaultExport as T : module
}

const { filePatchFromPayload, filePatchesFromToolCompletion } =
  unwrapModuleNamespace(canonicalRadiusEventsModule) as CanonicalRadiusEventsModule
import type { BrowserShellChatEndPayload } from '@shared/chat/contracts'
import {
  ensureAgentChatSchema,
  openAgentChatDatabase,
  readSubagentThreadIndexWatermark,
  type AgentChatDatabase,
  type StatementLike,
} from './chat-sqlite.ts'
import { ChatBlobStore, type ChatBlobReadResult } from './chat-blob-store.ts'
import { CodexCommandOutputStore } from '../codex/command-output-store.ts'
import { SubagentStore } from './subagent-store.ts'
import { extractEventImageBlobs } from './chat-event-blobs.ts'
import { radiusBrowserStatePath } from '../persistence/radius-browser-state.ts'
import { restorationSourceJsonFromProjection } from './chat-turn-restoration-layout.ts'

export type ChatTurnStatus = 'running' | 'completed' | 'failed' | 'cancelled'

export interface ChatTurnRecord {
  id: string
  conversationId: string
  requestId: string
  status: ChatTurnStatus
  model: string
  activeTurnIndex: number
  replaceFromTurnIndex?: number
  createdAt: number
  completedAt?: number
  error?: string
}

export interface ChatTurnHydrationRecord extends ChatTurnRecord {
  events: CanonicalRadiusAgentEvent[]
  end?: BrowserShellChatEndPayload
}

export interface ChatTurnEventVisitRecord extends ChatTurnRecord {
  end?: BrowserShellChatEndPayload
}

export interface ChatTurnEventVisitResult {
  turn: ChatTurnEventVisitRecord
  eventCount: number
  payloadBytes: number
  admitted: boolean
  parseFailed: boolean
}

export interface ChatTurnStoredViewportProjection {
  turn: ChatTurnEventVisitRecord
  schemaVersion: number
  projectionJson: string
}

export interface ChatTurnHydrationOptions {
  recentTurnLimit?: number
  beforeTurnIndex?: number
  /** Select one exact transcript turn for viewport projection. */
  turnIndex?: number
  maxEventCount?: number
  maxPayloadBytes?: number
}

export interface ChatTurnHydrationPage {
  turns: ChatTurnHydrationRecord[]
  totalTurns: number
  hydratedEventCount: number
  hydratedPayloadBytes: number
  hasEarlierTurns: boolean
  oldestHydratedTurnIndex?: number
  omittedEventCount: number
}

export interface ChatTurnFileChangeRecord {
  turnId: string
  seq: number
  eventId: string
  runId: string
  projectPath: string | null
  toolId: string | null
  path: string
  status: 'added' | 'modified' | 'deleted'
  additions: number
  deletions: number
  patch: string | null
  displayDiff: string | null
  firstChangedLine: number | null
  snapshotScope?: 'item' | 'turn'
  isBinary: boolean
  createdAt: number
}

/** A file-change row without its patch text: enough for the diff file list. */
export interface ChatTurnFileChangeSummary extends Omit<ChatTurnFileChangeRecord, 'patch' | 'displayDiff'> {
  /** fileChangeContentHash of the (read-normalized) patch and display diff. */
  contentHash: string
  /** UTF-8 bytes of the patch, or null when the record has none. */
  patchBytes: number | null
  hasDisplayDiff: boolean
}

/** Content identity of a file change; null and empty texts are equivalent. */
export function fileChangeContentHash(patch: string | null | undefined, displayDiff: string | null | undefined): string {
  return createHash('sha256').update(patch ?? '').update('\0').update(displayDiff ?? '').digest('hex')
}

type FileChangeContentSummary = Pick<ChatTurnFileChangeSummary, 'contentHash' | 'patchBytes' | 'hasDisplayDiff'>

/** Drops a record's texts, describing them by `content` (computed from the texts by default). */
export function summarizeFileChange(
  record: ChatTurnFileChangeRecord,
  content: FileChangeContentSummary = {
    contentHash: fileChangeContentHash(record.patch, record.displayDiff),
    patchBytes: record.patch ? Buffer.byteLength(record.patch, 'utf8') : null,
    hasDisplayDiff: Boolean(record.displayDiff),
  },
): ChatTurnFileChangeSummary {
  const { patch: _patch, displayDiff: _displayDiff, ...metadata } = record
  return { ...metadata, ...content }
}

export interface ChatTurnJournal {
  createTurn(record: ChatTurnRecord): void
  completeTurn(turnId: string, status: ChatTurnStatus, error?: string, completedAt?: number, reportedRunId?: string): void
  appendEvents(events: CanonicalRadiusAgentEvent[]): void
  flushTurn(turnId: string): void
  flushAll(): void
  getEventsAfter(turnId: string, afterSeq: number): CanonicalRadiusAgentEvent[]
  /**
   * At most `limit` events after a cursor, stopping early once `maxBytes` of
   * stored payload has been read (the first event is always returned). Only
   * the rows returned are read and parsed, however long the turn is. `more`
   * says whether the turn has events past the page.
   */
  readEventsAfter(
    turnId: string,
    afterSeq: number,
    bounds: { limit: number; maxBytes: number },
  ): { events: CanonicalRadiusAgentEvent[]; bytes: number; more: boolean }
  /** A conversation's turns, oldest first, without loading their events. */
  listConversationTurns(conversationId: string): ChatTurnRecord[]
  /**
   * Hydrate a conversation's turns. With `recentTurnLimit` only the most-recent
   * N turns' events are loaded (bounding renderer memory for long conversations);
   * earlier turns are fetched on demand when the user reveals them.
   */
  getConversationTurns(
    conversationId: string,
    options?: ChatTurnHydrationOptions,
  ): ChatTurnHydrationRecord[]
  /** Bounded page with migration metadata for lazy historical hydration. */
  getConversationTurnsPage(
    conversationId: string,
    options?: ChatTurnHydrationOptions,
  ): ChatTurnHydrationPage
  /**
   * Visit one exact turn without materializing its raw event array. This is the
   * historical viewport path: main reduces each parsed row immediately and the
   * renderer receives only the bounded rich projection.
   */
  visitConversationTurnEvents(
    conversationId: string,
    turnIndex: number,
    options: Pick<ChatTurnHydrationOptions, 'maxEventCount' | 'maxPayloadBytes'>,
    visitor: (event: CanonicalRadiusAgentEvent, payloadBytes: number) => void,
  ): ChatTurnEventVisitResult | null
  /**
   * Cooperative variant for large historical turns. It yields between bounded
   * row batches so projection work cannot monopolize Electron's main thread.
   */
  visitConversationTurnEventsAsync(
    conversationId: string,
    turnIndex: number,
    options: Pick<ChatTurnHydrationOptions, 'maxEventCount' | 'maxPayloadBytes'>,
    visitor: (event: CanonicalRadiusAgentEvent, payloadBytes: number) => void,
  ): Promise<ChatTurnEventVisitResult | null>
  /** Read a versioned derived projection without touching the canonical event rows. */
  getStoredViewportProjection(
    conversationId: string,
    turnIndex: number,
    schemaVersion: number,
  ): ChatTurnStoredViewportProjection | null
  /** Persist disposable derived data; canonical turns/events remain authoritative. */
  storeViewportProjection(turnId: string, schemaVersion: number, projectionJson: string): void
  /** Total turn count for a conversation (for "N earlier turns" affordances). */
  countConversationTurns(conversationId: string): number
  /** Highest active_turn_index issued in a conversation (user or agent turns), or null. */
  maxActiveTurnIndex(conversationId: string): number | null
  /** Highest active_turn_index of a user-originated (non agent-initiated) turn, or null. */
  maxUserActiveTurnIndex(conversationId: string): number | null
  /** Number of distinct user-originated turn indexes in a conversation. */
  countUserTurnIndexes(conversationId: string): number
  getTurnConversationId(turnId: string): string | null
  getEndPayload(turnId: string): BrowserShellChatEndPayload | undefined
  getFileChangesForTurn(turnId: string, projectPath?: string | null): ChatTurnFileChangeRecord[]
  getFileChangeSummariesForTurn(turnId: string, projectPath?: string | null): ChatTurnFileChangeSummary[]
  /** Resolve an image blob reference (extracted at storage time) to bytes. */
  readBlob(refId: string): ChatBlobReadResult | null
  /**
   * File-back large inline image bytes to the blob store, returning a ref'd copy
   * of the event (idempotent — no-op if the images are already refs). Called at
   * the live fan-out so the renderer stream and journal share one extraction.
   */
  fileBackEventImages(event: CanonicalRadiusAgentEvent): CanonicalRadiusAgentEvent
}

const JOURNAL_FLUSH_DELAY_MS = 8
const JOURNAL_MAX_BATCH_SIZE = 64
const JOURNAL_MAX_DEPTH = 12
const JOURNAL_MAX_OBJECT_KEYS = 200
const JOURNAL_MAX_ARRAY_ITEMS = 500
const JOURNAL_MAX_STRING_CHARS = 200_000
const JOURNAL_MAX_EVENT_JSON_CHARS = 1_000_000
const VIEWPORT_EVENT_VISIT_YIELD_MAX_EVENTS = 32
const VIEWPORT_EVENT_VISIT_YIELD_MAX_BYTES = 256 * 1024

const FULL_FILE_CONTENT_KEYS = new Set([
  'beforeFullFileContent',
  'afterFullFileContent',
])
const DIFF_CONTENT_KEYS = new Set(['diff', 'diffString', 'patch'])

type JournalJson =
  | string
  | number
  | boolean
  | null
  | JournalJson[]
  | { [key: string]: JournalJson }

interface JournalSanitizeState {
  seen: WeakSet<object>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function truncateJournalString(value: string): string {
  if (value.length <= JOURNAL_MAX_STRING_CHARS) return value
  return `${value.slice(0, JOURNAL_MAX_STRING_CHARS)}\n... truncated ${value.length - JOURNAL_MAX_STRING_CHARS} chars for chat journal ...`
}

function hasDiffContent(value: Record<string, unknown>, seen = new WeakSet<object>(), depth = 0): boolean {
  if (depth >= JOURNAL_MAX_DEPTH || seen.has(value)) return false
  seen.add(value)
  for (const key of DIFF_CONTENT_KEYS) {
    if (typeof value[key] === 'string' && value[key].length > 0) return true
  }
  const details = value.details
  if (isRecord(details)) return hasDiffContent(details, seen, depth + 1)
  return false
}

function omittedJournalContent(value: unknown): JournalJson {
  return {
    omitted: true,
    reason: 'full file content omitted from chat journal because a diff is available',
    ...(typeof value === 'string' ? { originalLength: value.length } : {}),
  }
}

function sanitizeJournalValue(value: unknown, state: JournalSanitizeState, depth = 0): JournalJson | undefined {
  if (value === null) return null
  if (typeof value === 'string') return truncateJournalString(value)
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'boolean') return value
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') return undefined

  if (depth >= JOURNAL_MAX_DEPTH) return '[truncated: max journal depth reached]'

  if (Array.isArray(value)) {
    if (state.seen.has(value)) return '[Circular]'
    state.seen.add(value)
    const output: JournalJson[] = []
    const limit = Math.min(value.length, JOURNAL_MAX_ARRAY_ITEMS)
    for (let index = 0; index < limit; index++) {
      output.push(sanitizeJournalValue(value[index], state, depth + 1) ?? null)
    }
    if (value.length > limit) {
      output.push(`[truncated: ${value.length - limit} array items omitted from chat journal]`)
    }
    state.seen.delete(value)
    return output
  }

  if (!isRecord(value)) return String(value)
  if (state.seen.has(value)) return '[Circular]'
  state.seen.add(value)

  const output: Record<string, JournalJson> = {}
  const entries = Object.entries(value)
  const hasDiff = hasDiffContent(value)
  const limit = Math.min(entries.length, JOURNAL_MAX_OBJECT_KEYS)
  for (let index = 0; index < limit; index++) {
    const [key, current] = entries[index]
    if (key === 'raw') continue
    if (hasDiff && FULL_FILE_CONTENT_KEYS.has(key)) {
      output[key] = omittedJournalContent(current)
      continue
    }
    const sanitized = sanitizeJournalValue(current, state, depth + 1)
    if (sanitized !== undefined) output[key] = sanitized
  }
  if (entries.length > limit) {
    output.__journalTruncatedKeys = `${entries.length - limit} object keys omitted from chat journal`
  }

  state.seen.delete(value)
  return output
}

function sqliteText(value: unknown, fallback: string): string {
  if (typeof value === 'string' && value.length > 0) return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return fallback
}

function sqliteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function journalPayload(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return {}
  const sanitized = sanitizeJournalValue(value, { seen: new WeakSet<object>() })
  return isRecord(sanitized) ? sanitized : {}
}

function normalizeProjectPathForFileChange(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim()
  return normalized.length > 0 ? normalized : null
}

function normalizeFileChangePath(value: unknown, projectPath?: unknown): string | null {
  if (typeof value !== 'string') return null
  let normalized = value.trim().replace(/\\/g, '/')
  const isAbsolutePath = path.posix.isAbsolute(normalized) || /^[A-Za-z]:\//.test(normalized)
  const normalizedProjectPath = typeof projectPath === 'string'
    ? projectPath.trim().replace(/\\/g, '/').replace(/\/+$/, '')
    : ''
  if (normalizedProjectPath) {
    const comparablePath = normalized.replace(/^\/+/, '')
    const comparableProjectPath = normalizedProjectPath.replace(/^\/+/, '')
    if (comparablePath === comparableProjectPath || comparablePath.startsWith(`${comparableProjectPath}/`)) {
      normalized = comparablePath.slice(comparableProjectPath.length)
    } else if (isAbsolutePath) {
      return null
    }
  }
  normalized = normalized.replace(/^\/+/, '')
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) return null
  return normalized
}

function normalizeFileChangePatchPath(
  patch: string | undefined | null,
  sourcePath: string,
  normalizedPath: string,
): string | undefined | null {
  if (!patch || sourcePath === normalizedPath) return patch
  const source = sourcePath.trim().replace(/\\/g, '/')
  const sourceWithoutLeadingSlash = source.replace(/^\/+/, '')
  if (!sourceWithoutLeadingSlash || sourceWithoutLeadingSlash === normalizedPath) return patch

  const replacements: Array<[string, string]> = [
    [`a/${sourceWithoutLeadingSlash}`, `a/${normalizedPath}`],
    [`b/${sourceWithoutLeadingSlash}`, `b/${normalizedPath}`],
    [source, normalizedPath],
  ]
  return patch.split('\n').map((line) => {
    if (!line.startsWith('diff --git ') && !line.startsWith('--- ') && !line.startsWith('+++ ')) return line
    let normalizedLine = line
    for (const [from, to] of replacements) normalizedLine = normalizedLine.split(from).join(to)
    return normalizedLine
  }).join('\n')
}

function normalizeFileChangeStatus(
  value: unknown,
  payload: Record<string, unknown> = {},
): ChatTurnFileChangeRecord['status'] {
  if (value === 'add' || value === 'added' || value === 'new') return 'added'
  if (value === 'delete' || value === 'deleted' || value === 'remove' || value === 'removed') return 'deleted'
  if (payload.newFile === true) return 'added'
  if (payload.beforeFullFileContent === '' && typeof payload.afterFullFileContent === 'string') return 'added'
  if (typeof payload.beforeFullFileContent === 'string' && typeof payload.afterFullFileContent !== 'string') return 'deleted'
  if (typeof payload.afterFullFileContent === 'string' && typeof payload.beforeFullFileContent !== 'string') return 'added'
  return 'modified'
}

interface JournalFileChangePayload {
  path: string
  status: ChatTurnFileChangeRecord['status']
  additions: number
  deletions: number
  patch: string | null
  displayDiff: string | null
  firstChangedLine: number | null
  isBinary: boolean
}

type FileChangeSnapshotScope = NonNullable<ChatTurnFileChangeRecord['snapshotScope']>

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined
}

function fileChangeSourcePath(...records: Array<Record<string, unknown> | undefined>): string | undefined {
  for (const record of records) {
    if (!record) continue
    const candidate = record.path ?? record.file_path ?? record.filePath
    if (typeof candidate === 'string' && candidate.trim()) return candidate
  }
  return undefined
}

// Patch extraction/synthesis is shared with the harness normalizers via
// chat-core (filePatchFromPayload / filePatchesFromToolCompletion) so every
// provider — and the backfill of already-persisted events — produces the same
// records for the Last-turn diffs pipeline.
function journalFileChangeFromNormalizedPatch(
  file: NormalizedFilePatch,
  projectPath?: unknown,
): JournalFileChangePayload | null {
  const path = normalizeFileChangePath(file.path, projectPath)
  if (!path) return null
  return {
    path,
    status: file.kind === 'add' ? 'added' : file.kind === 'delete' ? 'deleted' : 'modified',
    additions: file.linesAdded ?? 0,
    deletions: file.linesRemoved ?? 0,
    patch: normalizeFileChangePatchPath(file.patch, file.path, path) ?? null,
    displayDiff: normalizeFileChangePatchPath(file.displayDiff, file.path, path) ?? null,
    firstChangedLine: file.firstChangedLine ?? null,
    isBinary: file.isBinary === true,
  }
}

function extractJournalFileChanges(event: CanonicalRadiusAgentEvent): JournalFileChangePayload[] {
  if (event.kind === 'file.patch.updated') {
    const file = recordValue(event.payload.file) ?? event.payload
    const change = filePatchFromPayload(file)
    if (!change) return []
    // The shared patch normalizer deliberately makes paths display-relative.
    // Preserve the canonical event's source path for the project-boundary
    // check so an absolute path outside this conversation's worktree cannot be
    // turned into a plausible project-relative path by dropping its leading `/`.
    const sourcePath = typeof file.path === 'string' ? file.path : change.path
    const journalChange = journalFileChangeFromNormalizedPatch(
      { ...change, path: sourcePath },
      event.payload.projectPath,
    )
    return journalChange ? [journalChange] : []
  }
  if (event.kind !== 'tool.completed' || event.status === 'cancelled' || event.status === 'failed') {
    return []
  }
  const tool = recordValue(event.payload.tool)
  const toolKind = event.payload.kind ?? tool?.kind
  const normalizedFiles = filePatchesFromToolCompletion({
    toolName: stringValue(event.payload.toolName),
    toolLabel: stringValue(event.payload.label),
    ...(typeof toolKind === 'string' ? { toolKind } : {}),
    args: event.payload.args,
    result: event.payload.result,
    ...(typeof event.payload.text === 'string' ? { text: event.payload.text } : {}),
  })

  const args = recordValue(event.payload.args)
  const result = recordValue(event.payload.result)
  const success = recordValue(result?.success) ?? result
  const rawFiles = Array.isArray(success?.files)
    ? success.files.map(recordValue).filter((file): file is Record<string, unknown> => Boolean(file))
    : []

  return normalizedFiles
    .map((file, index) => {
      // Apply-patch completions can carry several absolute paths. The shared
      // normalizer makes those paths display-relative, so recover the matching
      // raw file entry before enforcing the conversation project boundary.
      const matchingRawFile = rawFiles.find((rawFile) => filePatchFromPayload(rawFile)?.path === file.path)
        ?? rawFiles[index]
      const sourcePath = fileChangeSourcePath(matchingRawFile, success, args) ?? file.path
      return journalFileChangeFromNormalizedPatch(
        { ...file, path: sourcePath },
        event.payload.projectPath,
      )
    })
    .filter((file): file is JournalFileChangePayload => file !== null)
}

function fileChangeSnapshotScope(event: CanonicalRadiusAgentEvent): FileChangeSnapshotScope | null {
  if (event.kind !== 'file.patch.updated') return null
  return event.payload.snapshotScope === 'turn' ? 'turn' : 'item'
}

function minimalJournalEvent(event: CanonicalRadiusAgentEvent, reason: string): CanonicalRadiusAgentEvent {
  const turnId = sqliteText(event.turnId, 'unknown-turn')
  const seq = sqliteNumber(event.seq, 0)
  return {
    protocol: 'radius.agent.event',
    version: 1,
    eventId: sqliteText(event.eventId, `${turnId}:${seq}`),
    conversationId: sqliteText(event.conversationId, 'unknown-conversation'),
    turnId,
    seq,
    createdAt: sqliteNumber(event.createdAt, Date.now()),
    kind: 'system.notice',
    status: 'failed',
    source: sqliteText(event.source, 'pi') as CanonicalRadiusAgentEvent['source'],
    runId: sqliteText(event.runId, 'unknown-run'),
    payload: {
      level: 'warn',
      message: 'A streamed chat event was too large or malformed to persist verbatim.',
      originalKind: typeof event.kind === 'string' ? event.kind : 'unknown',
      reason,
    },
  }
}

function eventForJournal(event: CanonicalRadiusAgentEvent): CanonicalRadiusAgentEvent {
  const turnId = sqliteText(event.turnId, 'unknown-turn')
  const seq = sqliteNumber(event.seq, 0)
  const journalEvent: CanonicalRadiusAgentEvent = {
    protocol: 'radius.agent.event',
    version: 1,
    eventId: sqliteText(event.eventId, `${turnId}:${seq}`),
    conversationId: sqliteText(event.conversationId, 'unknown-conversation'),
    turnId,
    seq,
    ...(typeof event.parentId === 'string' && event.parentId.length > 0 ? { parentId: event.parentId } : {}),
    createdAt: sqliteNumber(event.createdAt, Date.now()),
    kind: typeof event.kind === 'string' ? event.kind : 'system.notice',
    ...(typeof event.status === 'string' ? { status: event.status } : {}),
    source: sqliteText(event.source, 'pi') as CanonicalRadiusAgentEvent['source'],
    runId: sqliteText(event.runId, 'unknown-run'),
    payload: journalPayload(event.payload),
  }

  const payloadJson = JSON.stringify(journalEvent)
  if (typeof payloadJson === 'string' && payloadJson.length <= JOURNAL_MAX_EVENT_JSON_CHARS) {
    return journalEvent
  }
  return minimalJournalEvent(event, `serialized event length exceeded ${JOURNAL_MAX_EVENT_JSON_CHARS} chars`)
}

function stringifyEventForJournal(event: CanonicalRadiusAgentEvent, sourceEvent = event): string {
  try {
    const payload = JSON.stringify(event)
    if (typeof payload === 'string' && payload.length <= JOURNAL_MAX_EVENT_JSON_CHARS) return payload
  } catch (error) {
    const fallback = minimalJournalEvent(sourceEvent, error instanceof Error ? error.message : String(error))
    return JSON.stringify(fallback)
  }
  return JSON.stringify(minimalJournalEvent(sourceEvent, 'JSON.stringify returned a non-string result'))
}

type FileChangeRow = {
  turn_id: string
  seq: number
  event_id: string
  run_id: string
  project_path?: string | null
  tool_id?: string | null
  path: string
  status: string
  additions: number
  deletions: number
  patch?: string | null
  display_diff?: string | null
  first_changed_line?: number | null
  snapshot_scope?: string | null
  is_binary: number
  created_at: number
  content_hash?: string | null
  patch_bytes?: number | null
  display_diff_bytes?: number | null
}

function fileChangeRecordFromRow(record: FileChangeRow): ChatTurnFileChangeRecord {
  const normalizedPath = normalizeFileChangePath(record.path, record.project_path) ?? record.path
  return {
    turnId: record.turn_id,
    seq: record.seq,
    eventId: record.event_id,
    runId: record.run_id,
    projectPath: record.project_path ?? null,
    toolId: record.tool_id ?? null,
    path: normalizedPath,
    status: normalizeFileChangeStatus(record.status),
    additions: record.additions,
    deletions: record.deletions,
    patch: normalizeFileChangePatchPath(record.patch, record.path, normalizedPath) ?? null,
    displayDiff: normalizeFileChangePatchPath(record.display_diff, record.path, normalizedPath) ?? null,
    firstChangedLine: typeof record.first_changed_line === 'number' && Number.isFinite(record.first_changed_line)
      ? record.first_changed_line
      : null,
    ...(record.snapshot_scope === 'item' || record.snapshot_scope === 'turn'
      ? { snapshotScope: record.snapshot_scope }
      : {}),
    isBinary: record.is_binary === 1,
    createdAt: record.created_at,
  }
}

export class SqliteChatTurnJournal implements ChatTurnJournal {
  private readonly visualizations: ChatVisualizationStore
  private readonly db: AgentChatDatabase
  private readonly insertTurn: StatementLike
  private readonly completeTurnStmt: StatementLike
  private readonly insertEvent: StatementLike
  private readonly insertFileChange: StatementLike
  private readonly selectSnapshotFileChanges: StatementLike
  private readonly deleteSnapshotFileChange: StatementLike
  private readonly deleteLegacyToolFileChange: StatementLike
  private readonly deleteNonTurnFileChangesForCompleteSnapshot: StatementLike
  private readonly selectEventsAfter: StatementLike
  private readonly selectEventsAfterBounded: StatementLike
  private readonly selectTurnsByConversation: StatementLike
  private readonly selectTurnByConversationAndIndex: StatementLike
  private readonly selectMaxTurnIndexByConversation: StatementLike
  private readonly selectMaxUserTurnIndexByConversation: StatementLike
  private readonly selectUserTurnIndexCountByConversation: StatementLike
  private readonly selectFileChangeEventsForTurn: StatementLike
  private readonly selectSubagentIdsForTurn: StatementLike
  private readonly selectEventHydrationMetadataForTurn: StatementLike
  private readonly selectEventPayloadForTurnSeq: StatementLike
  private readonly selectViewportProjectionByTurn: StatementLike
  private readonly selectEventIdentityForTurn: StatementLike
  private readonly upsertViewportProjection: StatementLike
  private readonly deleteViewportProjectionForTurn: StatementLike
  private readonly selectTurn: StatementLike
  private readonly selectTurnConversation: StatementLike
  private readonly deleteEventsForTurn: StatementLike
  private readonly deleteFileChangesForTurn: StatementLike
  private readonly deleteTurn: StatementLike
  private readonly selectFileChangesForTurn: StatementLike
  private readonly selectFileChangesForTurnAndProject: StatementLike
  private readonly selectFileChangeSummariesForTurn: StatementLike
  private readonly selectFileChangeSummariesForTurnAndProject: StatementLike
  private readonly selectFileChangeContent: StatementLike
  private readonly selectIndexedSubagentIdsForTurn: StatementLike
  private readonly selectTurnHasUnindexedEvents: StatementLike
  private readonly deleteSubagentThreadsForTurn: StatementLike
  private readonly subagentThreadIndexWatermark: number
  private readonly appendTransaction: (events: CanonicalRadiusAgentEvent[]) => void
  private readonly rebuildFileChangesTransaction: (turnId: string, events: CanonicalRadiusAgentEvent[]) => void
  private readonly backfilledFileChangesTurnIds = new Set<string>()
  private readonly pendingEvents: CanonicalRadiusAgentEvent[] = []
  private flushTimer: NodeJS.Timeout | null = null
  private readonly blobStore: ChatBlobStore
  private readonly commandOutputStore: CodexCommandOutputStore
  private readonly subagentStore: SubagentStore

  constructor(db: AgentChatDatabase, blobDir: string = radiusBrowserStatePath('chat-blobs')) {
    this.db = db
    this.blobStore = new ChatBlobStore(blobDir)
    this.commandOutputStore = new CodexCommandOutputStore(path.join(path.dirname(blobDir), 'codex-command-output'))
    this.subagentStore = new SubagentStore(path.join(path.dirname(blobDir), 'codex-subagents'))
    ensureAgentChatSchema(this.db)
    this.visualizations = new ChatVisualizationStore(this.db)

    this.insertTurn = this.db.prepare(`
      INSERT INTO turns (id, conversation_id, request_id, status, model, active_turn_index, created_at, completed_at, error)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO NOTHING
    `)
    this.completeTurnStmt = this.db.prepare(`
      UPDATE turns
      SET status = ?, completed_at = ?, error = ?, reported_run_id = ?
      WHERE id = ?
    `)
    this.insertEvent = this.db.prepare(`
      INSERT OR IGNORE INTO events (turn_id, seq, event_id, kind, created_at, payload_json)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
    this.insertFileChange = this.db.prepare(`
      INSERT OR REPLACE INTO turn_file_changes (
        turn_id,
        seq,
        event_id,
        run_id,
        project_path,
        tool_id,
        path,
        status,
        additions,
        deletions,
        patch,
        display_diff,
        first_changed_line,
        snapshot_scope,
        is_binary,
        created_at,
        content_hash
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    this.selectSnapshotFileChanges = this.db.prepare(`
      SELECT path
      FROM turn_file_changes
      WHERE turn_id = ?
        AND snapshot_scope = ?
        AND project_path IS ?
        AND (snapshot_scope = 'turn' OR tool_id IS ?)
    `)
    this.deleteSnapshotFileChange = this.db.prepare(`
      DELETE FROM turn_file_changes
      WHERE turn_id = ?
        AND snapshot_scope = ?
        AND project_path IS ?
        AND (snapshot_scope = 'turn' OR tool_id IS ?)
        AND path = ?
    `)
    this.deleteLegacyToolFileChange = this.db.prepare(`
      DELETE FROM turn_file_changes
      WHERE turn_id = ?
        AND snapshot_scope IS NULL
        AND project_path IS ?
        AND tool_id IS ?
        AND path = ?
    `)
    this.deleteNonTurnFileChangesForCompleteSnapshot = this.db.prepare(`
      DELETE FROM turn_file_changes
      WHERE turn_id = ?
        AND (project_path IS ? OR project_path IS NULL)
        AND (snapshot_scope IS NULL OR snapshot_scope != 'turn')
    `)
    this.selectEventsAfter = this.db.prepare(`
      SELECT payload_json FROM events
      WHERE turn_id = ? AND seq > ?
      ORDER BY seq ASC
    `)
    this.selectEventsAfterBounded = this.db.prepare(`
      SELECT payload_json FROM events
      WHERE turn_id = ? AND seq > ?
      ORDER BY seq ASC
      LIMIT ?
    `)
    this.selectTurnsByConversation = this.db.prepare(`
      SELECT id, conversation_id, request_id, status, model, active_turn_index, created_at, completed_at, error
      FROM turns
      WHERE conversation_id = ?
      ORDER BY created_at ASC, id ASC
    `)
    this.selectMaxTurnIndexByConversation = this.db.prepare(`
      SELECT MAX(active_turn_index) AS max_index FROM turns WHERE conversation_id = ?
    `)
    this.selectMaxUserTurnIndexByConversation = this.db.prepare(`
      SELECT MAX(active_turn_index) AS max_index FROM turns
      WHERE conversation_id = ? AND request_id NOT LIKE 'agent-init-%'
    `)
    this.selectUserTurnIndexCountByConversation = this.db.prepare(`
      SELECT COUNT(DISTINCT active_turn_index) AS turn_count FROM turns
      WHERE conversation_id = ? AND request_id NOT LIKE 'agent-init-%'
    `)
    this.selectTurnByConversationAndIndex = this.db.prepare(`
      SELECT id, conversation_id, request_id, status, model, active_turn_index, created_at, completed_at, error
      FROM turns
      WHERE conversation_id = ? AND active_turn_index = ?
      ORDER BY created_at DESC, id DESC
      LIMIT 1
    `)
    // Only these kinds can produce or retract file-change rows (see
    // extractJournalFileChanges/fileChangeSnapshotScope); skip every other payload.
    this.selectFileChangeEventsForTurn = this.db.prepare(`
      SELECT payload_json FROM events
      WHERE turn_id = ? AND kind IN ('file.patch.updated', 'tool.completed')
      ORDER BY seq ASC
    `)
    this.selectSubagentIdsForTurn = this.db.prepare(`
      SELECT DISTINCT json_extract(payload_json, '$.payload.args.agentThreadId') AS thread_id
      FROM events
      WHERE turn_id = ? AND kind = 'tool.completed'
        AND json_extract(payload_json, '$.payload.toolName') IN ('CodexSubagentActivity', 'ClaudeSubagentActivity')
    `)
    // Hydration intentionally inspects only small row metadata first. Payload
    // JSON is fetched by (turn, seq) only after the row is admitted under the
    // aggregate event and byte budgets, so excluded history never enters a JS
    // string or JSON.parse in main. octet_length() is answered from the record
    // header; length(CAST(... AS BLOB)) would read every payload page.
    this.selectEventHydrationMetadataForTurn = this.db.prepare(`
      SELECT seq, octet_length(payload_json) AS payload_bytes
      FROM events
      WHERE turn_id = ?
      ORDER BY seq ASC
    `)
    this.selectEventPayloadForTurnSeq = this.db.prepare(`
      SELECT payload_json FROM events
      WHERE turn_id = ? AND seq = ?
    `)
    this.selectViewportProjectionByTurn = this.db.prepare(`
      SELECT schema_version, event_count, last_event_seq, projection_json
      FROM turn_viewport_projections
      WHERE turn_id = ? AND schema_version = ?
    `)
    this.selectEventIdentityForTurn = this.db.prepare(`
      SELECT COUNT(*) AS event_count, COALESCE(MAX(seq), 0) AS last_event_seq
      FROM events
      WHERE turn_id = ?
    `)
    this.upsertViewportProjection = this.db.prepare(`
      INSERT INTO turn_viewport_projections (
        turn_id, schema_version, event_count, last_event_seq, projection_json, created_at, restoration_source_json
      )
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(turn_id) DO UPDATE SET
        schema_version = excluded.schema_version,
        event_count = excluded.event_count,
        last_event_seq = excluded.last_event_seq,
        projection_json = excluded.projection_json,
        created_at = excluded.created_at,
        restoration_source_json = excluded.restoration_source_json
    `)
    this.deleteViewportProjectionForTurn = this.db.prepare(
      'DELETE FROM turn_viewport_projections WHERE turn_id = ?',
    )
    this.selectTurn = this.db.prepare(`
      SELECT status, error, created_at, completed_at, reported_run_id FROM turns WHERE id = ?
    `)
    this.selectTurnConversation = this.db.prepare(`
      SELECT conversation_id FROM turns WHERE id = ?
    `)
    this.deleteEventsForTurn = this.db.prepare('DELETE FROM events WHERE turn_id = ?')
    this.deleteFileChangesForTurn = this.db.prepare('DELETE FROM turn_file_changes WHERE turn_id = ?')
    this.deleteTurn = this.db.prepare('DELETE FROM turns WHERE id = ?')
    this.selectFileChangesForTurn = this.db.prepare(`
      SELECT turn_id, seq, event_id, run_id, project_path, tool_id, path, status, additions, deletions, patch, display_diff, first_changed_line, snapshot_scope, is_binary, created_at
      FROM turn_file_changes
      WHERE turn_id = ?
      ORDER BY seq ASC, path ASC
    `)
    this.selectFileChangesForTurnAndProject = this.db.prepare(`
      SELECT turn_id, seq, event_id, run_id, project_path, tool_id, path, status, additions, deletions, patch, display_diff, first_changed_line, snapshot_scope, is_binary, created_at
      FROM turn_file_changes
      WHERE turn_id = ? AND (project_path = ? OR project_path IS NULL)
      ORDER BY seq ASC, path ASC
    `)
    // Summaries never read patch/display_diff: octet_length() is answered from
    // the record header, and every other column is stored before the patches.
    const fileChangeSummaryColumns = `turn_id, seq, event_id, run_id, project_path, tool_id, path, status, additions, deletions,
      first_changed_line, snapshot_scope, is_binary, created_at, content_hash,
      octet_length(patch) AS patch_bytes, octet_length(display_diff) AS display_diff_bytes`
    this.selectFileChangeSummariesForTurn = this.db.prepare(`
      SELECT ${fileChangeSummaryColumns}
      FROM turn_file_changes
      WHERE turn_id = ?
      ORDER BY seq ASC, path ASC
    `)
    this.selectFileChangeSummariesForTurnAndProject = this.db.prepare(`
      SELECT ${fileChangeSummaryColumns}
      FROM turn_file_changes
      WHERE turn_id = ? AND (project_path = ? OR project_path IS NULL)
      ORDER BY seq ASC, path ASC
    `)
    this.selectFileChangeContent = this.db.prepare(`
      SELECT patch, display_diff FROM turn_file_changes
      WHERE turn_id = ? AND seq = ? AND path = ?
    `)
    this.selectIndexedSubagentIdsForTurn = this.db.prepare(
      'SELECT thread_id FROM turn_subagent_threads WHERE turn_id = ?',
    )
    this.selectTurnHasUnindexedEvents = this.db.prepare(
      'SELECT 1 FROM events WHERE turn_id = ? AND rowid <= ? LIMIT 1',
    )
    this.deleteSubagentThreadsForTurn = this.db.prepare('DELETE FROM turn_subagent_threads WHERE turn_id = ?')
    this.subagentThreadIndexWatermark = readSubagentThreadIndexWatermark(this.db) ?? Number.MAX_SAFE_INTEGER
    const appendEvents = (events: CanonicalRadiusAgentEvent[]) => {
      for (const event of events) this.insertOneEvent(event)
    }
    this.appendTransaction = this.db.transaction(
      appendEvents as (...args: unknown[]) => void,
    ) as typeof appendEvents
    const rebuildFileChanges = (turnId: string, events: CanonicalRadiusAgentEvent[]) => {
      this.deleteFileChangesForTurn.run(turnId)
      for (const event of events) this.insertFileChangeEvent(event)
    }
    this.rebuildFileChangesTransaction = this.db.transaction(
      rebuildFileChanges as (...args: unknown[]) => void,
    ) as typeof rebuildFileChanges
  }

  createTurn(record: ChatTurnRecord): void {
    if (typeof record.replaceFromTurnIndex === 'number' && Number.isFinite(record.replaceFromTurnIndex)) {
      this.pruneConversationFromTurnIndex(record.conversationId, Math.max(0, Math.floor(record.replaceFromTurnIndex)))
    }
    this.insertTurn.run(
      record.id,
      record.conversationId,
      record.requestId,
      record.status,
      record.model,
      Math.max(0, Math.floor(record.activeTurnIndex)),
      record.createdAt,
      record.completedAt ?? null,
      record.error ?? null,
    )
  }

  completeTurn(turnId: string, status: ChatTurnStatus, error?: string, completedAt = Date.now(), reportedRunId?: string): void {
    this.flushTurn(turnId)
    // Resume can be the renderer's first observation of a failure. Commit the
    // marker atomically with the terminal state so it cannot be reported twice.
    this.completeTurnStmt.run(status, completedAt, error ?? null, status === 'failed' ? reportedRunId ?? null : null, turnId)
  }

  appendEvents(events: CanonicalRadiusAgentEvent[]): void {
    if (events.length === 0) return
    for (const event of events) {
      if (event.kind === 'message.completed' && typeof event.payload.text === 'string') {
        this.visualizations.captureMessage(event.conversationId, event.runId, event.payload.text, event.turnId)
      }
    }
    this.pendingEvents.push(...events)
    if (this.pendingEvents.length >= JOURNAL_MAX_BATCH_SIZE) {
      this.flushAll()
      return
    }
    this.scheduleFlush()
  }

  flushTurn(turnId: string): void {
    if (this.pendingEvents.length === 0) return
    const matching: CanonicalRadiusAgentEvent[] = []
    const remaining: CanonicalRadiusAgentEvent[] = []
    for (const event of this.pendingEvents) {
      if (event.turnId === turnId) matching.push(event)
      else remaining.push(event)
    }
    this.pendingEvents.length = 0
    this.pendingEvents.push(...remaining)
    this.writeBatch(matching)
    if (this.pendingEvents.length === 0) this.clearFlushTimer()
  }

  flushAll(): void {
    if (this.pendingEvents.length === 0) return
    const batch = this.pendingEvents.splice(0, this.pendingEvents.length)
    this.clearFlushTimer()
    this.writeBatch(batch)
  }

  getEventsAfter(turnId: string, afterSeq: number): CanonicalRadiusAgentEvent[] {
    const persisted = this.selectEventsAfter
      .all(turnId, afterSeq)
      .map((row) => JSON.parse(String((row as { payload_json: string }).payload_json)) as CanonicalRadiusAgentEvent)
    const persistedIds = new Set(persisted.map((event) => event.eventId))
    const pending = this.pendingEvents
      .filter((event) => event.turnId === turnId && event.seq > afterSeq && !persistedIds.has(event.eventId))
    const merged = new Map<string, CanonicalRadiusAgentEvent>()
    for (const event of [...persisted, ...pending].sort((a, b) => a.seq - b.seq)) {
      const key = `${event.seq}:${event.eventId}`
      if (!merged.has(key)) merged.set(key, event)
    }
    return [...merged.values()]
  }
  readEventsAfter(
    turnId: string,
    afterSeq: number,
    bounds: { limit: number; maxBytes: number },
  ): { events: CanonicalRadiusAgentEvent[]; bytes: number; more: boolean } {
    const limit = Math.max(0, Math.floor(bounds.limit))
    if (limit === 0) return { events: [], bytes: 0, more: false }
    // One row past the page answers "is there more" without reading the rest of the turn.
    const rows = this.selectEventsAfterBounded.all(turnId, afterSeq, limit + 1) as Array<{ payload_json: string }>
    const candidates: Array<{ event: CanonicalRadiusAgentEvent; bytes: number }> = []
    const persistedIds = new Set<string>()
    for (const row of rows) {
      const payload = String(row.payload_json)
      const event = JSON.parse(payload) as CanonicalRadiusAgentEvent
      persistedIds.add(event.eventId)
      candidates.push({ event, bytes: Buffer.byteLength(payload) })
    }
    // Events not written yet are newer than every stored row of the turn; they
    // only belong on this page when the stored rows did not fill it.
    if (rows.length <= limit) {
      for (const event of this.pendingEvents) {
        if (event.turnId !== turnId || event.seq <= afterSeq || persistedIds.has(event.eventId)) continue
        candidates.push({ event, bytes: Buffer.byteLength(JSON.stringify(event)) })
      }
      candidates.sort((a, b) => a.event.seq - b.event.seq)
    }
    const events: CanonicalRadiusAgentEvent[] = []
    let bytes = 0
    for (const candidate of candidates) {
      if (events.length >= limit) break
      if (events.length > 0 && bytes + candidate.bytes > bounds.maxBytes) break
      events.push(candidate.event)
      bytes += candidate.bytes
    }
    return { events, bytes, more: events.length < candidates.length }
  }

  /** Highest active_turn_index issued in a conversation (user or agent turns), or null. */
  maxActiveTurnIndex(conversationId: string): number | null {
    this.flushAll()
    const row = this.selectMaxTurnIndexByConversation.get(conversationId) as { max_index?: unknown } | undefined
    const value = row?.max_index
    return typeof value === 'number' && Number.isFinite(value) ? value : null
  }

  maxUserActiveTurnIndex(conversationId: string): number | null {
    this.flushAll()
    const row = this.selectMaxUserTurnIndexByConversation.get(conversationId) as { max_index?: unknown } | undefined
    const value = row?.max_index
    return typeof value === 'number' && Number.isFinite(value) ? value : null
  }

  countUserTurnIndexes(conversationId: string): number {
    this.flushAll()
    const row = this.selectUserTurnIndexCountByConversation.get(conversationId) as { turn_count?: unknown } | undefined
    const value = row?.turn_count
    return typeof value === 'number' && Number.isFinite(value) ? value : 0
  }


  countConversationTurns(conversationId: string): number {
    this.flushAll()
    const row = this.db
      .prepare('SELECT COUNT(*) AS count FROM turns WHERE conversation_id = ?')
      .get(conversationId) as { count?: number } | undefined
    return typeof row?.count === 'number' ? row.count : 0
  }

  listConversationTurns(conversationId: string): ChatTurnRecord[] {
    this.flushAll()
    const rows = this.selectTurnsByConversation.all(conversationId) as Array<{
      id: string
      conversation_id: string
      request_id: string
      status: ChatTurnStatus
      model: string
      active_turn_index?: number | null
      created_at: number
      completed_at?: number | null
      error?: string | null
    }>
    return rows.map((row) => ({
      id: row.id,
      conversationId: row.conversation_id,
      requestId: row.request_id,
      status: row.status,
      model: row.model,
      activeTurnIndex: typeof row.active_turn_index === 'number' ? row.active_turn_index : 0,
      createdAt: row.created_at,
      ...(typeof row.completed_at === 'number' ? { completedAt: row.completed_at } : {}),
      ...(row.error ? { error: row.error } : {}),
    }))
  }

  getConversationTurns(
    conversationId: string,
    options: ChatTurnHydrationOptions = {},
  ): ChatTurnHydrationRecord[] {
    return this.getConversationTurnsPage(conversationId, options).turns
  }

  getConversationTurnsPage(
    conversationId: string,
    options: ChatTurnHydrationOptions = {},
  ): ChatTurnHydrationPage {
    this.flushAll()
    const allRows = this.selectTurnsByConversation.all(conversationId)
    let rows = allRows
    const exactTurnIndex = options.turnIndex
    if (typeof exactTurnIndex === 'number' && Number.isFinite(exactTurnIndex)) {
      rows = rows.filter((row) => (
        (row as { active_turn_index?: unknown }).active_turn_index === exactTurnIndex
      ))
    } else if (typeof options.beforeTurnIndex === 'number' && Number.isFinite(options.beforeTurnIndex)) {
      const beforeTurnIndex = options.beforeTurnIndex
      rows = rows.filter((row) => {
        const turnIndex = (row as { active_turn_index?: unknown }).active_turn_index
        return typeof turnIndex === 'number' && turnIndex < beforeTurnIndex
      })
    }
    const eligibleTurnCount = rows.length
    const recentTurnLimit = options.recentTurnLimit
    // Rows are ordered oldest-first; keep only the most-recent N so we don't
    // load (and the renderer doesn't retain) every historical turn's events.
    if (typeof recentTurnLimit === 'number' && recentTurnLimit > 0 && rows.length > recentTurnLimit) {
      rows = rows.slice(rows.length - recentTurnLimit)
    }
    const maxEventCount = typeof options.maxEventCount === 'number' && Number.isFinite(options.maxEventCount)
      ? Math.max(0, Math.floor(options.maxEventCount))
      : Number.POSITIVE_INFINITY
    const maxPayloadBytes = typeof options.maxPayloadBytes === 'number' && Number.isFinite(options.maxPayloadBytes)
      ? Math.max(0, Math.floor(options.maxPayloadBytes))
      : Number.POSITIVE_INFINITY
    let remainingEvents = maxEventCount
    let remainingBytes = maxPayloadBytes
    let hydratedEventCount = 0
    let hydratedPayloadBytes = 0
    let omittedEventCount = 0
    let hasEarlierTurns = exactTurnIndex === undefined && rows.length < eligibleTurnCount
    const turns: ChatTurnHydrationRecord[] = []

    // Admit newest COMPLETE turns first so a fixed memory page always
    // preserves the most relevant history. A partial event tail is not a
    // renderable turn: it can omit turn.started/assistant segments, and a
    // turn-index cursor has no way to fetch the omitted head later. Turns that
    // exceed an entire page are therefore skipped (their finalized lightweight
    // message projection remains available to the transcript); a turn that
    // fits a fresh page but not the remaining page budget becomes the next
    // page's boundary. Payload JSON is selected only after the whole turn is
    // admitted.
    for (let rowIndex = rows.length - 1; rowIndex >= 0; rowIndex -= 1) {
      if (remainingEvents <= 0 || remainingBytes <= 0) {
        hasEarlierTurns = true
        break
      }
      const record = rows[rowIndex] as {
        id: string
        conversation_id: string
        request_id: string
        status: ChatTurnStatus
        model: string
        active_turn_index?: number | null
        created_at: number
        completed_at?: number | null
        error?: string | null
      }
      const metadata = this.selectEventHydrationMetadataForTurn.all(record.id) as Array<{
        seq: number
        payload_bytes?: number | null
      }>
      const admitted = metadata.map((eventRow) => ({
        seq: eventRow.seq,
        payloadBytes: typeof eventRow.payload_bytes === 'number'
          ? Math.max(0, eventRow.payload_bytes)
          : Number.POSITIVE_INFINITY,
      }))
      const turnEventCount = admitted.length
      const turnPayloadBytes = admitted.reduce((total, eventRow) => total + eventRow.payloadBytes, 0)
      const exceedsWholePageBudget = turnEventCount > maxEventCount || turnPayloadBytes > maxPayloadBytes
      if (exceedsWholePageBudget) {
        omittedEventCount += turnEventCount
        continue
      }
      if (turnEventCount > remainingEvents || turnPayloadBytes > remainingBytes) {
        hasEarlierTurns = true
        break
      }
      remainingEvents -= turnEventCount
      remainingBytes -= turnPayloadBytes

      const events: CanonicalRadiusAgentEvent[] = []
      let parseFailed = false
      for (const admittedRow of admitted) {
        const eventRow = this.selectEventPayloadForTurnSeq.get(record.id, admittedRow.seq) as
          | { payload_json?: string }
          | undefined
        if (typeof eventRow?.payload_json !== 'string') {
          parseFailed = true
          continue
        }
        try {
          events.push(JSON.parse(eventRow.payload_json) as CanonicalRadiusAgentEvent)
        } catch {
          parseFailed = true
        }
      }
      // Invalid/missing JSON makes this turn incomplete. Do not let a damaged
      // record replace the durable finalized-message projection in the UI.
      if (parseFailed || events.length !== metadata.length) {
        omittedEventCount += metadata.length
        remainingEvents += turnEventCount
        remainingBytes += turnPayloadBytes
        continue
      }
      hydratedEventCount += turnEventCount
      hydratedPayloadBytes += turnPayloadBytes

      const base: ChatTurnHydrationRecord = {
        id: record.id,
        conversationId: record.conversation_id,
        requestId: record.request_id,
        status: record.status,
        model: record.model,
        activeTurnIndex: record.active_turn_index ?? 0,
        createdAt: record.created_at,
        completedAt: record.completed_at ?? undefined,
        error: record.error ?? undefined,
        events,
      }
      if (typeof record.active_turn_index === 'number') {
        base.activeTurnIndex = record.active_turn_index
      }
      const end = this.getEndPayload(record.id)
      turns.unshift(end ? { ...base, end } : base)
    }

    const oldestHydratedTurnIndex = turns.reduce<number | undefined>((oldest, turn) => (
      oldest === undefined || turn.activeTurnIndex < oldest ? turn.activeTurnIndex : oldest
    ), undefined)
    return {
      turns,
      totalTurns: allRows.length,
      hydratedEventCount,
      hydratedPayloadBytes,
      hasEarlierTurns,
      ...(oldestHydratedTurnIndex !== undefined ? { oldestHydratedTurnIndex } : {}),
      omittedEventCount,
    }
  }

  visitConversationTurnEvents(
    conversationId: string,
    turnIndex: number,
    options: Pick<ChatTurnHydrationOptions, 'maxEventCount' | 'maxPayloadBytes'>,
    visitor: (event: CanonicalRadiusAgentEvent, payloadBytes: number) => void,
  ): ChatTurnEventVisitResult | null {
    this.flushAll()
    const normalizedTurnIndex = Math.max(0, Math.floor(turnIndex))
    const row = this.selectTurnByConversationAndIndex.get(
      conversationId,
      normalizedTurnIndex,
    ) as {
      id: string
      conversation_id: string
      request_id: string
      status: ChatTurnStatus
      model: string
      active_turn_index?: number | null
      created_at: number
      completed_at?: number | null
      error?: string | null
    } | undefined
    if (!row) return null

    // Keep only integer sequence numbers and byte counts resident. Payload
    // strings are fetched and parsed one row at a time after aggregate
    // admission, so a 40+ MB turn never becomes a 40+ MB JS array in main.
    const metadata = this.selectEventHydrationMetadataForTurn.all(row.id) as Array<{
      seq: number
      payload_bytes?: number | null
    }>
    const eventCount = metadata.length
    const payloadBytes = metadata.reduce((total, eventRow) => (
      total + (typeof eventRow.payload_bytes === 'number'
        ? Math.max(0, eventRow.payload_bytes)
        : Number.POSITIVE_INFINITY)
    ), 0)
    const maxEventCount = typeof options.maxEventCount === 'number' && Number.isFinite(options.maxEventCount)
      ? Math.max(0, Math.floor(options.maxEventCount))
      : Number.POSITIVE_INFINITY
    const maxPayloadBytes = typeof options.maxPayloadBytes === 'number' && Number.isFinite(options.maxPayloadBytes)
      ? Math.max(0, Math.floor(options.maxPayloadBytes))
      : Number.POSITIVE_INFINITY
    const end = this.getEndPayload(row.id)
    const turn: ChatTurnEventVisitRecord = {
      id: row.id,
      conversationId: row.conversation_id,
      requestId: row.request_id,
      status: row.status,
      model: row.model,
      activeTurnIndex: row.active_turn_index ?? normalizedTurnIndex,
      createdAt: row.created_at,
      completedAt: row.completed_at ?? undefined,
      error: row.error ?? undefined,
      ...(end ? { end } : {}),
    }
    if (eventCount > maxEventCount || payloadBytes > maxPayloadBytes) {
      return { turn, eventCount, payloadBytes, admitted: false, parseFailed: false }
    }

    let parseFailed = false
    let visitedCount = 0
    for (const eventMetadata of metadata) {
      const eventRow = this.selectEventPayloadForTurnSeq.get(row.id, eventMetadata.seq) as
        | { payload_json?: string }
        | undefined
      if (typeof eventRow?.payload_json !== 'string') {
        parseFailed = true
        continue
      }
      try {
        visitor(
          JSON.parse(eventRow.payload_json) as CanonicalRadiusAgentEvent,
          typeof eventMetadata.payload_bytes === 'number'
            ? Math.max(0, eventMetadata.payload_bytes)
            : eventRow.payload_json.length,
        )
        visitedCount += 1
      } catch {
        parseFailed = true
      }
    }
    if (visitedCount !== eventCount) parseFailed = true
    return { turn, eventCount, payloadBytes, admitted: true, parseFailed }
  }

  async visitConversationTurnEventsAsync(
    conversationId: string,
    turnIndex: number,
    options: Pick<ChatTurnHydrationOptions, 'maxEventCount' | 'maxPayloadBytes'>,
    visitor: (event: CanonicalRadiusAgentEvent, payloadBytes: number) => void,
  ): Promise<ChatTurnEventVisitResult | null> {
    this.flushAll()
    const normalizedTurnIndex = Math.max(0, Math.floor(turnIndex))
    const row = this.selectTurnByConversationAndIndex.get(
      conversationId,
      normalizedTurnIndex,
    ) as {
      id: string
      conversation_id: string
      request_id: string
      status: ChatTurnStatus
      model: string
      active_turn_index?: number | null
      created_at: number
      completed_at?: number | null
      error?: string | null
    } | undefined
    if (!row) return null

    const metadata = this.selectEventHydrationMetadataForTurn.all(row.id) as Array<{
      seq: number
      payload_bytes?: number | null
    }>
    const eventCount = metadata.length
    const payloadBytes = metadata.reduce((total, eventRow) => (
      total + (typeof eventRow.payload_bytes === 'number'
        ? Math.max(0, eventRow.payload_bytes)
        : Number.POSITIVE_INFINITY)
    ), 0)
    const maxEventCount = typeof options.maxEventCount === 'number' && Number.isFinite(options.maxEventCount)
      ? Math.max(0, Math.floor(options.maxEventCount))
      : Number.POSITIVE_INFINITY
    const maxPayloadBytes = typeof options.maxPayloadBytes === 'number' && Number.isFinite(options.maxPayloadBytes)
      ? Math.max(0, Math.floor(options.maxPayloadBytes))
      : Number.POSITIVE_INFINITY
    const end = this.getEndPayload(row.id)
    const turn: ChatTurnEventVisitRecord = {
      id: row.id,
      conversationId: row.conversation_id,
      requestId: row.request_id,
      status: row.status,
      model: row.model,
      activeTurnIndex: row.active_turn_index ?? normalizedTurnIndex,
      createdAt: row.created_at,
      completedAt: row.completed_at ?? undefined,
      error: row.error ?? undefined,
      ...(end ? { end } : {}),
    }
    if (eventCount > maxEventCount || payloadBytes > maxPayloadBytes) {
      return { turn, eventCount, payloadBytes, admitted: false, parseFailed: false }
    }

    let parseFailed = false
    let visitedCount = 0
    let eventsSinceYield = 0
    let bytesSinceYield = 0
    for (const eventMetadata of metadata) {
      const eventRow = this.selectEventPayloadForTurnSeq.get(row.id, eventMetadata.seq) as
        | { payload_json?: string }
        | undefined
      if (typeof eventRow?.payload_json !== 'string') {
        parseFailed = true
      } else {
        try {
          const eventPayloadBytes = typeof eventMetadata.payload_bytes === 'number'
            ? Math.max(0, eventMetadata.payload_bytes)
            : eventRow.payload_json.length
          visitor(JSON.parse(eventRow.payload_json) as CanonicalRadiusAgentEvent, eventPayloadBytes)
          visitedCount += 1
          eventsSinceYield += 1
          bytesSinceYield += eventPayloadBytes
        } catch {
          parseFailed = true
        }
      }

      if (
        eventsSinceYield >= VIEWPORT_EVENT_VISIT_YIELD_MAX_EVENTS
        || bytesSinceYield >= VIEWPORT_EVENT_VISIT_YIELD_MAX_BYTES
      ) {
        eventsSinceYield = 0
        bytesSinceYield = 0
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
    }
    if (visitedCount !== eventCount) parseFailed = true
    return { turn, eventCount, payloadBytes, admitted: true, parseFailed }
  }

  getTurnConversationId(turnId: string): string | null {
    const row = this.selectTurnConversation.get(turnId) as { conversation_id?: string } | undefined
    const conversationId = row?.conversation_id
    return typeof conversationId === 'string' && conversationId.length > 0 ? conversationId : null
  }

  getStoredViewportProjection(
    conversationId: string,
    turnIndex: number,
    schemaVersion: number,
  ): ChatTurnStoredViewportProjection | null {
    this.flushAll()
    const normalizedTurnIndex = Math.max(0, Math.floor(turnIndex))
    const row = this.selectTurnByConversationAndIndex.get(
      conversationId,
      normalizedTurnIndex,
    ) as {
      id: string
      conversation_id: string
      request_id: string
      status: ChatTurnStatus
      model: string
      active_turn_index?: number | null
      created_at: number
      completed_at?: number | null
      error?: string | null
    } | undefined
    if (!row || row.status === 'running') return null
    const projection = this.selectViewportProjectionByTurn.get(row.id, schemaVersion) as {
      schema_version?: number
      event_count?: number
      last_event_seq?: number
      projection_json?: string
    } | undefined
    const eventIdentity = this.selectEventIdentityForTurn.get(row.id) as {
      event_count?: number
      last_event_seq?: number
    } | undefined
    if (
      projection?.schema_version !== schemaVersion
      || typeof projection.projection_json !== 'string'
      || projection.event_count !== eventIdentity?.event_count
      || projection.last_event_seq !== eventIdentity?.last_event_seq
    ) return null
    const end = this.getEndPayload(row.id)
    return {
      turn: {
        id: row.id,
        conversationId: row.conversation_id,
        requestId: row.request_id,
        status: row.status,
        model: row.model,
        activeTurnIndex: row.active_turn_index ?? normalizedTurnIndex,
        createdAt: row.created_at,
        completedAt: row.completed_at ?? undefined,
        error: row.error ?? undefined,
        ...(end ? { end } : {}),
      },
      schemaVersion,
      projectionJson: projection.projection_json,
    }
  }

  storeViewportProjection(turnId: string, schemaVersion: number, projectionJson: string): void {
    if (!turnId || !Number.isFinite(schemaVersion) || !projectionJson) return
    this.flushTurn(turnId)
    const eventIdentity = this.selectEventIdentityForTurn.get(turnId) as {
      event_count?: number
      last_event_seq?: number
    } | undefined
    this.upsertViewportProjection.run(
      turnId,
      Math.max(1, Math.floor(schemaVersion)),
      Math.max(0, eventIdentity?.event_count ?? 0),
      Math.max(0, eventIdentity?.last_event_seq ?? 0),
      projectionJson,
      Date.now(),
      restorationSourceJsonFromProjection(projectionJson) ?? 'null',
    )
  }

  getEndPayload(turnId: string): BrowserShellChatEndPayload | undefined {
    const row = this.selectTurn.get(turnId) as {
      status?: ChatTurnStatus
      reported_run_id?: string | null
      error?: string | null
      created_at?: number | null
      completed_at?: number | null
    } | undefined
    if (!row || row.status === 'running') return undefined
    const durationMs = row.status === 'cancelled' && row.created_at !== null && row.created_at !== undefined
      && row.completed_at !== null && row.completed_at !== undefined
      ? Math.max(0, row.completed_at - row.created_at)
      : undefined
    return {
      ok: row.status === 'completed',
      reason: row.status === 'completed'
        ? 'completed'
        : row.status === 'cancelled'
          ? 'aborted'
          : 'error',
      message: row.error ?? undefined,
      ...(row.status === 'failed' && row.reported_run_id ? { reportedRunId: row.reported_run_id } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    }
  }

  getFileChangesForTurn(turnId: string, projectPath?: string | null): ChatTurnFileChangeRecord[] {
    return this.fileChangeRowsForTurn(
      turnId,
      projectPath,
      this.selectFileChangesForTurn,
      this.selectFileChangesForTurnAndProject,
    ).map((row) => fileChangeRecordFromRow(row as FileChangeRow))
  }

  getFileChangeSummariesForTurn(turnId: string, projectPath?: string | null): ChatTurnFileChangeSummary[] {
    return this.fileChangeRowsForTurn(
      turnId,
      projectPath,
      this.selectFileChangeSummariesForTurn,
      this.selectFileChangeSummariesForTurnAndProject,
    ).map((row) => {
      const record = row as FileChangeRow
      const normalizedPath = normalizeFileChangePath(record.path, record.project_path) ?? record.path
      // The stored hash describes the stored patch. Read-time path
      // normalization would rewrite this row's patch headers (and rows from
      // builds before content_hash have none), so summarize those from content.
      if (normalizedPath !== record.path || typeof record.content_hash !== 'string') {
        const content = this.selectFileChangeContent.get(record.turn_id, record.seq, record.path) as
          | Pick<FileChangeRow, 'patch' | 'display_diff'>
          | undefined
        return summarizeFileChange(fileChangeRecordFromRow({ ...record, ...content }))
      }
      return summarizeFileChange(fileChangeRecordFromRow(record), {
        contentHash: record.content_hash,
        patchBytes: typeof record.patch_bytes === 'number' && record.patch_bytes > 0 ? record.patch_bytes : null,
        hasDisplayDiff: typeof record.display_diff_bytes === 'number' && record.display_diff_bytes > 0,
      })
    })
  }

  private fileChangeRowsForTurn(
    turnId: string,
    projectPath: string | null | undefined,
    selectForTurn: StatementLike,
    selectForTurnAndProject: StatementLike,
  ): unknown[] {
    this.flushAll()
    this.backfillFileChangesForTurn(turnId)
    const normalizedProjectPath = normalizeProjectPathForFileChange(projectPath)
    const candidateRows = normalizedProjectPath
      ? selectForTurnAndProject.all(turnId, normalizedProjectPath)
      : selectForTurn.all(turnId)
    return normalizedProjectPath && candidateRows.some((row) =>
      (row as { project_path?: unknown }).project_path === normalizedProjectPath)
      ? candidateRows.filter((row) => (row as { project_path?: unknown }).project_path === normalizedProjectPath)
      : candidateRows
  }

  readBlob(refId: string): ChatBlobReadResult | null {
    return this.blobStore.read(refId)
  }

  /**
   * File-back large inline image bytes to the blob store, returning a copy of
   * the event with each image swapped for a small ref. Idempotent: an event
   * whose images are already refs (no inline base64 left) is returned
   * unchanged and nothing is re-stored. Exposed so the live fan-out
   * (chat-turn-service.persistAndBroadcast) can file-back ONCE before the event
   * reaches both the journal AND the renderer stream — previously this ran only
   * here, so the renderer received full base64 and the active conversation's
   * reducer held screenshots resident (a primary driver of the host-renderer
   * 4GB V8 heap OOM). Safe to call again at journal insert (no-op on refs).
   */
  fileBackEventImages(event: CanonicalRadiusAgentEvent): CanonicalRadiusAgentEvent {
    try {
      // This is the shared pre-journal/live fan-out boundary. Also archive
      // completed Codex command output before either journal text limit applies.
      const filedEvent = this.commandOutputStore.preserve(event)
      return extractEventImageBlobs(filedEvent, (input) => this.blobStore.store(input)).event
    } catch {
      return event
    }
  }

  private insertOneEvent(event: CanonicalRadiusAgentEvent): void {
    // File-back large image bytes to the blob store BEFORE journal sanitization,
    // so screenshots (a) stop bloating the sqlite payload, (b) survive reload
    // instead of being corrupted by the 200KB string truncation, and (c) come
    // back as small refs on hydrate so they never sit resident in the renderer.
    // Idempotent — at the live path this already ran in persistAndBroadcast.
    const storedEvent = this.fileBackEventImages(event)
    let journalEvent: CanonicalRadiusAgentEvent
    try {
      journalEvent = eventForJournal(storedEvent)
    } catch (error) {
      journalEvent = minimalJournalEvent(event, error instanceof Error ? error.message : String(error))
    }
    const payloadJson = stringifyEventForJournal(journalEvent, event)
    try {
      this.insertEvent.run(
        journalEvent.turnId,
        journalEvent.seq,
        journalEvent.eventId,
        journalEvent.kind,
        journalEvent.createdAt,
        payloadJson,
      )
      this.insertFileChangeEvent(event)
    } catch (error) {
      console.warn('[chat-turn-journal] failed to persist chat event:', error instanceof Error ? error.message : String(error), {
        turnId: journalEvent.turnId,
        seq: journalEvent.seq,
        eventId: journalEvent.eventId,
        kind: journalEvent.kind,
      })
    }
  }

  private insertFileChangeEvent(event: CanonicalRadiusAgentEvent): void {
    const projectPath = normalizeProjectPathForFileChange(event.payload.projectPath)
    const toolId = normalizeProjectPathForFileChange(event.payload.toolId ?? event.parentId)
    const snapshotScope = fileChangeSnapshotScope(event)
    const rawSnapshotPaths = Array.isArray(event.payload.snapshotPaths)
      ? event.payload.snapshotPaths
      : null
    const snapshotPaths = rawSnapshotPaths
      ? new Set(rawSnapshotPaths.flatMap((rawPath) => {
          if (typeof rawPath !== 'string') return []
          const path = normalizeFileChangePath(rawPath, projectPath)
          return path ? [path] : []
        }))
      : null

    if (snapshotScope === 'turn' && event.payload.snapshotComplete === true) {
      // A complete final snapshot represents the net before/after state of
      // the turn. Tool and item records are streaming fallbacks only; keeping
      // them would make an empty/reverted final snapshot appear non-empty.
      this.deleteNonTurnFileChangesForCompleteSnapshot.run(event.turnId, projectPath)
    }

    if (snapshotScope && (snapshotScope === 'turn' || toolId)) {
      const existingRows = this.selectSnapshotFileChanges.all(
        event.turnId,
        snapshotScope,
        projectPath,
        toolId,
      ) as Array<{ path?: unknown }>
      for (const row of existingRows) {
        if (typeof row.path !== 'string') continue
        if (snapshotPaths && snapshotPaths.has(row.path)) continue
        if (!snapshotPaths) continue
        this.deleteSnapshotFileChange.run(
          event.turnId,
          snapshotScope,
          projectPath,
          toolId,
          row.path,
        )
      }
    }

    for (const file of extractJournalFileChanges(event)) {
      const path = normalizeFileChangePath(file.path, projectPath)
      if (!path) continue

      if (snapshotScope && (snapshotScope === 'turn' || toolId)) {
        this.deleteSnapshotFileChange.run(
          event.turnId,
          snapshotScope,
          projectPath,
          toolId,
          path,
        )
      }
      if (snapshotScope === 'item' && toolId) {
        // Completed tool events are retained as a legacy fallback, but the
        // paired item snapshot is the authoritative representation of that
        // tool's current file state and must replace the scraped delta.
        this.deleteLegacyToolFileChange.run(
          event.turnId,
          projectPath,
          toolId,
          path,
        )
      }

      const patch = typeof file.patch === 'string' && file.patch.length > 0 ? file.patch : null
      const displayDiff = typeof file.displayDiff === 'string' && file.displayDiff.length > 0 ? file.displayDiff : null
      this.insertFileChange.run(
        event.turnId,
        event.seq,
        event.eventId,
        event.runId,
        projectPath,
        toolId,
        path,
        file.status,
        file.additions,
        file.deletions,
        patch,
        displayDiff,
        typeof file.firstChangedLine === 'number' && Number.isFinite(file.firstChangedLine) ? file.firstChangedLine : null,
        snapshotScope,
        file.isBinary ? 1 : 0,
        sqliteNumber(event.createdAt, Date.now()),
        fileChangeContentHash(patch, displayDiff),
      )
    }
  }

  private backfillFileChangesForTurn(turnId: string): void {
    if (this.backfilledFileChangesTurnIds.has(turnId)) return
    const events = this.selectFileChangeEventsForTurn
      .all(turnId)
      .map((eventRow) =>
        JSON.parse(String((eventRow as { payload_json: string }).payload_json)) as CanonicalRadiusAgentEvent,
      )
    this.rebuildFileChangesTransaction(turnId, events)
    this.backfilledFileChangesTurnIds.add(turnId)
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      this.flushAll()
    }, JOURNAL_FLUSH_DELAY_MS)
    this.flushTimer.unref?.()
  }

  private clearFlushTimer(): void {
    if (!this.flushTimer) return
    clearTimeout(this.flushTimer)
    this.flushTimer = null
  }

  private writeBatch(events: CanonicalRadiusAgentEvent[]): void {
    if (events.length === 0) return
    this.appendTransaction(events)
  }

  private subagentThreadIdsForTurn(turnId: string): string[] {
    const rows = this.selectIndexedSubagentIdsForTurn.all(turnId) as Array<{ thread_id: unknown }>
    // Events journaled before the insert trigger existed are not indexed.
    if (this.selectTurnHasUnindexedEvents.get(turnId, this.subagentThreadIndexWatermark)) {
      rows.push(...this.selectSubagentIdsForTurn.all(turnId) as Array<{ thread_id: unknown }>)
    }
    return rows.flatMap((row) => typeof row.thread_id === 'string' && row.thread_id ? [row.thread_id] : [])
  }

  private pruneConversationFromTurnIndex(conversationId: string, replaceFromTurnIndex: number): void {
    this.flushAll()
    const rows = this.selectTurnsByConversation.all(conversationId) as Array<{
      id: string
      request_id: string
      active_turn_index?: number | null
    }>
    const removed = rows.filter(row => typeof row.active_turn_index !== 'number'
      || !Number.isFinite(row.active_turn_index) || row.active_turn_index >= replaceFromTurnIndex)
    const deletedChildren = new Set<string>()
    for (const row of removed) {
      for (const threadId of this.subagentThreadIdsForTurn(row.id)) deletedChildren.add(threadId)
    }
    // Retain child identities even when their history was never captured. Mark
    // them before removing receipts so a native-history fallback cannot revive
    // the removed child, while earlier unrelated children remain readable.
    this.subagentStore.deleteRun(conversationId, new Set(removed.map(row => row.request_id)), deletedChildren)
    for (const row of removed) {
      this.backfilledFileChangesTurnIds.delete(row.id)
      this.deleteViewportProjectionForTurn.run(row.id)
      this.deleteEventsForTurn.run(row.id)
      this.deleteFileChangesForTurn.run(row.id)
      this.deleteSubagentThreadsForTurn.run(row.id)
      this.deleteTurn.run(row.id)
      this.blobStore.deleteTurn(row.id)
      this.commandOutputStore.deleteTurn(conversationId, row.id)
    }
  }
}

export function openChatTurnJournal(
  options: { dbPath?: string; db?: AgentChatDatabase; blobDir?: string } = {},
): ChatTurnJournal {
  // Keep image blobs beside the database so a custom (e.g. test) db path gets an
  // isolated blob dir instead of writing into the shared Radius state directory.
  const blobDir = options.blobDir
    ?? (options.dbPath ? path.join(path.dirname(options.dbPath), 'chat-blobs') : radiusBrowserStatePath('chat-blobs'))
  return new SqliteChatTurnJournal(openAgentChatDatabase(options), blobDir)
}
