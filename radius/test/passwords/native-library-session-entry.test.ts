import assert from 'node:assert/strict'
import test from 'node:test'
import {
  openNativeLibrarySessionEntry,
  type NativeLibrarySessionEntryApi,
} from '../../src/main/features/passwords/native-library-session-entry'

const snapshot = (state = 'locked') => ({ mode: 'testing-only', productionReady: false, session: { state } })

function attempt(state: unknown, showResult: unknown = true) {
  const calls: string[] = []
  const engine = {
    getCredentialLibraryState() { assert.equal(this, engine); calls.push('state'); return state },
    showCredentialLibrary() { assert.equal(this, engine); calls.push('show'); return showResult },
  } as NativeLibrarySessionEntryApi
  const result = openNativeLibrarySessionEntry(engine)
  // Mirrors the router's explicit handled guard: opened=false is NOT fallback.
  if (!result.handled) calls.push('legacyOpen')
  return { result, calls }
}

test('locked session opens the native window without changing authentication', () => {
  const state = Object.freeze({ ...snapshot(), session: Object.freeze({ state: 'locked' }) })
  assert.deepEqual(attempt(state), { result: { handled: true, opened: true }, calls: ['state', 'show'] })
  assert.equal(state.session.state, 'locked')
})

test('unlocked session opens without an additional authorization request', () => {
  assert.deepEqual(attempt(snapshot('unlocked')), { result: { handled: true, opened: true }, calls: ['state', 'show'] })
})

test('authenticating, ended and unavailable sessions still delegate presentation to native', () => {
  for (const state of ['authenticating', 'ended', 'unavailable']) {
    assert.deepEqual(attempt(snapshot(state)), { result: { handled: true, opened: true }, calls: ['state', 'show'] })
  }
})

test('absent API or session preserves legacy opening without probing the native window', () => {
  assert.deepEqual(openNativeLibrarySessionEntry({}), { handled: false, opened: false })
  for (const state of [{}, { mode: 'disabled' }, { mode: 'testing-only', productionReady: false }]) {
    assert.deepEqual(attempt(state), { result: { handled: false, opened: false }, calls: ['state', 'legacyOpen'] })
  }
  assert.deepEqual(openNativeLibrarySessionEntry({
    getCredentialLibraryState: () => ({}),
    get showCredentialLibrary(): never { return assert.fail('Must not inspect the native opener without a session') },
  }), { handled: false, opened: false })
})

test('malformed session claims fail closed, including undefined and coercible states', () => {
  for (const session of [undefined, null, false, [], 'locked', {}, { state: 'unknown' },
    { state: { toString(): never { assert.fail('Must not coerce session state') } } }]) {
    assert.deepEqual(attempt({ ...snapshot(), session }), {
      result: { handled: true, opened: false, reason: 'invalid-session' }, calls: ['state'],
    })
  }
})

test('session rejects unknown modes and requires productionReady false', () => {
  for (const patch of [{ mode: undefined }, { mode: 'disabled' }, { mode: 'production' },
    { productionReady: undefined }, { productionReady: true }, { productionReady: 'false' }, { productionReady: 0 }]) {
    assert.deepEqual(attempt({ ...snapshot(), ...patch }), {
      result: { handled: true, opened: false, reason: 'invalid-session' }, calls: ['state'],
    })
  }
})

test('private native manager routes without legacy fallback or JS authentication', () => {
  for (const mode of ['private-vault-review', 'private-vault-acceptance']) {
    assert.deepEqual(attempt({ ...snapshot(), mode }), {
      result: { handled: true, opened: true }, calls: ['state', 'show'],
    })
    assert.deepEqual(attempt({ ...snapshot(), mode }, false), {
      result: { handled: true, opened: false, reason: 'native-open-failed' }, calls: ['state', 'show'],
    })
  }
})

test('malformed native state or state method cannot silently select legacy storage', () => {
  for (const state of [undefined, null, false, [], 'testing-only']) {
    assert.deepEqual(attempt(state), {
      result: { handled: true, opened: false, reason: 'invalid-state' }, calls: ['state'],
    })
  }
  assert.deepEqual(openNativeLibrarySessionEntry({ getCredentialLibraryState: null } as unknown as NativeLibrarySessionEntryApi),
    { handled: true, opened: false, reason: 'invalid-state' })
})

test('missing or malformed native opener and non-true results fail closed', () => {
  for (const showCredentialLibrary of [undefined, null, true]) {
    assert.deepEqual(openNativeLibrarySessionEntry({
      getCredentialLibraryState: () => snapshot(), showCredentialLibrary,
    } as unknown as NativeLibrarySessionEntryApi),
    { handled: true, opened: false, reason: 'native-window-unavailable' })
  }
  for (const result of [false, null, 'true', 1, { opened: true }]) {
    assert.deepEqual(attempt(snapshot(), result), {
      result: { handled: true, opened: false, reason: 'native-open-failed' }, calls: ['state', 'show'],
    })
  }
})

test('native exceptions are redacted and never authorize legacy fallback', () => {
  for (const stage of ['state', 'session', 'show']) {
    const calls: string[] = []
    const result = openNativeLibrarySessionEntry({
      getCredentialLibraryState() {
        calls.push('state')
        if (stage === 'state') throw new Error('SYNTHETIC_SECRET')
        if (stage === 'session') return { get session() { throw new Error('SYNTHETIC_SECRET') } }
        return snapshot()
      },
      showCredentialLibrary() { calls.push('show'); throw new Error('SYNTHETIC_SECRET') },
    })
    if (!result.handled) calls.push('legacyOpen')
    assert.deepEqual(result, { handled: true, opened: false, reason: 'native-exception' })
    assert.deepEqual(calls, stage === 'show' ? ['state', 'show'] : ['state'])
    assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_SECRET/)
  }
})

test('entry reads only routing state, never credentials, metadata, or authorization APIs', () => {
  const only = (target: object, allowed: string[]) => new Proxy(target, {
    get(object, key, receiver) {
      assert.ok(typeof key === 'string' && allowed.includes(key), `Unexpected read: ${String(key)}`)
      return Reflect.get(object, key, receiver)
    },
    set(): never { assert.fail('No JS state mutations allowed') },
  })
  const state = only({ ...snapshot(), session: only({ state: 'locked' }, ['state']) }, ['mode', 'productionReady', 'session'])
  let stateCalls = 0
  let showCalls = 0
  const engine = only({
    getCredentialLibraryState: () => { stateCalls++; return state },
    showCredentialLibrary: () => { showCalls++; return true },
  }, ['getCredentialLibraryState', 'showCredentialLibrary']) as NativeLibrarySessionEntryApi
  assert.deepEqual(openNativeLibrarySessionEntry(engine), { handled: true, opened: true })
  assert.equal(stateCalls, 1)
  assert.equal(showCalls, 1)
})
