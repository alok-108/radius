import assert from 'node:assert/strict'
import test from 'node:test'
import { createNuxImportResultPage } from '../../src/main/features/nux/nux-import-result-page'

test('result page waits for an explicit current action without a native modal', async () => {
  const page=createNuxImportResultPage()
  let id=''
  const result=page.show(value => { id=value; return true })
  assert.equal(page.choose('stale', 'continue'),false)
  assert.equal(page.choose(id,'continue'),true)
  assert.equal(page.choose(id,'choose-source'),false)
  assert.equal(await result,'continue')
})
test('close, failed presentation and replacement never silently continue',async()=>{
  const page=createNuxImportResultPage()
  const first=page.show(()=>true)
  const second=page.show(()=>true)
  assert.equal(await first,'choose-source')
  page.cancel()
  assert.equal(await second,'choose-source')
  assert.equal(await page.show(()=>false),'choose-source')
})
