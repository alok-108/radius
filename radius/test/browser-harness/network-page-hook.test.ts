import test from 'node:test'
import assert from 'node:assert/strict'

import {
  collectNetworkCapture,
  disableAndClearNetworkCapture,
  installAndConfigureNetworkCapture,
  type RadiusNetworkCaptureState,
} from '../../src/main/features/browser-harness/user-runtime/facades/network-page-hook.ts'

type MockWindow = {
  fetch?: typeof fetch
  XMLHttpRequest?: typeof XMLHttpRequest
  __radiusNet?: RadiusNetworkCaptureState
}

type MockResponse = {
  url: string
  status: number
  ok: boolean
  headers: {
    get(name: string): string | null
  }
  clone(): MockResponse
  text(): Promise<string>
}

type MockXMLHttpRequestInstance = {
  __radiusUrl?: unknown
  status: number
  responseText: string
  responseURL: string
  open(method: string, url: string): void
  send(body?: unknown): void
  addEventListener(type: string, listener: () => void): void
  getResponseHeader(name: string): string | null
  setResponseHeader(name: string, value: string): void
  emitLoad(): void
}

type MockXMLHttpRequestConstructor = {
  new(): MockXMLHttpRequestInstance
  prototype: MockXMLHttpRequestInstance
  instances: MockXMLHttpRequestInstance[]
}

const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')

function setMockWindow(windowValue: MockWindow): void {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: windowValue,
  })
}

function restoreWindow(): void {
  if (originalWindowDescriptor) {
    Object.defineProperty(globalThis, 'window', originalWindowDescriptor)
  } else {
    Reflect.deleteProperty(globalThis, 'window')
  }
}

function createMockResponse(
  url: string,
  contentType: string,
  body: string,
  status = 200,
): MockResponse {
  return {
    url,
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get(name: string) {
        return name.toLowerCase() === 'content-type' ? contentType : null
      },
    },
    clone() {
      return createMockResponse(url, contentType, body, status)
    },
    async text() {
      return body
    },
  }
}

function createMockXMLHttpRequest(): MockXMLHttpRequestConstructor {
  class MockXMLHttpRequest implements MockXMLHttpRequestInstance {
    static instances: MockXMLHttpRequestInstance[] = []

    __radiusUrl?: unknown
    status = 0
    responseText = ''
    responseURL = ''
    private readonly headers = new Map<string, string>()
    private readonly listeners = new Map<string, Array<() => void>>()

    constructor() {
      MockXMLHttpRequest.instances.push(this)
    }

    open(_method: string, url: string): void {
      this.__radiusUrl = url
    }

    send(): void {}

    addEventListener(type: string, listener: () => void): void {
      const listeners = this.listeners.get(type) ?? []
      listeners.push(listener)
      this.listeners.set(type, listeners)
    }

    getResponseHeader(name: string): string | null {
      return this.headers.get(name.toLowerCase()) ?? null
    }

    setResponseHeader(name: string, value: string): void {
      this.headers.set(name.toLowerCase(), value)
    }

    emitLoad(): void {
      for (const listener of this.listeners.get('load') ?? []) listener()
    }
  }

  return MockXMLHttpRequest as unknown as MockXMLHttpRequestConstructor
}

test('network page hook installs once and reconfigures capture state', () => {
  const originalFetch = (async (url: RequestInfo | URL) => (
    createMockResponse(String(url), 'application/json', '{}') as unknown as Response
  )) as typeof fetch
  const MockXMLHttpRequest = createMockXMLHttpRequest()
  const mockWindow: MockWindow = {
    fetch: originalFetch,
    XMLHttpRequest: MockXMLHttpRequest as unknown as typeof XMLHttpRequest,
  }
  setMockWindow(mockWindow)

  try {
    assert.deepEqual(installAndConfigureNetworkCapture(['/api'], 10), {
      ok: true,
      patterns: ['/api'],
    })

    const wrappedFetch = mockWindow.fetch
    const wrappedOpen = MockXMLHttpRequest.prototype.open
    const wrappedSend = MockXMLHttpRequest.prototype.send

    assert.notEqual(wrappedFetch, originalFetch)
    assert.equal(mockWindow.__radiusNet?.max, 10)
    assert.equal(mockWindow.__radiusNet?.enabled, true)

    assert.deepEqual(installAndConfigureNetworkCapture(['/search'], 5), {
      ok: true,
      patterns: ['/search'],
    })
    assert.equal(mockWindow.fetch, wrappedFetch)
    assert.equal(MockXMLHttpRequest.prototype.open, wrappedOpen)
    assert.equal(MockXMLHttpRequest.prototype.send, wrappedSend)
    assert.deepEqual(mockWindow.__radiusNet?.patterns, ['/search'])
    assert.equal(mockWindow.__radiusNet?.max, 5)
  } finally {
    restoreWindow()
  }
})

