import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { BrowserHarnessRpcServer } from '../../src/main/features/browser-harness/rpc/browser-harness-rpc-core.ts'

const repoRoot = join(import.meta.dirname, '../../..')
const radiusRoot = join(repoRoot, 'radius')
const builtExtensionPath = join(radiusRoot, 'out/pi/pi-inspector-runtime-extension.cjs')

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

function harnessInput<T extends Record<string, unknown>>(payload: unknown): T {
  const input = (payload as { params?: { input?: unknown } }).params?.input
  return input && typeof input === 'object' && !Array.isArray(input)
    ? input as T
    : {} as T
}

let builtExtensionPromise: Promise<string> | null = null

// The runtime extension is a CommonJS bundle produced from the TypeScript source tree under
// `radius/src/main/lib/pi/runtime-extension/`. The tests exercise the same artifact Pi loads at
// runtime by invoking the build script (which fingerprints inputs and skips when fresh) and
// then `require()`ing the emitted file. Cached across tests in this file via the
// `builtExtensionPromise` memo so we only pay the build cost once.
function ensureBuiltExtension(): Promise<string> {
  builtExtensionPromise ??= (async () => {
    execFileSync(process.execPath, [join(radiusRoot, 'scripts/build-pi-runtime-extension.cjs')], {
      cwd: radiusRoot,
      stdio: 'pipe',
    })
    assert.equal(existsSync(builtExtensionPath), true, 'expected runtime-extension bundle to exist after build')
    return builtExtensionPath
  })()
  return builtExtensionPromise
}

