import assert from 'node:assert/strict'
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { resolveRemoteClaudeAuth } from '@main/lib/claude-code/remote-auth.ts'
import { RemoteClaudeSignIn } from '@main/lib/claude-code/remote-sign-in.ts'
import { createCloudAgentsClient } from '@main/lib/cloud-agents/client.ts'
import { createCredentialCloudSync, parseCodexAuthJsonForCloudSync } from '@main/lib/cloud-agents/credential-sync.ts'
import { createPopAssertion, getOrCreatePopKey, type PopKeyStorage } from '@main/lib/cloud-agents/device-pop.ts'
import {
  buildClaudeEgressEnv,
  buildCodexEgressConfig,
  readEgressSessionTokens,
  startLocalCodexEgressProxy,
} from '@main/lib/cloud-agents/egress-env.ts'
import { isCloudVmTarget, parseCloudVmTarget } from '@main/lib/remote-macs/host.ts'
import { createCloudRelayHostTransport, type MinimalWebSocketClient } from '@main/lib/remote-macs/transport.ts'
import {
  encodeKeyEvent,
  encodePointerButton,
  encodeWheelScroll,
  modifierMask,
  normalizedVideoPoint,
} from '@renderer/features/cloud-vm/cloud-vm-input.ts'
import {
  createScopedVmAuthSession,
  hasScopedVmScope,
  isControlActionForbiddenInVm,
  resolveActiveScopedVmClaims,
  verifyScopedVmToken,
} from '@main/lib/workos-auth/scoped-vm-session.ts'
import { buildBrowserWindowOptions, resolveLowGraphicsMode } from '@main/windows/browser-window-options.ts'

function memoryStorage(): PopKeyStorage {
  const map = new Map<string, string>()
  return {
    read: async (s) => map.get(s) ?? null,
    write: async (s, v) => { map.set(s, v) },
    delete: async (s) => { map.delete(s) },
  }
}

