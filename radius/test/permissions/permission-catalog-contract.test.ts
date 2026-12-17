import assert from 'node:assert/strict'
import test from 'node:test'

import {
  RendererPermissionPromptSession,
  type RendererPermissionPromptRequest,
  type RendererPermissionPromptTarget,
} from '../../src/renderer/features/permissions/renderer-permission-prompt-session.ts'
import { PERMISSION_POPOVER_KINDS, type PermissionPopoverDecision } from '../../src/shared/permissions/contracts.ts'

// The Chromium content setting each permission kind is remembered under.
// `null` marks a kind that is answered per request and never remembered.
const CONTENT_SETTING_TYPE_BY_KIND: Record<string, string | null> = {
  geolocation: 'geolocation',
  notifications: 'notifications',
  camera: 'media-stream-camera',
  microphone: 'media-stream-mic',
  'display-capture': null,
  'clipboard-read': 'clipboard-read-write',
  'local-fonts': 'local-fonts',
  'window-management': 'window-management',
  'persistent-storage': 'persistent-storage',
  'storage-access': 'storage-access',
  'automatic-fullscreen': 'automatic-fullscreen',
  'keyboard-lock': 'keyboard-lock',
  'protocol-handler': null,
  'midi-sysex': 'midi-sysex',
  'idle-detection': 'idle-detection',
  'wake-lock-screen': 'wake-lock-screen',
  sensors: 'sensors',
  'background-sync': 'background-sync',
  'background-fetch': 'background-fetch',
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve))
const anchor = { x: 10, y: 20, width: 24, height: 24 }
const origin = 'https://site.example.test'

function fixture() {
  const reads: unknown[][] = []
  const writes: unknown[][] = []
  const responses: unknown[] = []
  let request: ((event: RendererPermissionPromptRequest) => void) | null = null
  let complete!: (decision: PermissionPopoverDecision) => void
  const presentation = new Promise<PermissionPopoverDecision>((resolve) => { complete = resolve })
  const target: RendererPermissionPromptTarget = {
    id: 7,
    url: `${origin}/`,
    isDestroyed: false,
    prompts: {
      onRequest(handler) {
        request = handler
        return () => { request = null }
      },
    },
    contentSettings: {
      async get(...args) { reads.push(args); return 'ask' },
      async set(...args) { writes.push(args) },
    },
  }
  const session = new RendererPermissionPromptSession({
    now: () => 100,
    hide: () => {},
    show: () => presentation,
  })
  session.updateTarget(target)
  session.start()
  function emit(kind: string) {
    assert(request, 'test target must still be subscribed')
    request({
      id: 'catalog-permission',
      kind: `permission-${kind}`,
      origin: `${origin}/`,
      payload: { requestingOrigin: origin },
      defaultAction: 'deny',
      respond: async response => { responses.push(response) },
    })
  }
  return { session, emit, complete, reads, writes, responses }
}

test('every permission kind in the popover catalog has a persistence rule', () => {
  assert.deepEqual([...PERMISSION_POPOVER_KINDS].sort(), Object.keys(CONTENT_SETTING_TYPE_BY_KIND).sort())
})

for (const [kind, contentSettingType] of Object.entries(CONTENT_SETTING_TYPE_BY_KIND)) {
  if (!contentSettingType) continue
  test(`an allowed ${kind} prompt is read from and remembered under the ${contentSettingType} content setting`, async t => {
    const f = fixture()
    t.after(() => f.session.stop())
    f.emit(kind)
    await flush()
    assert.deepEqual(f.reads, [[contentSettingType, origin]])
    assert.equal(f.session.getSnapshot()?.kind, kind)
    const opened = f.session.presentAtAnchor('catalog-permission', anchor, { tabId: 7, cellId: 'cell-7' })
    f.complete('allow')
    assert.equal(await opened, true)
    assert.deepEqual(f.writes, [[contentSettingType, `${origin}:443`, 'allow']])
    assert.deepEqual(f.responses, [{ decision: 'grant', persist: true }])
  })
}
