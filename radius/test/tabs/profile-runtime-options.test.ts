import assert from 'node:assert/strict'
import test from 'node:test'

import { contentViewRuntimeProfileOptions } from '../../src/renderer/features/tabs/runtime/content-view-runtime-profile-options.ts'

test('a profile gives the tab runtime its partition and off-the-record mode', () => {
  assert.deepEqual(contentViewRuntimeProfileOptions({
    id: 'p2', partition: 'p2-off-the-record', offTheRecord: true, allowChromeHistory: false,
  }), {
    partition: 'p2-off-the-record',
    profileId: 'p2',
    enabled: true,
    offTheRecord: true,
    allowChromeHistory: false,
    allowChromeSettings: true,
    allowChromeWebUI: true,
  })
  const persistent = contentViewRuntimeProfileOptions({ id: 'p1', partition: 'persist:p1' })
  assert.equal(persistent.partition, 'persist:p1')
  assert.equal(persistent.offTheRecord, false)
})

test('no profile yet leaves the runtime disabled and without a partition', () => {
  const options = contentViewRuntimeProfileOptions(null)
  assert.equal(options.enabled, false)
  assert.equal(options.partition, undefined)
  assert.equal(options.offTheRecord, false)
})
