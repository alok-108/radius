import { withSentryMain } from '@main/lib/observability/sentry-runtime'
import { readChatCreationSeed, type ChatCreationSeed } from '@shared/chat/chat-creation-seed'
import type { WebContents } from 'electron'

const documents = new WeakMap<WebContents, { generation: string; settled: boolean; promise: Promise<void> }>()

const defaultDeps = { withSentryMain, setTimeout, clearTimeout }

/** Monitoring and the clock. The app uses the defaults; a test passes its own. */
export type ChatCreationPresentationDeps = typeof defaultDeps

/** Hold the outgoing shell before changing geometry, not after exposing a cold
 * viewport. The generation comes from the creation snapshot: boot removes it
 * from history, so getURL() alone cannot identify a pending birth document. */
export function prepareChatCreationDocument(contents: WebContents, seed: ChatCreationSeed | null,
  deps: ChatCreationPresentationDeps = defaultDeps): Promise<void> | null {
  const { withSentryMain, setTimeout, clearTimeout } = deps
  const existing = documents.get(contents)
  if (contents.isDestroyed()) return null
  if (existing && (!seed || existing.generation === seed.generation)) return existing.settled ? null : existing.promise
  if (!seed) return null
  const startedAt = Date.now()
  const entry = { generation: seed.generation, settled: false, promise: Promise.resolve() }
  documents.set(contents, entry)
  entry.promise = new Promise<void>(resolve => {
    let finished = false
    const finish = (result: 'ready' | 'timeout' | 'navigation' | 'destroyed' | 'error') => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      contents.removeListener('destroyed', destroyed)
      contents.removeListener('did-start-navigation', navigated)
      entry.settled = true
      if (process.env.RADIUS_NATIVE_SHELL_TRACE === '1') {
        console.log('[native-shell-trace] chat-creation', JSON.stringify({ tab: contents.id, result, ms: Date.now() - startedAt }))
      }
      void withSentryMain(Sentry => {
        Sentry.metrics?.distribution?.('chat.creation.document_ready_ms', Date.now() - startedAt,
          { unit: 'millisecond', attributes: { result } })
        if (result === 'timeout' || result === 'error') Sentry.captureMessage('Chat creation used loading presentation fallback', {
          level: 'warning', tags: { component: 'chat-creation', stage: 'document-ready', result },
          fingerprint: ['chat-creation', 'document-ready-fallback'],
        })
      })
      // Failure releases the hold to the normal compositor loading cover. It
      // never fabricates a document/presentation acknowledgement or traps a tab.
      resolve()
    }
    const destroyed = () => finish('destroyed')
    const navigated = (_event: Electron.Event, url: string, inPlace: boolean, isMainFrame: boolean) => {
      if (isMainFrame && !inPlace && readChatCreationSeed(url)?.generation !== seed.generation) finish('navigation')
    }
    const timer = setTimeout(() => finish('timeout'), 3000)
    contents.once('destroyed', destroyed)
    contents.on('did-start-navigation', navigated)
    void contents.executeJavaScript(`new Promise(resolve => {
      const generation = ${JSON.stringify(seed.generation)};
      let observer;
      const finish = value => { clearTimeout(timeout); observer?.disconnect(); resolve(value); };
      const check = () => {
        if (document.documentElement.dataset.radiusChatCreationReady === generation) finish(true);
      };
      const timeout = setTimeout(() => finish(false), 3000);
      observer = new MutationObserver(check);
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-radius-chat-creation-ready'] });
      check();
    })`).then(ready => finish(ready === true ? 'ready' : 'timeout'), () => finish(contents.isDestroyed() ? 'destroyed' : 'error'))
  })
  return entry.promise
}
