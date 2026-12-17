import { app, BrowserWindow, ipcMain, net, session, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { isIP } from 'node:net'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { getProfileRegistry } from '@main/features/profiles/registry/profile-registry'
import { getProfileWindowManager } from '@main/features/profiles/window-manager/profile-window-manager'
import { getPrivateBrowsingProfileForWindow, isPrivateBrowsingProfileId } from '@main/features/private-browsing/private-browsing'
import { getWorkOSAuthAccessToken, isWorkOSAuthConfigured } from '@main/lib/workos-auth'
import {
  TAB_GROUP_METADATA_CANCEL_CHANNEL,
  TAB_GROUP_METADATA_GENERATE_CHANNEL,
  type GenerateTabGroupMetadataRequest,
  type GenerateTabGroupMetadataResponse,
} from '@shared/tabs/group-metadata-contracts'

const DEADLINE_MS = 8_000
const MAX_IN_FLIGHT = 2
const MAX_TABS = 8
type TabMetadata = { title: string; hostname: string }
type SenderEvent = IpcMainEvent | IpcMainInvokeEvent

function emptyMetadata(): GenerateTabGroupMetadataResponse {
  return { title: null, emoji: null }
}

function validRequest(value: unknown): value is GenerateTabGroupMetadataRequest {
  if (!value || typeof value !== 'object') return false
  const request = value as GenerateTabGroupMetadataRequest
  return typeof request.requestId === 'string' && /^[\w-]{1,128}$/.test(request.requestId) &&
    Number.isSafeInteger(request.nativeGroupId) && request.nativeGroupId > 0 &&
    Array.isArray(request.tabIds) && request.tabIds.length > 0 && request.tabIds.length <= MAX_TABS &&
    request.tabIds.every(id => Number.isSafeInteger(id) && id > 0) &&
    new Set(request.tabIds).size === request.tabIds.length
}

function trustedWindow(event: SenderEvent, { BrowserWindow }: TabGroupMetadataDeps): BrowserWindow | null {
  if (event.sender.isDestroyed() || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) return null
  const owner = BrowserWindow.fromWebContents(event.sender)
  if (!owner || owner.isDestroyed() || owner.webContents !== event.sender) return null
  return groupTitleHostIsTrusted(owner) ? owner : null
}

export function groupTitleHostIsTrusted(owner: BrowserWindow): boolean {
  if (owner.isDestroyed() || owner.webContents.isDestroyed()) return false
  const expected = new URL(!app.isPackaged && process.env.ELECTRON_RENDERER_URL
    ? process.env.ELECTRON_RENDERER_URL
    : pathToFileURL(join(__dirname, '../renderer/index.html')).href)
  const actual = new URL(owner.webContents.mainFrame.url)
  if (actual.origin !== expected.origin || actual.pathname !== expected.pathname ||
      actual.protocol !== expected.protocol || actual.host !== expected.host) return false
  return true
}

/** Conservative: IP literals and non-public/local naming schemes are never sent. */
function publicHostname(value: string): string | null {
  let url: URL
  try { url = new URL(value) } catch { return null }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  const hostname = url.hostname.toLowerCase().replace(/\.$/, '')
  if (isIP(hostname.replace(/^\[|\]$/g, '')) || !hostname.includes('.') || hostname.length > 253 ||
      !/^[a-z\d.-]+\.[a-z]{2,}$/.test(hostname) ||
      /(?:^|\.)(?:localhost|local|localdomain|internal|intranet|lan|home|corp|private|test|invalid|example|onion|arpa)$/.test(hostname)) return null
  return hostname
}

export function inputTitle(value: string): string {
  // Browser titles sometimes contain a full URL. Never forward its path or credentials.
  const clean = value.replace(/https?:\/\/[^\s<>"']+/gi, url => publicHostname(url) ?? '')
    .replace(/[\p{Cc}\p{Cs}]/gu, ' ').replace(/\s+/g, ' ').trim()
  let title = ''
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(clean)) {
    if (title.length + segment.length > 120) break
    title += segment
  }
  return title.trim()
}

function collectTabs(event: SenderEvent, request: GenerateTabGroupMetadataRequest, deps: TabGroupMetadataDeps): TabMetadata[] | null {
  const owner = trustedWindow(event, deps)
  return collectWindowTabs(owner, request, deps)
}

function collectWindowTabs(owner: BrowserWindow | null, request: GenerateTabGroupMetadataRequest,
  deps: TabGroupMetadataDeps): TabMetadata[] | null {
  const { getPrivateBrowsingProfileForWindow, getProfileRegistry, getProfileWindowManager, isPrivateBrowsingProfileId, session } = deps
  if (!owner || owner.isDestroyed() || getPrivateBrowsingProfileForWindow(owner.id)) return null
  const profileId = getProfileWindowManager().getWindowProfileId(owner.id)
  if (!profileId || isPrivateBrowsingProfileId(profileId)) return null
  const profile = getProfileRegistry().getProfile(profileId)
  if (!profile || profile.offTheRecord || !profile.partition.startsWith('persist:')) return null
  const profileSession = session.fromPartition(profile.partition)
  const group = owner.getBrowserTabGroups().find(group => group.id === request.nativeGroupId)
  if (!group || !group.tabIds.length || request.tabIds.some(id => !group.tabIds.includes(id))) return null
  const metadata = new Map<number, TabMetadata>()
  // Validate the WHOLE group, not merely the renderer-selected sample.
  for (const id of group.tabIds) {
    const tab = owner.getBrowserTab(id)
    const contents = tab?.webContents
    if (!tab || tab.groupId !== group.id || tab.windowId !== group.windowId || tab.loading ||
        tab.discarded || tab.crashed || !contents || contents.isDestroyed() ||
        contents.session !== profileSession || contents.isLoadingMainFrame()) return null
    const hostname = publicHostname(contents.getURL())
    if (!hostname) return null
    if (request.tabIds.includes(id)) metadata.set(id, { title: inputTitle(contents.getTitle()), hostname })
  }
  const selected = request.tabIds.flatMap(id => {
    const tab = metadata.get(id)
    return tab ? [tab] : []
  })
  return selected.length === request.tabIds.length ? selected : null
}

export function safeBackendUrl(value: string | undefined, packaged: boolean): string | null {
  if (!value) return null
  try {
    const url = new URL(value)
    const loopback = url.hostname === 'localhost' || url.hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(url.hostname)
    return (url.protocol === 'https:' || (!packaged && loopback && url.protocol === 'http:')) &&
      !url.username && !url.password ? url.href : null
  } catch { return null }
}

function backendBaseUrl(): string | null {
  if (process.env.RADIUS_TAB_GROUP_METADATA_ENABLED === '0' || !isWorkOSAuthConfigured()) return null
  const env = (import.meta as ImportMeta & { env?: { MAIN_VITE_INSPECTOR_API_BASE_URL?: string } }).env
  return safeBackendUrl(env?.MAIN_VITE_INSPECTOR_API_BASE_URL?.trim(), app.isPackaged)
}

const defaultDeps = {
  BrowserWindow,
  backendBaseUrl,
  clearTimeout,
  getPrivateBrowsingProfileForWindow,
  getProfileRegistry,
  getProfileWindowManager,
  getWorkOSAuthAccessToken,
  isPrivateBrowsingProfileId,
  net,
  session,
  setTimeout,
}

/** What metadata generation reaches for outside its own logic. The app uses the defaults; a test passes its own. */
export type TabGroupMetadataDeps = typeof defaultDeps

async function readBoundedJson(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.body || signal.aborted || Number(response.headers.get('content-length')) > 8_192) {
    await response.body?.cancel()
    return null
  }
  const reader = response.body.getReader()
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ''
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read()
      if (signal.aborted) return null
      if (done) return JSON.parse(text + decoder.decode()) as unknown
      bytes += value.byteLength
      if (bytes > 8_192) return null
      text += decoder.decode(value, { stream: true })
    }
    return null
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
    reader.releaseLock()
  }
}

