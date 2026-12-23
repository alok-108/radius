export type RadiusNetworkCaptureEntry = {
  url: string
  status: number
  ok: boolean
  contentType: string
  body: string
  at: number
}

export type RadiusNetworkCaptureState = {
  entries: RadiusNetworkCaptureEntry[]
  patterns: string[]
  max: number
  enabled: boolean
}

export type RadiusNetworkCaptureInstallResult = {
  ok: true
  patterns: string[]
}

export type RadiusNetworkCaptureStopResult = {
  ok: true
}

type RadiusNetworkWindow = Window & typeof globalThis & {
  __radiusNet?: RadiusNetworkCaptureState
}

type RadiusNetworkXMLHttpRequest = XMLHttpRequest & {
  __radiusUrl?: unknown
  __radiusLoadHooked?: boolean
}

/**
 * Page-context fetch/XHR interceptor installed in the main world. It records
 * responses for URLs matching the configured patterns into a single page-level
 * buffer so the model can sniff a site's own JSON/XHR endpoints (typeahead,
 * search, catalog APIs) without raw CDP plumbing. Patterns are matched as
 * RegExp sources when valid, otherwise as substrings. The hook is installed
 * once and survives across cells until a full navigation resets page globals.
 */
export function installAndConfigureNetworkCapture(
  patterns: string[],
  max: number,
): RadiusNetworkCaptureInstallResult {
  const defaultPageCaptureMaxEntries = 200
  const captureBodyCharLimit = 20_000
  const textLikeContentTypePattern = /json|text|javascript|xml/i
  const streamingContentTypePattern = /event-stream/i
  const g = window as RadiusNetworkWindow

  const resolveUrl = (input: unknown): string => {
    if (typeof input === 'string') return input
    if (input && typeof input === 'object' && 'url' in input) {
      const candidate = (input as { url?: unknown }).url
      if (typeof candidate === 'string') return candidate
    }
    return input != null ? String(input) : ''
  }

  if (!g.__radiusNet) {
    g.__radiusNet = { entries: [], patterns: [], max: defaultPageCaptureMaxEntries, enabled: false }
    const net = g.__radiusNet

    // Compile the patterns once per assignment of net.patterns instead of per
    // captured request; null keeps the substring fallback for invalid sources.
    let compiledFor: string[] | null = null
    let compiled: Array<{ pattern: string; regex: RegExp | null }> = []
    const compiledPatterns = () => {
      if (compiledFor !== net.patterns) {
        compiledFor = net.patterns
        compiled = net.patterns.map((pattern) => {
          try {
            return { pattern, regex: new RegExp(pattern) }
          } catch {
            return { pattern, regex: null }
          }
        })
      }
      return compiled
    }

    const matches = (url: string): boolean => {
      if (!net.enabled) return false
      if (!net.patterns.length) return true
      return compiledPatterns().some(({ pattern, regex }) => {
        if (!regex) return url.includes(pattern)
        try {
          return regex.test(url)
        } catch {
          return url.includes(pattern)
        }
      })
    }

    const record = (
      url: unknown,
      status: number,
      ok: boolean,
      contentType: string,
      body: unknown,
    ): void => {
      try {
        const normalizedUrl = resolveUrl(url)
        if (!matches(normalizedUrl)) return
        if (net.entries.length >= net.max) return
        net.entries.push({
          url: normalizedUrl,
          status,
          ok: Boolean(ok),
          contentType: contentType || '',
          body: String(body || '').slice(0, captureBodyCharLimit),
          at: Date.now(),
        })
      } catch {
        // Best effort instrumentation: a page-side capture failure must not
        // change the behavior of the page request itself.
      }
    }

    const originalFetch = g.fetch
    if (typeof originalFetch === 'function') {
      g.fetch = async function (...args: Parameters<typeof fetch>): Promise<Response> {
        const response = await Reflect.apply(originalFetch, g, args) as Response
        try {
          const requestUrl = resolveUrl(response.url || args[0])
          if (!matches(requestUrl) || net.entries.length >= net.max) {
            return response
          }
          const contentType = response.headers?.get('content-type') || ''
          let body = ''
          if (textLikeContentTypePattern.test(contentType) && !streamingContentTypePattern.test(contentType)) {
            const clone = response.clone()
            body = await clone.text()
          }
          record(requestUrl, response.status, response.ok, contentType, body)
        } catch {
          // Keep fetch transparent even when cloning/reading the response fails.
        }
        return response
      }
    }

    const OriginalXMLHttpRequest = g.XMLHttpRequest
    if (OriginalXMLHttpRequest?.prototype) {
      const open = OriginalXMLHttpRequest.prototype.open
      const send = OriginalXMLHttpRequest.prototype.send
      OriginalXMLHttpRequest.prototype.open = function (
        this: RadiusNetworkXMLHttpRequest,
        method: string,
        url: string | URL,
        async?: boolean,
        username?: string | null,
        password?: string | null,
      ): void {
        this.__radiusUrl = resolveUrl(url)
        const args = async === undefined
          ? [method, url]
          : username === undefined && password === undefined
            ? [method, url, async]
            : [method, url, async, username, password]
        return Reflect.apply(open, this, args) as void
      }
      OriginalXMLHttpRequest.prototype.send = function (
        this: RadiusNetworkXMLHttpRequest,
        ...args: Parameters<XMLHttpRequest['send']>
      ): void {
        if (!this.__radiusLoadHooked) {
          this.__radiusLoadHooked = true
          this.addEventListener('load', () => {
            try {
              const contentType = this.getResponseHeader('content-type') || ''
              let text = ''
              try {
                text = typeof this.responseText === 'string' ? this.responseText : ''
              } catch {
                text = ''
              }
              record(
                this.__radiusUrl || this.responseURL,
                this.status,
                this.status >= 200 && this.status < 300,
                contentType,
                text,
              )
            } catch {
              // Keep XHR transparent even when response inspection fails.
            }
          })
        }
        return Reflect.apply(send, this, args) as void
      }
    }
  }

  g.__radiusNet.patterns = Array.isArray(patterns) ? patterns : []
  g.__radiusNet.max = max
  g.__radiusNet.enabled = true
  return { ok: true, patterns: g.__radiusNet.patterns }
}

export function collectNetworkCapture(clear: boolean): RadiusNetworkCaptureEntry[] {
  const net = (window as RadiusNetworkWindow).__radiusNet
  if (!net) return []
  const entries = net.entries.slice()
  if (clear) net.entries = []
  return entries
}

/**
 * Disables capture and clears buffered entries. This intentionally does not
 * restore the original fetch/XHR methods; the wrapper remains inert until the
 * next full navigation resets page globals.
 */
export function disableAndClearNetworkCapture(): RadiusNetworkCaptureStopResult {
  const net = (window as RadiusNetworkWindow).__radiusNet
  if (net) {
    net.enabled = false
    net.patterns = []
    net.entries = []
  }
  return { ok: true }
}