test('network page hook captures matching text-like fetch responses', async () => {
  const responses = new Map([
    ['https://example.test/api/json', createMockResponse('https://example.test/api/json', 'application/json', '{"ok":true}')],
    ['https://example.test/api/text', createMockResponse('https://example.test/api/text', 'text/plain', 'plain')],
    ['https://example.test/api/js', createMockResponse('https://example.test/api/js', 'application/javascript', 'const ok = true')],
    ['https://example.test/api/xml', createMockResponse('https://example.test/api/xml', 'application/xml', '<ok />')],
    ['https://example.test/other', createMockResponse('https://example.test/other', 'application/json', '{"skip":true}')],
  ])
  const mockWindow: MockWindow = {
    fetch: (async (url: RequestInfo | URL) => {
      const response = responses.get(String(url))
      if (!response) throw new Error(`unexpected URL ${String(url)}`)
      return response as unknown as Response
    }) as typeof fetch,
  }
  setMockWindow(mockWindow)

  try {
    installAndConfigureNetworkCapture(['/api'], 10)
    await mockWindow.fetch?.('https://example.test/api/json')
    await mockWindow.fetch?.('https://example.test/api/text')
    await mockWindow.fetch?.('https://example.test/api/js')
    await mockWindow.fetch?.('https://example.test/api/xml')
    await mockWindow.fetch?.('https://example.test/other')

    const entries = collectNetworkCapture(false)
    assert.deepEqual(entries.map((entry) => entry.url), [
      'https://example.test/api/json',
      'https://example.test/api/text',
      'https://example.test/api/js',
      'https://example.test/api/xml',
    ])
    assert.deepEqual(entries.map((entry) => entry.body), [
      '{"ok":true}',
      'plain',
      'const ok = true',
      '<ok />',
    ])
  } finally {
    restoreWindow()
  }
})

test('network page hook respects max entries and truncates fetch bodies', async () => {
  const longBody = 'x'.repeat(20_050)
  const mockWindow: MockWindow = {
    fetch: (async (url: RequestInfo | URL) => (
      createMockResponse(String(url), 'text/plain', longBody) as unknown as Response
    )) as typeof fetch,
  }
  setMockWindow(mockWindow)

  try {
    installAndConfigureNetworkCapture(['/api'], 1)
    await mockWindow.fetch?.('https://example.test/api/one')
    await mockWindow.fetch?.('https://example.test/api/two')

    const entries = collectNetworkCapture(false)
    assert.equal(entries.length, 1)
    assert.equal(entries[0].url, 'https://example.test/api/one')
    assert.equal(entries[0].body.length, 20_000)
  } finally {
    restoreWindow()
  }
})

test('network page hook captures XHR load responses and responseURL fallback', () => {
  const MockXMLHttpRequest = createMockXMLHttpRequest()
  const mockWindow: MockWindow = {
    XMLHttpRequest: MockXMLHttpRequest as unknown as typeof XMLHttpRequest,
  }
  setMockWindow(mockWindow)

  try {
    installAndConfigureNetworkCapture(['/api'], 10)

    const xhr = new MockXMLHttpRequest()
    xhr.open('GET', 'https://example.test/api/open-url')
    xhr.status = 201
    xhr.responseText = '{"created":true}'
    xhr.setResponseHeader('content-type', 'application/json')
    xhr.send()
    xhr.emitLoad()

    const fallbackXhr = new MockXMLHttpRequest()
    fallbackXhr.open('GET', 'https://example.test/missing')
    Reflect.deleteProperty(fallbackXhr, '__radiusUrl')
    fallbackXhr.responseURL = 'https://example.test/api/response-url'
    fallbackXhr.status = 200
    fallbackXhr.responseText = '{"fallback":true}'
    fallbackXhr.setResponseHeader('content-type', 'application/json')
    fallbackXhr.send()
    fallbackXhr.emitLoad()

    assert.deepEqual(collectNetworkCapture(false).map((entry) => ({
      url: entry.url,
      status: entry.status,
      ok: entry.ok,
      body: entry.body,
    })), [
      {
        url: 'https://example.test/api/open-url',
        status: 201,
        ok: true,
        body: '{"created":true}',
      },
      {
        url: 'https://example.test/api/response-url',
        status: 200,
        ok: true,
        body: '{"fallback":true}',
      },
    ])
  } finally {
    restoreWindow()
  }
})