async function fetchField(base: string, field: 'title' | 'emoji', tabs: TabMetadata[], token: string,
  signal: AbortSignal, { net }: TabGroupMetadataDeps): Promise<string | null> {
  try {
    const response = await net.fetch(new URL(`/api/tab-group-${field}`, base).href, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ tabs }),
      signal,
      redirect: 'error',
      credentials: 'omit',
    })
    if (!response.ok) { void response.body?.cancel().catch(() => {}); return null }
    const body = await readBoundedJson(response, signal)
    if (!body || typeof body !== 'object') return null
    const value = (body as Record<string, unknown>)[field]
    return typeof value === 'string' && value.trim() && value.length <= (field === 'title' ? 256 : 64)
      ? value.trim() : null
  } catch { return null }
}

const nativePending = new WeakMap<BrowserWindow, number>()

/** Window-session inference, independent of any host document. The same
 * whole-group privacy gate and bounded requests protect both adapters. */
export async function generateNativeTabGroupMetadata(owner: BrowserWindow,
  request: GenerateTabGroupMetadataRequest, signal: AbortSignal,
  authorized: () => boolean, deps: TabGroupMetadataDeps = defaultDeps): Promise<GenerateTabGroupMetadataResponse> {
  const { backendBaseUrl, clearTimeout, getWorkOSAuthAccessToken, setTimeout } = deps
  if (signal.aborted || !authorized() || !validRequest(request)
    || !collectWindowTabs(owner, request, deps) || (nativePending.get(owner) ?? 0) >= MAX_IN_FLIGHT) return emptyMetadata()
  const base = backendBaseUrl()
  if (!base) return emptyMetadata()
  nativePending.set(owner, (nativePending.get(owner) ?? 0) + 1)
  const controller = new AbortController(), result = emptyMetadata()
  let cancelled = false
  const cancel = () => { cancelled = true; controller.abort() }
  let settle!: (value: GenerateTabGroupMetadataResponse) => void
  const aborted = new Promise<GenerateTabGroupMetadataResponse>(resolve => { settle = resolve })
  const onAbort = () => settle(cancelled ? emptyMetadata() : { ...result })
  controller.signal.addEventListener('abort', onAbort, { once: true })
  signal.addEventListener('abort', cancel, { once: true })
  owner.once('closed', cancel)
  const timer = setTimeout(() => controller.abort(), DEADLINE_MS)
  try {
    const work = async () => {
      const token = await getWorkOSAuthAccessToken()
      if (!token || controller.signal.aborted || !authorized()) return emptyMetadata()
      const tabs = collectWindowTabs(owner, request, deps)
      if (!tabs) return emptyMetadata()
      await Promise.all((['title', 'emoji'] as const).map(async field => {
        const value = await fetchField(base, field, tabs, token, controller.signal, deps)
        if (!controller.signal.aborted) result[field] = value
      }))
      return { ...result }
    }
    const response = await Promise.race([work().catch(emptyMetadata), aborted])
    return authorized() && !signal.aborted && collectWindowTabs(owner, request, deps) ? response : emptyMetadata()
  } finally {
    clearTimeout(timer)
    controller.abort()
    signal.removeEventListener('abort', cancel)
    controller.signal.removeEventListener('abort', onAbort)
    owner.removeListener('closed', cancel)
    const remaining = (nativePending.get(owner) ?? 1) - 1
    if (remaining) nativePending.set(owner, remaining)
    else nativePending.delete(owner)
  }
}