test('Pi browser harness extension executes tools through RPC and preserves grounded results', async () => {
  const tempDir = await mkdtemp(join(repoRoot, 'radius/.tmp-browser-harness-runtime-'))
  const savedSkillPath = join(tempDir, 'harness-probe-smoke.md')
  let visibleStatus = 'Initial status: idle'
  let clicked = false
  const observation = () => ({
    url: 'http://127.0.0.1:49231/',
    title: 'Harness Probe Page',
    tab: {
      id: 123,
      webContentsId: 123,
      targetId: 'wc:123',
      browserTabId: 'tab-1',
      url: 'http://127.0.0.1:49231/',
      title: 'Harness Probe Page',
    },
    viewport: { width: 800, height: 600, deviceScaleFactor: 2 },
    activeElement: null,
    focusedElement: null,
    controls: [{ node_id: 'css:#probe-button', role: 'button', name: 'Run probe', rect: { x: 10, y: 20, width: 100, height: 30 } }],
    dialogs: [],
    popovers: [],
    toasts: [],
    text: visibleStatus,
  })
  const noTargetDelta = { opened: [], closed: [], changed: [] }
  const actionDelta = () => ({
    stateChanged: true,
    noVisibleChange: false,
    summary: 'visible controls changed',
    changes: ['visible controls changed'],
    targetDelta: noTargetDelta,
  })

  const server = new BrowserHarnessRpcServer(async (payload) => {
    switch (payload.method) {
      case 'browser_observe':
        if (harnessInput<{ maxChars?: unknown }>(payload).maxChars === 0) {
          return {
            ok: true,
            tab: {
              id: 123,
              webContentsId: 123,
              targetId: 'wc:123',
              browserTabId: 'tab-1',
              url: 'http://127.0.0.1:49231/',
              title: 'Harness Probe Page',
            },
            observation: {
              ...observation(),
              viewport: { width: 0, height: 0, deviceScaleFactor: 1 },
              screenshot: {
                width: 0,
                height: 0,
                deviceScaleFactor: 1,
                mimeType: 'image/png',
                dataBytes: 0,
              },
            },
            dom: {
              text: visibleStatus,
              buttons: ['Run probe'],
            },
            screenshot: {
              width: 0,
              height: 0,
              deviceScaleFactor: 1,
              mimeType: 'image/png',
              dataBytes: 0,
            },
            image: {
              mimeType: 'image/png',
              data: '',
            },
          }
        }
        return {
          ok: true,
          tab: {
            id: 123,
            webContentsId: 123,
            targetId: 'wc:123',
            browserTabId: 'tab-1',
            url: 'http://127.0.0.1:49231/',
            title: 'Harness Probe Page',
          },
          observation: observation(),
          dom: {
            text: visibleStatus,
            buttons: ['Run probe'],
          },
          visibleDom: harnessInput<{ visibleDom?: unknown }>(payload).visibleDom === true
            ? {
                buttons: [{ node_id: 'css:#probe-button', text: 'Run probe', rect: { x: 10, y: 20, width: 100, height: 30 } }],
                inputs: [{ node_id: 'css:#password', type: 'password', label: 'Password', rect: { x: 10, y: 60, width: 100, height: 30 } }],
              }
            : undefined,
          screenshot: {
            width: 800,
            height: 600,
            deviceScaleFactor: 2,
            mimeType: 'image/png',
            dataBytes: 12,
          },
          image: {
            mimeType: 'image/png',
            data: 'YWJjZGVm',
          },
        }
      case 'browser_state':
        return {
          ok: true,
          tab: {
            id: 123,
            webContentsId: 123,
            targetId: 'wc:123',
            browserTabId: 'tab-1',
            url: 'http://127.0.0.1:49231/',
            title: 'Harness Probe Page',
          },
          observation: observation(),
          dom: {
            text: visibleStatus,
            buttons: ['Run probe'],
          },
          screenshot: {
            width: 800,
            height: 600,
            deviceScaleFactor: 2,
            mimeType: 'image/png',
            dataBytes: 12,
          },
          image: {
            mimeType: 'image/png',
            data: 'YWJjZGVm',
          },
        }
      case 'browser_screenshot':
        return {
          ok: true,
          width: 800,
          height: 600,
          deviceScaleFactor: 2,
          mimeType: 'image/png',
          dataBytes: 12,
          observation: observation(),
          image: {
            mimeType: 'image/png',
            data: 'YWJjZGVm',
          },
        }
      case 'browser_visible_dom':
        return {
          ok: true,
          url: 'http://127.0.0.1:49231/',
          title: 'Harness Probe Page',
          viewport: { width: 800, height: 600, deviceScaleFactor: 2 },
          text: visibleStatus,
          buttons: [{ node_id: 'css:#probe-button', text: 'Run probe', rect: { x: 10, y: 20, width: 100, height: 30 } }],
          inputs: [{ node_id: 'css:#password', type: 'password', label: 'Password', rect: { x: 10, y: 60, width: 100, height: 30 } }],
        }
      case 'browser_tabs':
        return {
          ok: true,
          currentBrowserTab: { tabId: 'tab-1', url: 'http://127.0.0.1:49231/', title: 'Harness Probe Page' },
          tabs: [{ tabId: 'tab-1', url: 'http://127.0.0.1:49231/', title: 'Harness Probe Page', current: true }],
        }
      case 'browser_claim_tab':
        return { ok: true, claimed: { tabId: 'tab-1', targetId: 'wc:123', url: 'http://127.0.0.1:49231/' } }
      case 'browser_click':
        clicked = true
        return { ok: true, action: 'click', x: 10, y: 20, delta: actionDelta(), targetDelta: noTargetDelta, observation: observation() }
      case 'browser_double_click':
        clicked = true
        return { ok: true, action: 'double_click', x: 10, y: 20, delta: actionDelta(), targetDelta: noTargetDelta, observation: observation() }
      case 'browser_copy':
        return { ok: true, action: 'copy', delta: actionDelta(), observation: observation() }
      case 'browser_paste':
        return { ok: true, action: 'paste', delta: actionDelta(), observation: observation() }
      case 'browser_move':
        return { ok: true, action: 'move', x: 10, y: 20, delta: actionDelta(), observation: observation() }
      case 'browser_drag':
        return { ok: true, action: 'drag', pointCount: 2, delta: actionDelta(), observation: observation() }
      case 'browser_type': {
        const text = harnessInput<{ text?: unknown }>(payload).text
        return { ok: true, charCount: typeof text === 'string' ? text.length : 0, delta: actionDelta(), observation: observation() }
      }
      case 'browser_keypress':
        return { ok: true, key: 'Enter', modifiers: [], delta: actionDelta(), observation: observation() }
      case 'browser_scroll':
        return { ok: true, deltaX: 0, deltaY: 400, delta: actionDelta(), observation: observation() }
      case 'browser_clipboard_read_text':
        return { ok: true, text: 'clipboard secret', charCount: 16 }
      case 'browser_clipboard_write_text': {
        const text = harnessInput<{ text?: unknown }>(payload).text
        return { ok: true, charCount: typeof text === 'string' ? text.length : 0 }
      }
      case 'browser_clipboard_read':
        return {
          ok: true,
          itemCount: 1,
          items: [{ entries: [{ mimeType: 'text/plain', text: 'clipboard secret' }, { mimeType: 'image/png', base64: 'YWJjZGVm' }] }],
        }
      case 'browser_clipboard_write':
        return { ok: true, itemCount: 1, entryCount: 2 }
      case 'browser_dom_click':
        return { ok: true, action: 'dom_click', node_id: 'css:#probe-button', delta: actionDelta(), observation: observation() }
      case 'browser_dom_double_click':
        return { ok: true, action: 'dom_double_click', node_id: 'css:#probe-button', delta: actionDelta(), observation: observation() }
      case 'browser_dom_scroll':
        return { ok: true, action: 'dom_scroll', node_id: 'css:#list', deltaY: 20, delta: actionDelta(), observation: observation() }
      case 'browser_dom_keypress':
        return { ok: true, key: 'Enter', modifiers: [], delta: actionDelta(), observation: observation() }
      case 'browser_dom_type': {
        const text = harnessInput<{ text?: unknown }>(payload).text
        return { ok: true, charCount: typeof text === 'string' ? text.length : 0, delta: actionDelta(), observation: observation() }
      }
      case 'browser_wait':
        return { ok: true, kind: 'load', elapsedMs: 20, observation: observation() }
      case 'browser_run': {
        const code = harnessInput<{ code?: unknown }>(payload).code
        assert.equal(typeof code, 'string')
        assert.match(code as string, /tab\.playwright/)
        assert.match(code as string, /globalThis/)
        visibleStatus = 'Button clicked by harness'
        clicked = true
        return {
          ok: true,
          result: {
            status: visibleStatus,
            clicked,
          },
          targetDelta: {
            opened: [{ targetId: 'wc:456', webContentsId: 456, url: 'https://popup.example.com/', title: 'Popup' }],
            closed: [],
            changed: [],
          },
        }
      }
      case 'browser_save_skill': {
        const content = harnessInput<{ content?: unknown }>(payload).content
        assert.match(String(content), /process-oriented workflow/)
        await writeFile(savedSkillPath, String(content), 'utf8')
        return {
          ok: true,
          kind: 'workflow',
          path: savedSkillPath,
          attemptsPath: join(tempDir, 'ATTEMPTS.md'),
        }
      }
      default:
        throw new Error(`Unexpected method ${payload.method ?? 'unknown'}`)
    }
  })

  const previousRpcUrl = process.env.INSPECTOR_BROWSER_HARNESS_RPC_URL
  const previousRpcToken = process.env.INSPECTOR_BROWSER_HARNESS_RPC_TOKEN
  const previousOptionsFile = process.env.INSPECTOR_PI_RUNTIME_OPTIONS_FILE

  try {
    const extensionPath = await ensureBuiltExtension()
    const runtimeOptionsPath = join(tempDir, 'runtime-options.json')
    await writeFile(runtimeOptionsPath, JSON.stringify({
      chatMode: 'agent',
      browserHarness: {
        currentBrowserTab: {
          url: 'http://127.0.0.1:49231/',
          title: 'Harness Probe Page',
        },
      },
    }), 'utf8')

    const rpcConfig = await server.ensureStarted()
    process.env.INSPECTOR_BROWSER_HARNESS_RPC_URL = rpcConfig.url
    process.env.INSPECTOR_BROWSER_HARNESS_RPC_TOKEN = rpcConfig.token
    process.env.INSPECTOR_PI_RUNTIME_OPTIONS_FILE = runtimeOptionsPath

    const registeredTools = new Map<string, any>()
    const require = createRequire(extensionPath)
    const factory = require(extensionPath) as (pi: any) => void
    factory({
      registerTool(tool: any) {
        registeredTools.set(tool.name, tool)
      },
      setActiveTools() {},
      on() {},
    })

    const browserObserve = registeredTools.get('browser_observe')
    const browserTabs = registeredTools.get('browser_tabs')
    const browserClaimTab = registeredTools.get('browser_claim_tab')
    const browserRun = registeredTools.get('browser_run')
    const browserSaveSkill = registeredTools.get('browser_save_skill')
    assert.deepEqual([...registeredTools.keys()].sort(), [
      'browser_claim_tab',
      'browser_navigate',
      'browser_observe',
      'browser_run',
      'browser_save_skill',
      'browser_tabs',
      'figma_copy_svg',
      'web_search',
    ])
    assert.equal(typeof browserObserve?.execute, 'function')
    assert.equal(typeof browserTabs?.execute, 'function')
    assert.equal(typeof browserClaimTab?.execute, 'function')
    assert.equal(typeof browserRun?.execute, 'function')
    assert.equal(typeof browserSaveSkill?.execute, 'function')
    assert.equal(browserRun.parameters.type, 'object')

    const observeResult = await browserObserve.execute('observe-call', { visibleDom: true }, undefined, undefined, {})
    assert.equal(observeResult.isError, undefined)
    assert.match(observeResult.content[0].text, /Harness Probe Page/)
    assert.equal(observeResult.details.observation.tab.targetId, 'wc:123')
    assert.equal(observeResult.details.observation.controls[0].role, 'button')
    assert.equal(observeResult.details.screenshot.deviceScaleFactor, 2)
    assert.equal(observeResult.details.visibleDom.inputs[0].value, undefined)
    assert.equal(observeResult.content[0].text.includes('YWJjZGVm'), false)
    assert.match(observeResult.content[0].text, /\[image data omitted\]/)
    assert.deepEqual(observeResult.content[1], {
      type: 'image',
      mimeType: 'image/png',
      data: 'YWJjZGVm',
    })

    const emptyImageObserveResult = await browserObserve.execute('empty-observe-call', { maxChars: 0 }, undefined, undefined, {})
    assert.equal(emptyImageObserveResult.details.screenshot.dataBytes, 0)
    assert.equal(emptyImageObserveResult.content.length, 1)
    assert.equal(emptyImageObserveResult.content.some((part: { type?: string }) => part.type === 'image'), false)

    assert.equal((await browserTabs.execute('tabs-call', {}, undefined, undefined, {})).details.tabs[0].tabId, 'tab-1')
    assert.equal((await browserClaimTab.execute('claim-tab-call', { tabId: 'tab-1' }, undefined, undefined, {})).details.claimed.tabId, 'tab-1')

    const runResult = await browserRun.execute('run-call', {
      code: "globalThis.probeClicks = (globalThis.probeClicks || 0) + 1; return await tab.playwright.evaluate(() => document.querySelector('#probe-button').click())",
    }, undefined, undefined, {})
    assert.equal(runResult.isError, undefined)
    assert.deepEqual(runResult.details.result, {
      status: 'Button clicked by harness',
      clicked: true,
    })
    assert.equal(runResult.details.targetDelta.opened[0].targetId, 'wc:456')
    assert.equal(visibleStatus, 'Button clicked by harness')

    const saveResult = await browserSaveSkill.execute('save-call', {
      kind: 'workflow',
      name: 'harness-probe-smoke',
      content: '# Harness Probe Smoke\n\nUse this process-oriented workflow to inspect the probe page, prefer tab.playwright locators, click the safe probe button, then append ATTEMPTS.md with tool-call count and `is this done?`.',
    }, undefined, undefined, {})
    assert.equal(saveResult.isError, undefined)
    assert.equal(existsSync(savedSkillPath), true)

    const finalAnswer = `HARNESS_SMOKE_OK ${runResult.details.result.status} ${String(runResult.details.result.clicked)}`
    assert.equal(finalAnswer, 'HARNESS_SMOKE_OK Button clicked by harness true')
  } finally {
    restoreEnv('INSPECTOR_BROWSER_HARNESS_RPC_URL', previousRpcUrl)
    restoreEnv('INSPECTOR_BROWSER_HARNESS_RPC_TOKEN', previousRpcToken)
    restoreEnv('INSPECTOR_PI_RUNTIME_OPTIONS_FILE', previousOptionsFile)
    server.close()
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('Pi browser harness extension throws RPC errors so Pi records tool failures', async () => {
  const tempDir = await mkdtemp(join(repoRoot, 'radius/.tmp-browser-harness-runtime-'))
  const server = new BrowserHarnessRpcServer(async () => {
    throw new Error('browser execution failed')
  })
  const previousRpcUrl = process.env.INSPECTOR_BROWSER_HARNESS_RPC_URL
  const previousRpcToken = process.env.INSPECTOR_BROWSER_HARNESS_RPC_TOKEN
  const previousOptionsFile = process.env.INSPECTOR_PI_RUNTIME_OPTIONS_FILE

  try {
    const extensionPath = await ensureBuiltExtension()
    const runtimeOptionsPath = join(tempDir, 'runtime-options.json')
    await writeFile(runtimeOptionsPath, JSON.stringify({ chatMode: 'agent' }), 'utf8')

    const rpcConfig = await server.ensureStarted()
    process.env.INSPECTOR_BROWSER_HARNESS_RPC_URL = rpcConfig.url
    process.env.INSPECTOR_BROWSER_HARNESS_RPC_TOKEN = rpcConfig.token
    process.env.INSPECTOR_PI_RUNTIME_OPTIONS_FILE = runtimeOptionsPath

    const registeredTools = new Map<string, any>()
    const require = createRequire(extensionPath)
    const factory = require(extensionPath) as (pi: any) => void
    factory({
      registerTool(tool: any) {
        registeredTools.set(tool.name, tool)
      },
      setActiveTools() {},
      on() {},
    })

    await assert.rejects(
      () => registeredTools.get('browser_run').execute('run-call', {
        code: 'return await page.text()',
      }, undefined, undefined, {}),
      /browser execution failed/,
    )
  } finally {
    restoreEnv('INSPECTOR_BROWSER_HARNESS_RPC_URL', previousRpcUrl)
    restoreEnv('INSPECTOR_BROWSER_HARNESS_RPC_TOKEN', previousRpcToken)
    restoreEnv('INSPECTOR_PI_RUNTIME_OPTIONS_FILE', previousOptionsFile)
    server.close()
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('Pi runtime strips empty data image URLs from provider requests', async () => {
  const tempDir = await mkdtemp(join(repoRoot, 'radius/.tmp-provider-image-sanitize-'))
  const previousOptionsFile = process.env.INSPECTOR_PI_RUNTIME_OPTIONS_FILE

  try {
    const extensionPath = await ensureBuiltExtension()
    const runtimeOptionsPath = join(tempDir, 'runtime-options.json')
    await writeFile(runtimeOptionsPath, JSON.stringify({ chatMode: 'agent' }), 'utf8')
    process.env.INSPECTOR_PI_RUNTIME_OPTIONS_FILE = runtimeOptionsPath

    const handlers = new Map<string, (event: any) => unknown>()
    const require = createRequire(extensionPath)
    const factory = require(extensionPath) as (pi: any) => void
    factory({
      registerTool() {},
      setActiveTools() {},
      on(name: string, handler: (event: any) => unknown) {
        handlers.set(name, handler)
      },
    })

    const beforeProviderRequest = handlers.get('before_provider_request')
    assert.equal(typeof beforeProviderRequest, 'function')

    const payload = {
      input: [
        {
          type: 'function_call_output',
          call_id: 'call-empty-image',
          output: [
            { type: 'output_text', text: 'tool result text' },
            { type: 'output_image', image_url: 'data:image/png;base64,' },
            { type: 'output_image', image_url: 'data:image/png;base64,aGVsbG8=' },
          ],
        },
      ],
    }
    const sanitized = beforeProviderRequest!({ payload }) as typeof payload
    assert.deepEqual(sanitized.input[0].output, [
      { type: 'output_text', text: 'tool result text' },
      { type: 'output_image', image_url: 'data:image/png;base64,aGVsbG8=' },
    ])

    const noChange = beforeProviderRequest!({
      payload: {
        input: [{
          type: 'function_call_output',
          output: [{ type: 'output_image', image_url: 'data:image/png;base64,aGVsbG8=' }],
        }],
      },
    })
    assert.equal(noChange, undefined)
  } finally {
    restoreEnv('INSPECTOR_PI_RUNTIME_OPTIONS_FILE', previousOptionsFile)
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('Pi web_search tool calls OpenAI hosted Responses web_search and returns results', async () => {
  const tempDir = await mkdtemp(join(repoRoot, 'radius/.tmp-web-search-runtime-'))
  const previousApiKey = process.env.OPENAI_API_KEY
  const previousFetch = globalThis.fetch
  const updates: unknown[] = []
  let requestUrl = ''
  let requestHeaders: Headers | null = null
  let requestBody: any

  try {
    const extensionPath = await ensureBuiltExtension()
    process.env.OPENAI_API_KEY = 'test-api-key'
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requestUrl = String(input)
      requestHeaders = new Headers(init?.headers)
      requestBody = JSON.parse(String(init?.body))
      const resultJson = JSON.stringify({
        results: [{
          title: 'OpenAI Web search',
          url: 'https://developers.openai.com/api/docs/guides/tools-web-search',
          snippet: 'Hosted Responses web_search.',
        }],
      })
      const events = [
        { type: 'response.output_text.delta', delta: resultJson },
        {
          type: 'response.output_item.done',
          item: {
            type: 'web_search_call',
            action: {
              type: 'search',
              query: 'OpenAI hosted search',
              sources: [{
                title: 'Responses API',
                url: 'https://developers.openai.com/api/reference/responses/create',
                snippet: 'Includes web search sources.',
              }],
            },
          },
        },
      ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n'
      return new Response(events, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    }) as typeof fetch

    const registeredTools = new Map<string, any>()
    const require = createRequire(extensionPath)
    const factory = require(extensionPath) as (pi: any) => void
    factory({
      registerTool(tool: any) {
        registeredTools.set(tool.name, tool)
      },
      setActiveTools() {},
      on() {},
    })

    const webSearch = registeredTools.get('web_search')
    assert.equal(webSearch?.description, 'Searches the web for current and factual information, returning relevant results with titles, URLs, and content snippets.')
    const result = await webSearch.execute(
      'search-call',
      { query: 'OpenAI hosted search', maxResults: 2 },
      undefined,
      (update: unknown) => updates.push(update),
      { model: { provider: 'openai-api', id: 'gpt-5.5' } },
    )

    assert.equal(requestUrl, 'https://api.openai.com/v1/responses')
    const sentHeaders = requestHeaders as unknown as Headers | null
    assert.ok(sentHeaders)
    assert.equal(sentHeaders.get('authorization'), 'Bearer test-api-key')
    assert.deepEqual(requestBody.tools, [{ type: 'web_search' }])
    assert.deepEqual(requestBody.include, ['web_search_call.action.sources'])
    assert.equal(requestBody.stream, true)
    assert.match(requestBody.instructions, /web search helper/)
    assert.equal(requestBody.tool_choice, 'required')
    assert.equal('max_tool_calls' in requestBody, false)
    assert.match(requestBody.input[0].content[0].text, /OpenAI hosted search/)
    assert.equal(result.details.query, 'OpenAI hosted search')
    assert.deepEqual(result.details.results, [
      {
        title: 'OpenAI Web search',
        url: 'https://developers.openai.com/api/docs/guides/tools-web-search',
        snippet: 'Hosted Responses web_search.',
      },
      {
        title: 'Responses API',
        url: 'https://developers.openai.com/api/reference/responses/create',
        snippet: 'Includes web search sources.',
      },
    ])
    assert.equal(result.details.total_results, 2)
    assert.deepEqual(updates[0], { query: 'OpenAI hosted search', results: [] })
    assert.equal((updates.at(-1) as { total_results?: unknown }).total_results, 2)
  } finally {
    restoreEnv('OPENAI_API_KEY', previousApiKey)
    globalThis.fetch = previousFetch
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('figma_copy_svg is announced only when the active tab is figma.com', async () => {
  const tempDir = await mkdtemp(join(repoRoot, 'radius/.tmp-figma-gate-'))
  const previousOptionsFile = process.env.INSPECTOR_PI_RUNTIME_OPTIONS_FILE
  try {
    const extensionPath = await ensureBuiltExtension()
    const optionsPath = join(tempDir, 'runtime-options.json')
    process.env.INSPECTOR_PI_RUNTIME_OPTIONS_FILE = optionsPath

    // Load the extension once and capture the before_agent_start handler. The
    // handler reads the runtime-options file fresh on every invocation, so we can
    // flip the active tab between calls without re-loading the extension.
    const require = createRequire(extensionPath)
    const factory = require(extensionPath) as (pi: any) => void
    const registeredTools = new Map<string, any>()
    // Pi invokes every registered before_agent_start handler and aggregates
    // their results, so capture all of them (the extension registers one for
    // tool activation and one for memory-summary injection).
    const beforeAgentStartHandlers: Array<(event: unknown) => unknown> = []
    let activeTools: string[] = []
    factory({
      registerTool(tool: any) {
        registeredTools.set(tool.name, tool)
      },
      setActiveTools(tools: string[]) {
        activeTools = tools
      },
      on(eventName: string, handler: (event: unknown) => unknown) {
        if (eventName === 'before_agent_start') beforeAgentStartHandlers.push(handler)
      },
    })

    // figma_copy_svg is always registered (so it can be activated), and its
    // execute is wired through the RPC bridge.
    assert.equal(typeof registeredTools.get('figma_copy_svg')?.execute, 'function')
    assert.ok(beforeAgentStartHandlers.length > 0, 'expected a before_agent_start handler to be registered')

    const runWith = async (browserHarness: unknown): Promise<string[]> => {
      await writeFile(optionsPath, JSON.stringify({ chatMode: 'agent', browserHarness }), 'utf8')
      activeTools = []
      for (const handler of beforeAgentStartHandlers) {
        await handler({ systemPrompt: 'system' })
      }
      return activeTools
    }

    // On a figma.com tab, the tool is announced.
    const figmaTools = await runWith({
      currentBrowserTab: { url: 'https://www.figma.com/design/abc/Brand?node-id=2-2747', title: 'Brand' },
    })
    assert.ok(figmaTools.includes('figma_copy_svg'), `expected figma_copy_svg active on figma.com, got ${figmaTools.join(',')}`)
    assert.ok(figmaTools.includes('browser_run'), 'base harness tools should still be active on figma.com')

    // On a non-figma tab, the tool is hidden, but base harness tools remain.
    const otherTools = await runWith({
      currentBrowserTab: { url: 'https://example.com/', title: 'Example' },
    })
    assert.ok(!otherTools.includes('figma_copy_svg'), 'figma_copy_svg must be hidden off figma.com')
    assert.ok(otherTools.includes('browser_run'), 'base harness tools should remain active off figma.com')

    // An open figma agent tab also counts, even if the current tab is elsewhere.
    const openTabTools = await runWith({
      currentBrowserTab: { url: 'radius://chat/', title: 'New Tab' },
      openBrowserTabs: [{ url: 'https://figma.com/design/xyz/File', title: 'File' }],
    })
    assert.ok(openTabTools.includes('figma_copy_svg'), 'figma_copy_svg should activate when a figma tab is open in context')
  } finally {
    restoreEnv('INSPECTOR_PI_RUNTIME_OPTIONS_FILE', previousOptionsFile)
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('Pi runtime extension enforces plan-mode bash gating on chained and mutating commands', async () => {
  const tempDir = await mkdtemp(join(repoRoot, 'radius/.tmp-plan-bash-gate-'))
  const previousOptionsFile = process.env.INSPECTOR_PI_RUNTIME_OPTIONS_FILE
  try {
    const extensionPath = await ensureBuiltExtension()
    const optionsPath = join(tempDir, 'runtime-options.json')
    await writeFile(optionsPath, JSON.stringify({ chatMode: 'plan' }), 'utf8')
    process.env.INSPECTOR_PI_RUNTIME_OPTIONS_FILE = optionsPath

    const require = createRequire(extensionPath)
    const factory = require(extensionPath) as (pi: {
      registerTool: () => void
      setActiveTools: () => void
      on: (eventName: string, handler: (event: unknown) => Promise<unknown>) => void
    }) => void
    const toolCallHandlers: Array<(event: unknown) => Promise<unknown>> = []
    factory({
      registerTool() {},
      setActiveTools() {},
      on(eventName: string, handler: (event: unknown) => Promise<unknown>) {
        if (eventName === 'tool_call') toolCallHandlers.push(handler)
      },
    })
    assert.ok(toolCallHandlers.length > 0, 'expected a tool_call handler to be registered')

    const evaluateBash = async (command: string) => {
      for (const handler of toolCallHandlers) {
        const result = await handler({ toolName: 'bash', input: { command } })
        if (result) return result as { block?: boolean; reason?: string }
      }
      return undefined
    }

    assert.equal(await evaluateBash('git status && git diff --stat | head -n 20'), undefined)
    assert.equal(await evaluateBash('grep "a > b" README.md'), undefined)
    assert.equal((await evaluateBash('ls && python3 -c "open(\'x\',\'w\')"'))?.block, true)
    assert.equal((await evaluateBash('find . -delete'))?.block, true)
    assert.equal((await evaluateBash('curl -X POST https://example.com'))?.block, true)
  } finally {
    restoreEnv('INSPECTOR_PI_RUNTIME_OPTIONS_FILE', previousOptionsFile)
    await rm(tempDir, { recursive: true, force: true })
  }
})