test('network page hook collect clears by default and stop disables capture', async () => {
  const mockWindow: MockWindow = {
    fetch: (async (url: RequestInfo | URL) => (
      createMockResponse(String(url), 'application/json', '{"ok":true}') as unknown as Response
    )) as typeof fetch,
  }
  setMockWindow(mockWindow)

  try {
    installAndConfigureNetworkCapture([], 10)
    await mockWindow.fetch?.('https://example.test/api/one')

    assert.equal(collectNetworkCapture(false).length, 1)
    assert.equal(collectNetworkCapture(true).length, 1)
    assert.equal(collectNetworkCapture(true).length, 0)

    await mockWindow.fetch?.('https://example.test/api/two')
    assert.equal(collectNetworkCapture(false).length, 1)

    assert.deepEqual(disableAndClearNetworkCapture(), { ok: true })
    await mockWindow.fetch?.('https://example.test/api/three')
    assert.equal(collectNetworkCapture(false).length, 0)
  } finally {
    restoreWindow()
  }
})

test('fetch skips clone and body read when stopped, unmatched, maxed, or event-stream', async () => {
  let cloneCalls = 0
  let textCalls = 0
  const makeSpyResponse = (url: string, contentType: string, neverResolveText = false): MockResponse => ({
    url,
    status: 200,
    ok: true,
    headers: {
      get(name: string) {
        return name.toLowerCase() === 'content-type' ? contentType : null
      },
    },
    clone() {
      cloneCalls += 1
      return {
        ...this,
        async text() {
          textCalls += 1
          if (neverResolveText) return new Promise<string>(() => {})
          return '{"ok":true}'
        },
      }
    },
    async text() {
      textCalls += 1
      return '{"ok":true}'
    },
  })

  let nextFetchImpl = async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : (input as { url: string }).url
    if (url.endsWith('/sse')) return makeSpyResponse(url, 'text/event-stream', true) as unknown as Response
    return makeSpyResponse(url, 'application/json') as unknown as Response
  }
  const mockWindow: MockWindow = {
    fetch: (async (input: RequestInfo | URL) => nextFetchImpl(input)) as typeof fetch,
  }
  setMockWindow(mockWindow)

  try {
    installAndConfigureNetworkCapture(['/api'], 2)

    // Unmatched URL should neither clone nor read body.
    await mockWindow.fetch?.('https://example.test/assets/app.js')
    assert.equal(cloneCalls, 0)
    assert.equal(textCalls, 0)

    // SSE stream must return immediately without awaiting an unbounded clone.text().
    const sse = await Promise.race([
      mockWindow.fetch?.('https://example.test/api/sse'),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('SSE fetch hung')), 100)),
    ])
    assert.equal((sse as Response).status, 200)
    assert.equal(cloneCalls, 0)
    assert.equal(textCalls, 0)

    // Request-like object with empty response.url falls back to input.url cleanly.
    nextFetchImpl = async () => makeSpyResponse('', 'application/json') as unknown as Response
    await mockWindow.fetch?.({ url: 'https://example.test/api/req' } as unknown as Request)
    assert.equal(cloneCalls, 1)
    assert.equal(textCalls, 1)

    // Buffer full (max = 2): third request skips clone/text.
    nextFetchImpl = async (input: RequestInfo | URL) => makeSpyResponse(String(input), 'application/json') as unknown as Response
    await mockWindow.fetch?.('https://example.test/api/third')
    assert.equal(cloneCalls, 1)
    assert.equal(textCalls, 1)

    assert.deepEqual(
      collectNetworkCapture(false).map((entry) => [entry.url, entry.body]),
      [
        ['https://example.test/api/sse', ''],
        ['https://example.test/api/req', '{"ok":true}'],
      ],
    )

    // After stop(): subsequent fetches do not clone or read body.
    disableAndClearNetworkCapture()
    await mockWindow.fetch?.('https://example.test/api/after-stop')
    assert.equal(cloneCalls, 1)
    assert.equal(textCalls, 1)
  } finally {
    restoreWindow()
  }
})

test('reused XMLHttpRequest does not stack duplicate load listeners', () => {
  const MockXMLHttpRequest = createMockXMLHttpRequest()
  const mockWindow: MockWindow = {
    XMLHttpRequest: MockXMLHttpRequest as unknown as typeof XMLHttpRequest,
  }
  setMockWindow(mockWindow)

  try {
    installAndConfigureNetworkCapture(['/api'], 10)
    const xhr = new MockXMLHttpRequest()
    xhr.open('GET', 'https://example.test/api/first')
    xhr.status = 200
    xhr.responseText = '1'
    xhr.send()
    xhr.emitLoad()

    xhr.open('GET', 'https://example.test/api/second')
    xhr.status = 200
    xhr.responseText = '2'
    xhr.send()
    xhr.emitLoad()

    assert.deepEqual(
      collectNetworkCapture(true).map((entry) => [entry.url, entry.body]),
      [
        ['https://example.test/api/first', '1'],
        ['https://example.test/api/second', '2'],
      ],
    )
  } finally {
    restoreWindow()
  }
})