describe('Radius Phase 2 & Phase 3 integration', () => {
  it('generates and reuses Device (ES256) and Machine (Ed25519) PoP keys without leaking private material', async () => {
    const storage = memoryStorage()
    const first = await getOrCreatePopKey({ kind: 'device', storage })
    assert.equal(first.created, true)
    assert.match(first.record.subjectId, /^d_[0-9a-f]{32}$/)
    assert.equal('d' in first.record.publicJwk, false)

    const second = await getOrCreatePopKey({ kind: 'device', storage })
    assert.equal(second.created, false)
    assert.equal(second.record.subjectId, first.record.subjectId)

    const machine = await getOrCreatePopKey({ kind: 'machine', subjectId: `m_${'a'.repeat(32)}`, storage })
    assert.equal(machine.record.alg, 'EdDSA')
    const pop = createPopAssertion({
      record: machine.record,
      audience: 'radius-proxy-exchange',
      method: 'POST',
      path: '/v1/proxy-tokens/exchange',
      rawBody: '{}',
    })
    assert.equal(pop.split('.').length, 3)
  })

  it('builds Claude & Codex egress proxy envs and resolves tmpfs cloud tokens in resolveRemoteClaudeAuth', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'radius-egress-'))
    try {
      const tokenPath = join(dir, 'session-tokens.json')
      writeFileSync(
        tokenPath,
        JSON.stringify({
          egressBaseUrl: 'https://egress.radiusbrowser.com',
          proxyToken: 'eyJ.short_lived_proxy.sig',
          proxyTokenExpiresAt: Date.now() + 10 * 60_000,
        }),
      )
      const tokens = readEgressSessionTokens({ RADIUS_VM_TOKENS_FILE: tokenPath })
      assert.equal(tokens?.egressBaseUrl, 'https://egress.radiusbrowser.com')

      const claudeEnv = buildClaudeEgressEnv(tokens!)
      assert.deepEqual(claudeEnv, {
        ANTHROPIC_BASE_URL: 'https://egress.radiusbrowser.com/anthropic',
        CLAUDE_CODE_OAUTH_TOKEN: 'eyJ.short_lived_proxy.sig',
      })

      const codexCfg = buildCodexEgressConfig(tokens!)
      assert.equal(codexCfg.env.RADIUS_CODEX_EGRESS_TOKEN, 'eyJ.short_lived_proxy.sig')
      assert.ok(codexCfg.configArgs.join(' ').includes('https://egress.radiusbrowser.com/codex/backend-api/codex'))

      const resolved = await resolveRemoteClaudeAuth({}, { RADIUS_VM_TOKENS_FILE: tokenPath }, { readKeychain: async () => null })
      assert.deepEqual(resolved, {
        source: 'cloud-egress-proxy',
        env: claudeEnv,
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('parses Codex auth.json and syncs Claude & Codex sign-ins to GCP Control Plane with Device PoP', async () => {
    const fakeJwtPayload = Buffer.from(
      JSON.stringify({
        exp: Math.floor(Date.now() / 1000) + 86400,
        'https://api.openai.com/auth': { chatgpt_account_id: 'acct_42', chatgpt_plan_type: 'pro' },
      }),
    ).toString('base64url')
    const fakeAccess = `eyJ.${fakeJwtPayload}.sig`
    const parsed = parseCodexAuthJsonForCloudSync(
      JSON.stringify({ tokens: { access_token: fakeAccess, refresh_token: 'rt_secret_refresh_123456' } }),
    )
    assert.equal(parsed?.chatgptAccountId, 'acct_42')
    assert.equal(parsed?.chatgptPlanType, 'pro')

    const storage = memoryStorage()
    const seenActions: Array<{ action: string; hasPop: boolean }> = []
    const makeClient = () => createCloudAgentsClient({
      baseUrl: 'https://cloud-agents.radiusbrowser.com',
      getWorkOSAccessToken: async () => 'workos_radius_jwt',
      deviceKeyStorage: storage,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { action: string }
        const headers = (init?.headers ?? {}) as Record<string, string>
        seenActions.push({ action: body.action, hasPop: Boolean(headers['x-radius-pop']) })
        return new Response(
          JSON.stringify({
            version: 1,
            egressBaseUrl: 'https://egress.radiusbrowser.com',
            relayWsUrl: 'wss://relay.radiusbrowser.com',
            devices: [],
            machines: [],
            credentials: [],
            vms: [],
            audit: [],
          }),
          { status: 200 },
        )
      },
    })

    // Both initial bootstrap and subsequent fresh clients attach Device PoP to register-device-key.
    const sync1 = createCredentialCloudSync({ getClient: () => makeClient() })
    await sync1.syncClaudeSignIn({ token: `sk-ant-oat01-${'z'.repeat(64)}`, expiresAt: Date.now() + 86400_000 })
    await sync1.syncCodexSignIn(parsed)
    const sync2 = createCredentialCloudSync({ getClient: () => makeClient() })
    await sync2.syncClaudeSignOut()
    assert.deepEqual(seenActions, [
      { action: 'register-device-key', hasPop: true },
      { action: 'put-credential', hasPop: true },
      { action: 'register-device-key', hasPop: true },
      { action: 'put-credential', hasPop: true },
      { action: 'register-device-key', hasPop: true },
      { action: 'delete-credential', hasPop: true },
    ])

    // Step-up re-auth retries first-device registration automatically when server returns step_up_auth_required.
    let stepUpCalls = 0
    let registerAttempts = 0
    const stepUpSync = createCredentialCloudSync({
      getClient: () => createCloudAgentsClient({
        baseUrl: 'https://cloud-agents.radiusbrowser.com',
        getWorkOSAccessToken: async () => (stepUpCalls > 0 ? 'fresh_workos_jwt' : 'stale_workos_jwt'),
        onStepUpAuthRequired: async () => {
          stepUpCalls += 1
          return true
        },
        deviceKeyStorage: memoryStorage(),
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as { action: string }
          if (body.action === 'register-device-key') {
            registerAttempts += 1
            if (registerAttempts === 1) {
              return new Response(JSON.stringify({ error: 'step_up_auth_required' }), { status: 401 })
            }
          }
          return new Response(
            JSON.stringify({
              version: 1,
              egressBaseUrl: 'https://egress.radiusbrowser.com',
              relayWsUrl: 'wss://relay.radiusbrowser.com',
              devices: [],
              machines: [],
              credentials: [],
              vms: [],
              audit: [],
            }),
            { status: 200 },
          )
        },
      }),
    })
    assert.equal(await stepUpSync.syncClaudeSignIn({ token: `sk-ant-oat01-${'y'.repeat(64)}`, expiresAt: Date.now() + 86400_000 }), true)
    assert.equal(stepUpCalls, 1)
    assert.equal(registerAttempts, 2)
  })

  it('verifies KMS-signed Scoped VM Tokens offline for Tier 0/1/2 and blocks all control-plane actions', async () => {
    const now = Date.UTC(2026, 10, 27, 12, 0, 0)
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const pubJwk = { ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: 'kms_k1', alg: 'ES256', use: 'sig' }
    const jwksJson = JSON.stringify({ keys: [pubJwk] })
    const signEs256 = (payload: Record<string, unknown>) => {
      const h = Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid: 'kms_k1' })).toString('base64url')
      const p = Buffer.from(JSON.stringify({ ...payload, iss: 'https://cloud-agents.radiusbrowser.com' })).toString('base64url')
      const sig = cryptoSign('sha256', Buffer.from(`${h}.${p}`), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')
      return `${h}.${p}.${sig}`
    }
    const vmId = `vm_${'b'.repeat(24)}`

    const token = signEs256({
      aud: 'radius-vm-runtime',
      sub: 'user_alice',
      jti: 'jti_1',
      vm_id: vmId,
      tier: 'agent_only',
      scopes: ['vm:onboarding_bypass', 'egress:claude', 'egress:codex', 'relay:session'],
      iat: Math.floor(now / 1000),
      exp: Math.floor(now / 1000) + 900,
    })

    const claims = verifyScopedVmToken(token, jwksJson, 'https://cloud-agents.radiusbrowser.com', now)
    assert.equal(claims.vm_id, vmId)
    assert.equal(hasScopedVmScope(claims, 'vm:onboarding_bypass'), true)
    assert.equal(hasScopedVmScope(claims, 'identity:full_data'), false)

    const resolved = resolveActiveScopedVmClaims({
      env: { RADIUS_CLOUD_VM_TOKEN: token, RADIUS_CLOUD_VM_JWKS_JSON: jwksJson },
      now: () => now,
    })
    assert.equal(resolved?.vm_id, vmId)
    const session = createScopedVmAuthSession(resolved!)
    assert.equal(session.authenticated, true)
    assert.equal(session.user?.id, `vm:${vmId}`)

    assert.equal(isControlActionForbiddenInVm('put-credential'), true)
    assert.equal(isControlActionForbiddenInVm('enroll-machine'), true)
    assert.equal(isControlActionForbiddenInVm('create-vm'), true)

    const proxyToken = signEs256({
      aud: 'radius-egress-gateway',
      sub: 'user_alice',
      jti: 'jti_2',
      vm_id: vmId,
      tier: 'full',
      scopes: ['vm:onboarding_bypass'],
      iat: Math.floor(now / 1000),
      exp: Math.floor(now / 1000) + 900,
    })
    assert.throws(() => verifyScopedVmToken(proxyToken, jwksJson, 'https://cloud-agents.radiusbrowser.com', now), /audience/)
  })

  it('enables opaque low-graphics window options without vibrancy while preserving hiddenInset chrome', (t) => {
    // Translucent chrome is macOS-only; every other platform is always opaque.
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' })
    t.after(() => Object.defineProperty(process, 'platform', platform))
    const prevLow = process.env.RADIUS_LOW_GRAPHICS
    const prevDebug = process.env.RADIUS_DISABLE_WINDOW_EFFECTS_FOR_RESIZE_DEBUG
    try {
      process.env.RADIUS_LOW_GRAPHICS = '0'
      process.env.RADIUS_DISABLE_WINDOW_EFFECTS_FOR_RESIZE_DEBUG = '0'
      assert.equal(resolveLowGraphicsMode(), false)
      const standard = buildBrowserWindowOptions(undefined, '/preload/host.js', '/preload/content.js')
      assert.equal(standard.transparent, true)
      assert.equal(standard.vibrancy, 'under-window')
      assert.equal(standard.titleBarStyle, 'hiddenInset')

      process.env.RADIUS_LOW_GRAPHICS = '1'
      assert.equal(resolveLowGraphicsMode(), true)
      const lowGfx = buildBrowserWindowOptions(undefined, '/preload/host.js', '/preload/content.js')
      assert.equal(lowGfx.transparent, false)
      assert.equal(lowGfx.backgroundColor, '#f6f6f8')
      assert.equal(lowGfx.vibrancy, undefined)
      assert.equal(lowGfx.titleBarStyle, 'hiddenInset')
      assert.deepEqual(lowGfx.trafficLightPosition, { x: 16, y: 13 })
    } finally {
      if (prevLow === undefined) delete process.env.RADIUS_LOW_GRAPHICS
      else process.env.RADIUS_LOW_GRAPHICS = prevLow
      if (prevDebug === undefined) delete process.env.RADIUS_DISABLE_WINDOW_EFFECTS_FOR_RESIZE_DEBUG
      else process.env.RADIUS_DISABLE_WINDOW_EFFECTS_FOR_RESIZE_DEBUG = prevDebug
    }
  })

  it('wakes stopped cloud VM and relays exec + WebRTC signaling over unified RemoteHostTransport', async () => {
    const woke: string[] = []
    const bus = new EventEmitter()
    const fakeWs: MinimalWebSocketClient = {
      send(raw) {
        const msg = JSON.parse(raw) as { type: string; requestId?: string; sessionId?: string; vmId: string }
        if (msg.type === 'rpc.request') {
          queueMicrotask(() => {
            bus.emit('msg', JSON.stringify({ type: 'rpc.response', requestId: msg.requestId, vmId: msg.vmId, ok: true }))
            bus.emit('msg', JSON.stringify({ type: 'stream.chunk', requestId: msg.requestId, vmId: msg.vmId, stream: 'stdout', data: 'ok\n' }))
            bus.emit('msg', JSON.stringify({ type: 'stream.chunk', requestId: msg.requestId, vmId: msg.vmId, stream: 'exit', data: '', exitCode: 0 }))
          })
        } else if (msg.type === 'webrtc.offer') {
          queueMicrotask(() => {
            bus.emit('msg', JSON.stringify({ type: 'webrtc.answer', sessionId: msg.sessionId, vmId: msg.vmId, sdp: 'v=0\r\nanswer' }))
          })
        }
      },
      close() { bus.emit('close') },
      onOpen(h) { queueMicrotask(h) },
      onMessage(h) { bus.on('msg', h) },
      onClose(h) { bus.on('close', h) },
      onError() {},
    }

    const transport = createCloudRelayHostTransport({
      vmId: `vm_${'c'.repeat(24)}`,
      name: 'cloud-mac-1',
      relayWsUrl: 'wss://relay.radiusbrowser.com',
      getWorkOSAccessToken: async () => 'workos_token',
      controlPlaneClient: {
        wakeCloudVm: async (vmId) => {
          woke.push(vmId)
          return { version: 1, egressBaseUrl: '', relayWsUrl: '', devices: [], machines: [], credentials: [], vms: [], audit: [] }
        },
      },
      connectWebSocket: () => fakeWs,
    })

    const result = await transport.exec('uname', ['-a'])
    assert.deepEqual(woke, [`vm_${'c'.repeat(24)}`])
    assert.deepEqual(result, { exitCode: 0, stdout: 'ok\n', stderr: '' })

    const rtc = await transport.openWebRtcSignaling!()
    const answer = await rtc.sendOffer('v=0\r\noffer')
    assert.equal(answer.sdp, 'v=0\r\nanswer')
    rtc.close()
    transport.close()
  })

  it('serializes concurrent first-time PoP key creation, rotates Codex proxy tokens live, and rolls back canceled Claude cloud sync', async () => {
    // 1. Concurrent getOrCreatePopKey calls on empty storage produce ONE shared key (#44).
    const delayedMap = new Map<string, string>()
    let writes = 0
    const slowStorage: PopKeyStorage = {
      read: async (s) => {
        await new Promise((r) => setTimeout(r, 15))
        return delayedMap.get(s) ?? null
      },
      write: async (s, v) => {
        writes += 1
        await new Promise((r) => setTimeout(r, 15))
        delayedMap.set(s, v)
      },
      delete: async (s) => { delayedMap.delete(s) },
    }
    const [k1, k2] = await Promise.all([
      getOrCreatePopKey({ kind: 'device', storage: slowStorage }),
      getOrCreatePopKey({ kind: 'device', storage: slowStorage }),
    ])
    assert.equal(writes, 1)
    assert.equal(k1.record.subjectId, k2.record.subjectId)
    assert.equal(k1.created, true)
    assert.equal(k2.created, false)

    // 2. Local loopback Codex egress proxy picks up rotated tokens from session-tokens.json without restarting (#43).
    const dir = mkdtempSync(join(tmpdir(), 'radius-codex-proxy-'))
    const tokenPath = join(dir, 'session-tokens.json')
    writeFileSync(tokenPath, JSON.stringify({
      egressBaseUrl: 'https://egress.radiusbrowser.com',
      proxyToken: 'proxy_tok_v1',
      proxyTokenExpiresAt: Date.now() + 10 * 60_000,
    }))
    const seenAuthHeaders: string[] = []
    const proxy = await startLocalCodexEgressProxy(
      { RADIUS_VM_TOKENS_FILE: tokenPath },
      {
        fetchImpl: async (_url, init) => {
          const headers = (init?.headers ?? {}) as Record<string, string>
          seenAuthHeaders.push(headers.authorization ?? '')
          return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
        },
      },
    )
    assert.ok(proxy)
    try {
      const localSecret = proxy.env.RADIUS_CODEX_EGRESS_TOKEN!
      const badRes = await fetch(`${proxy.baseUrl}/responses`, { method: 'POST', headers: { authorization: 'Bearer wrong' }, body: '{}' })
      assert.equal(badRes.status, 401)

      const res1 = await fetch(`${proxy.baseUrl}/responses`, { method: 'POST', headers: { authorization: `Bearer ${localSecret}` }, body: '{}' })
      assert.equal(res1.status, 200)

      // Rotate token on disk while proxy stays running
      writeFileSync(tokenPath, JSON.stringify({
        egressBaseUrl: 'https://egress.radiusbrowser.com',
        proxyToken: 'proxy_tok_v2',
        proxyTokenExpiresAt: Date.now() + 15 * 60_000,
      }))
      const res2 = await fetch(`${proxy.baseUrl}/responses`, { method: 'POST', headers: { authorization: `Bearer ${localSecret}` }, body: '{}' })
      assert.equal(res2.status, 200)
      assert.deepEqual(seenAuthHeaders, ['Bearer proxy_tok_v1', 'Bearer proxy_tok_v2'])
    } finally {
      await proxy.close()
      rmSync(dir, { recursive: true, force: true })
    }

    // 3. Canceling RemoteClaudeSignIn during cloud sync rolls back Keychain and returns canceled (#45),
    //    while canceling a replacement sign-in before upload finishes preserves existing cloud sign-in (#48).
    let storedKeychain: string | null = null
    let cloudSignedOut = false
    const claudeSignIn = new RemoteClaudeSignIn({
      requestToken: async () => ({ token: `sk-ant-oat01-${'q'.repeat(64)}`, expiresAt: Date.now() + 86400_000 }),
      readKeychain: async () => storedKeychain,
      writeKeychain: async (_s, v) => { storedKeychain = v },
      deleteKeychain: async () => { storedKeychain = null },
      onSignedIn: async (_minted, signal) => {
        claudeSignIn.cancel()
        assert.equal(signal.aborted, true)
      },
      onSignedOut: async () => { cloudSignedOut = true },
    })
    const cancelOutcome = await claudeSignIn.signIn()
    assert.equal(cancelOutcome.ok, false)
    assert.equal(cancelOutcome.canceled, true)
    assert.equal(storedKeychain, null)
    assert.equal(cloudSignedOut, true)

    // Replacement sign-in aborted before cloud upload completes must NOT call onSignedOut (#48).
    const existingStored = JSON.stringify({ token: `sk-ant-oat01-${'p'.repeat(64)}`, expiresAt: Date.now() + 86400_000 })
    storedKeychain = existingStored
    let replacementSignedOut = false
    const replaceSignIn = new RemoteClaudeSignIn({
      requestToken: async () => ({ token: `sk-ant-oat01-${'r'.repeat(64)}`, expiresAt: Date.now() + 86400_000 }),
      readKeychain: async () => storedKeychain,
      writeKeychain: async (_s, v) => { storedKeychain = v },
      deleteKeychain: async () => { storedKeychain = null },
      onSignedIn: async () => {
        replaceSignIn.cancel()
        throw new Error('aborted')
      },
      onSignedOut: async () => { replacementSignedOut = true },
    })
    const replaceCancel = await replaceSignIn.signIn()
    assert.equal(replaceCancel.ok, false)
    assert.equal(replaceCancel.canceled, true)
    assert.equal(storedKeychain, existingStored)
    assert.equal(replacementSignedOut, false)
  })

  it('encodes Cloud VM WebRTC input accurately (letterbox mapping + modifiers) and parses cloud:<vmId> targets', async () => {
    assert.equal(isCloudVmTarget('cloud:vm_0123456789abcdef01234567'), true)
    assert.equal(parseCloudVmTarget('cloud:vm_0123456789abcdef01234567'), 'vm_0123456789abcdef01234567')
    assert.equal(parseCloudVmTarget('cloud:invalid'), null)
    assert.equal(isCloudVmTarget('amika:rig1'), false)

    // 1280x800 (1.6 aspect) inside a 1000x500 (2.0 aspect) pillarboxed container:
    // rendered video is 800x500 centered at left=100..900.
    const pt = normalizedVideoPoint(500, 250, { left: 0, top: 0, width: 1000, height: 500 }, 1280, 800)
    assert.deepEqual(pt, { x: 0.5, y: 0.5 })
    const leftEdge = normalizedVideoPoint(100, 0, { left: 0, top: 0, width: 1000, height: 500 }, 1280, 800)
    assert.deepEqual(leftEdge, { x: 0, y: 0 })

    assert.equal(modifierMask({ metaKey: true }), 1)
    assert.equal(modifierMask({ ctrlKey: true }), 2)
    assert.equal(modifierMask({ altKey: true }), 4)
    assert.equal(modifierMask({ shiftKey: true }), 8)
    assert.equal(modifierMask({ shiftKey: true, metaKey: true }), 9)
    assert.deepEqual(encodePointerButton(0.25, 0.75, 0, true, 1), { t: 'b', x: 0.25, y: 0.75, b: 0, d: 1, mods: 1 })
    assert.deepEqual(encodeWheelScroll(12.4, -40.6, 0), { t: 's', x: 12, y: -41, mods: 0 })
    assert.deepEqual(encodeKeyEvent('KeyA', true, 1), { t: 'k', c: 'KeyA', d: 1, mods: 1 })

    const { encodeSpotlightShortcut } = await import('@renderer/features/cloud-vm/cloud-vm-input.ts')
    assert.deepEqual(encodeSpotlightShortcut(), [
      { t: 'k', c: 'AltLeft', d: 0, mods: 0 },
      { t: 'k', c: 'AltRight', d: 0, mods: 0 },
      { t: 'k', c: 'MetaLeft', d: 1, mods: 1 },
      { t: 'k', c: 'Space', d: 1, mods: 1 },
      { t: 'k', c: 'Space', d: 0, mods: 1 },
      { t: 'k', c: 'MetaLeft', d: 0, mods: 0 },
    ])

    // Pinned Cloud KMS HSM verifiers reject forged tokens when RADIUS_CLOUD_VM_JWKS_JSON is unset.
    const { resolveActiveScopedVmClaims } = await import('@main/lib/workos-auth/scoped-vm-session.ts')
    const forgedKey = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const forgedHdr = Buffer.from(JSON.stringify({ alg: 'ES256', kid: 'UEOY6G90FXW82Lbf7V18MBbQV3tX6XfnsmnIMbFH-G4' })).toString('base64url')
    const forgedPay = Buffer.from(JSON.stringify({
      iss: 'https://cloud-agents.radiusbrowser.com',
      aud: 'radius-vm-runtime',
      sub: 'user_attacker',
      jti: 'jti_forged',
      vm_id: 'vm_aaaaaaaaaaaaaaaaaaaaaaaa',
      tier: 'agent_only',
      scopes: ['vm:onboarding_bypass'],
      iat: Math.floor(Date.now() / 1000) - 5,
      exp: Math.floor(Date.now() / 1000) + 600,
    })).toString('base64url')
    const forgedSig = cryptoSign('sha256', Buffer.from(`${forgedHdr}.${forgedPay}`), { key: forgedKey.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')
    assert.equal(
      resolveActiveScopedVmClaims({
        env: { RADIUS_CLOUD_VM_TOKEN: `${forgedHdr}.${forgedPay}.${forgedSig}`, RADIUS_VM_TOKENS_FILE: '/nonexistent/tokens.json' },
      }),
      null,
    )

    // Auto-discovered token file guard rejects symlinks and world/group-accessible files/dirs.
    const { isTrustedAutoDiscoveredTokenFile } = await import('@main/lib/cloud-agents/egress-env.ts')
    const { chmodSync, symlinkSync } = await import('node:fs')
    const guardDir = mkdtempSync(join(tmpdir(), 'radius-vm-guard-'))
    try {
      const tokenPath = join(guardDir, 'session-tokens.json')
      writeFileSync(tokenPath, '{}', { mode: 0o600 })
      chmodSync(guardDir, 0o700)
      assert.equal(isTrustedAutoDiscoveredTokenFile(tokenPath, false), true)
      chmodSync(tokenPath, 0o644)
      assert.equal(isTrustedAutoDiscoveredTokenFile(tokenPath, false), false)
      chmodSync(tokenPath, 0o600)
      chmodSync(guardDir, 0o755)
      assert.equal(isTrustedAutoDiscoveredTokenFile(tokenPath, false), false)
      chmodSync(guardDir, 0o700)
      const linkPath = join(guardDir, 'link.json')
      symlinkSync(tokenPath, linkPath)
      assert.equal(isTrustedAutoDiscoveredTokenFile(linkPath, false), false)
    } finally {
      rmSync(guardDir, { recursive: true, force: true })
    }
  })

  it('sends launch_radius RPC and rejects pending WebRTC offers on timeout or disconnect', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const handlers: { onMsg?: (data: string) => void; onClose?: () => void } = {}
    const sentMethods: string[] = []
    const transport = createCloudRelayHostTransport({
      vmId: 'vm_test_launch_1234',
      name: 'Cloud Mac',
      relayWsUrl: 'wss://relay.radiusbrowser.com',
      getWorkOSAccessToken: async () => 'tok_test',
      connectWebSocket: () => ({
        send(raw) {
          const parsed = JSON.parse(raw) as { type: string; method?: string; requestId?: string; vmId?: string }
          if (parsed.type === 'rpc.request' && parsed.method) {
            sentMethods.push(parsed.method)
            handlers.onMsg?.(JSON.stringify({
              type: 'rpc.response',
              requestId: parsed.requestId,
              vmId: parsed.vmId,
              ok: true,
              result: { pid: 1234 },
            }))
          }
        },
        close() { handlers.onClose?.() },
        onOpen(h) { queueMicrotask(h) },
        onMessage(h) { handlers.onMsg = h },
        onClose(h) { handlers.onClose = h },
        onError() {},
      }),
    })

    assert.equal(await transport.launchRadius?.(), true)
    assert.deepEqual(sentMethods, ['launch_radius'])

    const rtc1 = await transport.openWebRtcSignaling!()
    const timedOut = assert.rejects(rtc1.sendOffer('v=0\r\n', 40), /Timed out waiting for Cloud VM WebRTC answer/)
    t.mock.timers.tick(40)
    await timedOut
    rtc1.close()

    const rtc2 = await transport.openWebRtcSignaling!()
    const offerPromise = rtc2.sendOffer('v=0\r\n', 5_000)
    handlers.onClose?.()
    await assert.rejects(offerPromise, /Cloud Relay disconnected/)
    transport.close()
  })

  it('backfills an existing local Radius Remote Claude Code keychain token atomically and lets signOut win any race', async () => {
    const { backfillRemoteClaudeCredentialIfMissing } = await import('@main/lib/cloud-agents/credential-sync.ts')
    const uploaded: Array<{ accessToken: string; expiresAt: number; ifMissing?: boolean; expectedAuditId?: number; localSavedAt?: number }> = []
    const nowMs = 1_796_000_000_000

    // 1. Backfills valid stored token with ifMissing: true, observed expectedAuditId, and savedAt
    const outcome1 = await backfillRemoteClaudeCredentialIfMissing({
      client: {
        status: async () => ({
          version: 1,
          egressBaseUrl: '',
          relayWsUrl: '',
          devices: [],
          machines: [],
          credentials: [],
          vms: [],
          audit: [{ id: 42, at: nowMs - 5_000, kind: 'credential.deleted', actorType: 'user', actorId: null, provider: 'claude', sourceIp: null, workosSid: null }],
        }),
        putClaudeCredential: async (input) => {
          uploaded.push({
            accessToken: input.accessToken,
            expiresAt: input.expiresAt,
            ifMissing: input.ifMissing,
            expectedAuditId: input.expectedAuditId,
            localSavedAt: input.localSavedAt,
          })
          return { version: 1, egressBaseUrl: '', relayWsUrl: '', devices: [], machines: [], credentials: [], vms: [], audit: [] }
        },
      },
      readKeychain: async () => JSON.stringify({ token: 'sk-ant-oat01-existing', expiresAt: nowMs + 86_400_000, savedAt: nowMs - 1_000 }),
      now: () => nowMs,
    })
    assert.equal(outcome1, 'backfilled')
    assert.deepEqual(uploaded, [{ accessToken: 'sk-ant-oat01-existing', expiresAt: nowMs + 86_400_000, ifMissing: true, expectedAuditId: 42, localSavedAt: nowMs - 1_000 }])

    // 2. Always queries live status() and skips upload when Cloud Agents already holds an active claude credential
    uploaded.length = 0
    let keychainReads = 0
    const outcome2 = await backfillRemoteClaudeCredentialIfMissing({
      client: {
        status: async () => ({
          version: 1,
          egressBaseUrl: '',
          relayWsUrl: '',
          devices: [],
          machines: [],
          credentials: [{
            provider: 'claude',
            credentialKind: 'claude_setup_token',
            state: 'active',
            scope: 'user:inference',
            expiresAt: nowMs + 86_400_000,
            accountEmail: null,
            providerAccountId: null,
            chatgptPlanType: null,
            version: 1,
            createdAt: nowMs,
            updatedAt: nowMs,
            lastUsedAt: null,
          }],
          vms: [],
          audit: [],
        }),
        putClaudeCredential: async () => { throw new Error('should not upload') },
      },
      readKeychain: async () => { keychainReads += 1; return null },
      now: () => nowMs,
    })
    assert.equal(outcome2, 'already-present')
    assert.equal(keychainReads, 0)

    // 3. Rejects expired local keychain token without uploading
    const outcome3 = await backfillRemoteClaudeCredentialIfMissing({
      client: {
        status: async () => ({ version: 1, egressBaseUrl: '', relayWsUrl: '', devices: [], machines: [], credentials: [], vms: [], audit: [] }),
        putClaudeCredential: async () => { throw new Error('should not upload expired') },
      },
      readKeychain: async () => JSON.stringify({ token: 'sk-ant-oat01-expired', expiresAt: nowMs - 1 }),
      now: () => nowMs,
    })
    assert.equal(outcome3, 'expired-local')

    // 4. RemoteClaudeSignIn.signOut() aborts an in-flight backfill and deletes cloud credentials AFTER backfill settles
    const events: string[] = []
    let releaseUpload!: () => void
    let uploadStarted!: () => void
    const uploadStartedPromise = new Promise<void>((r) => { uploadStarted = r })
    let localStored: string | null = JSON.stringify({ token: 'sk-ant-oat01-existing', expiresAt: nowMs + 86_400_000 })

    const signIn = new RemoteClaudeSignIn({
      requestToken: async () => { throw new Error('unused') },
      readKeychain: async () => localStored,
      writeKeychain: async (_s, v) => { localStored = v },
      deleteKeychain: async () => { events.push('delete-keychain'); localStored = null },
      onSignedOut: async () => { events.push('cloud-sign-out') },
      now: () => nowMs,
    })

    const backfillPromise = signIn.runExclusiveCredentialSync(async (signal) => {
      return await backfillRemoteClaudeCredentialIfMissing({
        signal,
        readKeychain: async () => localStored,
        now: () => nowMs,
        client: {
          status: async () => ({ version: 1, egressBaseUrl: '', relayWsUrl: '', devices: [], machines: [], credentials: [], vms: [], audit: [] }),
          putClaudeCredential: async (_input, opts) => {
            events.push('backfill-upload-start')
            uploadStarted()
            await new Promise<void>((resolve) => {
              releaseUpload = resolve
              opts?.signal?.addEventListener('abort', () => {
                events.push('backfill-upload-aborted')
                resolve()
              }, { once: true })
            })
            return { version: 1, egressBaseUrl: '', relayWsUrl: '', devices: [], machines: [], credentials: [], vms: [], audit: [] }
          },
        },
      })
    })

    await uploadStartedPromise
    const signOutPromise = signIn.signOut()
    await Promise.all([backfillPromise, signOutPromise])
    releaseUpload?.()
    assert.deepEqual(events, [
      'backfill-upload-start',
      'backfill-upload-aborted',
      'delete-keychain',
      'cloud-sign-out',
    ])
  })
})