export function registerTabGroupMetadataHandlers(deps: TabGroupMetadataDeps = defaultDeps): () => void {
  const { backendBaseUrl, clearTimeout, getWorkOSAuthAccessToken, setTimeout } = deps
  const pending = new Map<WebContents, Map<string, () => void>>()
  const generate = async (event: IpcMainInvokeEvent, raw: unknown): Promise<GenerateTabGroupMetadataResponse> => {
    try {
      if (!validRequest(raw) || !collectTabs(event, raw, deps)) return emptyMetadata()
      const base = backendBaseUrl()
      if (!base) return emptyMetadata()
      let owned = pending.get(event.sender)
      if (owned?.has(raw.requestId) || (owned?.size ?? 0) >= MAX_IN_FLIGHT) return emptyMetadata()
      if (!owned) { owned = new Map(); pending.set(event.sender, owned) }
      const controller = new AbortController()
      const result = emptyMetadata()
      let cancelled = false
      let finishAbort!: (value: GenerateTabGroupMetadataResponse) => void
      const aborted = new Promise<GenerateTabGroupMetadataResponse>(resolve => { finishAbort = resolve })
      const onAbort = () => finishAbort(cancelled ? emptyMetadata() : { ...result })
      controller.signal.addEventListener('abort', onAbort, { once: true })
      const cancel = () => { cancelled = true; controller.abort() }
      owned.set(raw.requestId, cancel)
      event.sender.once('destroyed', cancel)
      event.sender.once('render-process-gone', cancel)
      const timer = setTimeout(() => controller.abort(), DEADLINE_MS)
      try {
        const work = async (): Promise<GenerateTabGroupMetadataResponse> => {
          const token = await getWorkOSAuthAccessToken()
          if (!token || controller.signal.aborted) return emptyMetadata()
          // Auth may wait/refresh: re-read privacy, membership and current metadata.
          const tabs = collectTabs(event, raw, deps)
          if (!tabs) return emptyMetadata()
          await Promise.all((['title', 'emoji'] as const).map(async field => {
            const value = await fetchField(base, field, tabs, token, controller.signal, deps)
            if (!controller.signal.aborted) result[field] = value
          }))
          return { ...result }
        }
        return await Promise.race([work().catch(emptyMetadata), aborted])
      } finally {
        clearTimeout(timer)
        controller.abort()
        controller.signal.removeEventListener('abort', onAbort)
        event.sender.removeListener('destroyed', cancel)
        event.sender.removeListener('render-process-gone', cancel)
        owned.delete(raw.requestId)
        if (!owned.size) pending.delete(event.sender)
      }
    } catch { return emptyMetadata() }
  }
  const cancel = (event: IpcMainEvent, requestId: unknown): void => {
    try {
      if (typeof requestId === 'string' && trustedWindow(event, deps)) pending.get(event.sender)?.get(requestId)?.()
    } catch { /* Fail closed for stale frames. */ }
  }
  ipcMain.handle(TAB_GROUP_METADATA_GENERATE_CHANNEL, generate)
  ipcMain.on(TAB_GROUP_METADATA_CANCEL_CHANNEL, cancel)
  return () => {
    ipcMain.removeHandler(TAB_GROUP_METADATA_GENERATE_CHANNEL)
    ipcMain.removeListener(TAB_GROUP_METADATA_CANCEL_CHANNEL, cancel)
    for (const owned of pending.values()) for (const stop of owned.values()) stop()
    pending.clear()
  }
}
