import assert from 'node:assert/strict'
import test from 'node:test'

import * as standIn from '../helpers/electron.ts'

// What tests may rely on from the Electron stand-in.

test("'electron' resolves to the stand-in once the helper is imported", async () => {
  const electron = await import('electron')
  assert.equal(electron.ipcMain, standIn.ipcMain)
  assert.equal(electron.app.isPackaged, false)
  // An API no test has needed yet is inert, not missing.
  assert.doesNotThrow(() => electron.nativeTheme.on('updated', () => {}))
})

test('a renderer invoke reaches the main handler, and both directions are cloned', async () => {
  standIn.resetElectron()
  const request = { nested: { n: 1 } }
  let received: typeof request | undefined
  standIn.ipcMain.handle('thing:get', (_event, value) => {
    received = value as typeof request
    return { echoed: value }
  })
  const result = await standIn.ipcRenderer.invoke('thing:get', request) as { echoed: typeof request }
  assert.deepEqual(result, { echoed: request })
  assert.notEqual(received, request, 'the handler gets a copy, as it does across processes')
  assert.notEqual(result.echoed, received)
})

test('what cannot cross the real boundary cannot cross this one', async () => {
  standIn.resetElectron()
  standIn.ipcMain.handle('thing:bad', () => ({ callback: () => {} }))
  await assert.rejects(standIn.invoke('thing:bad'), /could not be cloned/)
  await assert.rejects(standIn.invoke('thing:missing'), /No handler registered for 'thing:missing'/)
})

test('a second handler for a channel throws, as in Electron', () => {
  standIn.resetElectron()
  standIn.ipcMain.handle('thing:get', () => 1)
  assert.throws(() => standIn.ipcMain.handle('thing:get', () => 2), /second handler for 'thing:get'/)
  standIn.resetElectron()
  assert.doesNotThrow(() => standIn.ipcMain.handle('thing:get', () => 3))
})

test('main can push to pages and pages can send to main', () => {
  standIn.resetElectron()
  const seen: unknown[] = []
  standIn.ipcRenderer.on('thing:changed', (_event, value) => seen.push(['page', value]))
  standIn.ipcMain.on('thing:ping', (_event, value) => seen.push(['main', value]))
  for (const page of standIn.webContents.getAllWebContents()) page.send('thing:changed', { id: 1 })
  standIn.ipcRenderer.send('thing:ping', 'hello')
  assert.deepEqual(seen, [['page', { id: 1 }], ['main', 'hello']])
  assert.deepEqual(standIn.sent, [{ channel: 'thing:changed', args: [{ id: 1 }] }])
})

test('sendSync returns what the main listener stored in event.returnValue', () => {
  standIn.resetElectron()
  standIn.ipcMain.on('sync:add', (event: { returnValue?: unknown }, a: number, b: number) => {
    event.returnValue = { sum: a + b }
  })
  assert.deepEqual(standIn.ipcRenderer.sendSync('sync:add', 2, 3), { sum: 5 })
  assert.equal(standIn.ipcRenderer.sendSync('sync:nobody-listens'), undefined)
})
