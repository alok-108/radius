import assert from 'node:assert/strict'
import test from 'node:test'
import { captureTearOutContentSnapshot } from '../../src/main/features/tabs/tab-tearout-snapshot'
import { rampartPreviewPolicy, updateRampartPreviewPolicy } from '../../src/main/features/rampart/preview-policy-state'

function fixture() {
  let calls = 0
  let destroyed = false
  const contents = { id: 72, isDestroyed: () => destroyed, capturePage: async () => {
    calls += 1
    return { isEmpty: () => false, toPNG: () => Buffer.from('page') }
  } }
  let tabs = [{ webContents: contents }]
  const owner = { isDestroyed: () => false, getBrowserTabs: () => tabs }
  return { contents, owner, calls: () => calls, destroy: () => { destroyed = true },
    detach: () => { tabs = [] } }
}

test('pane/tear-out captures respect privacy before and during an async readback', async () => {
  const generation = rampartPreviewPolicy().generation
  const f = fixture()
  try {
    updateRampartPreviewPolicy({enabled:true,generation:generation+1})
    assert.equal(await captureTearOutContentSnapshot(f.owner,{tabId:1,webContentsId:72}),undefined)
    assert.equal(f.calls(),0)
    updateRampartPreviewPolicy({enabled:false,generation:generation+2})
    const pending = captureTearOutContentSnapshot(f.owner,{tabId:1,webContentsId:72})
    updateRampartPreviewPolicy({enabled:true,generation:generation+3})
    assert.equal(await pending,undefined)
  } finally {
    updateRampartPreviewPolicy({enabled:false,generation:generation+4})
  }
})

test('pane thumbnail encodes a bounded Retina-sized image instead of a full-page PNG', async () => {
  let width = 0
  const contents = { id: 72, isDestroyed: () => false, capturePage: async () => ({
    isEmpty: () => false,
    toPNG: () => { throw Error('full-sized PNG must not be encoded') },
    resize: (options: { width: number }) => {
      width = options.width
      return {isEmpty: () => false, toPNG: () => Buffer.from('small')}
    },
  }) }
  const owner = { isDestroyed: () => false, getBrowserTab: () => ({webContents: contents}) }
  assert.equal(await captureTearOutContentSnapshot(owner,{tabId:1,webContentsId:72},420),
    'data:image/png;base64,c21hbGw=')
  assert.equal(width,420)
})

test('captures the requested owned WebContents, not the active tab or a numeric alias', async () => {
  const f = fixture()
  const other = { ...f.contents, id: 10, capturePage: async () => { throw Error('wrong tab') } }
  const owner = { ...f.owner, getBrowserTab: () => ({ webContents: other }) }
  assert.equal(await captureTearOutContentSnapshot(owner, { tabId: 10, webContentsId: 72 }),
    'data:image/png;base64,cGFnZQ==')
  assert.equal(f.calls(), 1)
})

test('captures owned split/surface tabs without using a process-global lookup', async () => {
  const f = fixture()
  const owner = { isDestroyed: () => false, getBrowserSurfaceTabs: () => [{ webContents: f.contents }] }
  assert.ok(await captureTearOutContentSnapshot(owner, { tabId: 19, webContentsId: 72 }))
  assert.equal(await captureTearOutContentSnapshot(owner, { tabId: 72, webContentsId: 19 }), undefined)
})

test('does not capture unknown, closed or invalid tab identities', async () => {
  const f = fixture()
  for (const webContentsId of [NaN, Infinity, -1, 0, 1.5, 700]) {
    assert.equal(await captureTearOutContentSnapshot(f.owner, { tabId: 1, webContentsId }), undefined)
  }
  f.destroy()
  assert.equal(await captureTearOutContentSnapshot(f.owner, { tabId: 1, webContentsId: 72 }), undefined)
  assert.equal(f.calls(), 0)
})

test('drops a capture that completes after the tab transfers out', async () => {
  const f = fixture()
  const pending = captureTearOutContentSnapshot(f.owner, { tabId: 1, webContentsId: 72 })
  f.detach()
  assert.equal(await pending, undefined)
})

test('failed and empty captures preserve the native placeholder', async () => {
  const f = fixture()
  f.contents.capturePage = async () => { throw Error('compositor closed') }
  assert.equal(await captureTearOutContentSnapshot(f.owner, { tabId: 1, webContentsId: 72 }), undefined)
  f.contents.capturePage = async () => ({ isEmpty: () => true, toPNG: () => Buffer.from('') })
  assert.equal(await captureTearOutContentSnapshot(f.owner, { tabId: 1, webContentsId: 72 }), undefined)
})
