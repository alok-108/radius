import assert from 'node:assert/strict'
import test from 'node:test'
import '../helpers/electron.ts'
import { BrowserImportSkipped, createBrowserImportSkip } from '../../src/main/features/profiles/import/browser-import-skip'
import { ImportContext } from '../../src/main/features/settings/import-data/context'
import type { BrowserImportWizardDeps } from '../../src/main/features/profiles/import/browser-import-dialog.ts'
import { runNuxImportAttempt } from '../../src/main/features/nux/nux-import-coordinator'

const { runBrowserImportWizardWithOutcome } = await import('../../src/main/features/profiles/import/browser-import-dialog.ts')

const deferred = <T,>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
const tick = () => new Promise(resolve => setImmediate(resolve))
// Execute the production wizard and its safe-boundary checks. Only IO is
// synthetic; no real source files, credentials, native stores or windows.
function fixture(overrides: Record<string, unknown> = {}) {
  const events: string[] = []
  const controller = new AbortController()
  const profile = { id:'source', browser:'dia', browserName:'Dia', profileName:'Work', profilePath:'/fixture', userDataPath:'/fixture', warnings:[], supportedSurfaces:[], availability:[] }
  const imported = { id:'imported', name:'Work', partition:'fixture' }
  const discovered = { profiles:[profile], warnings:[] }
  let current = true, dialogs = 0
  const bridge = {
    isAvailable:()=>true, restoreChromeImportAccess:()=>false,
    cancelBrowserImportDialog:async()=>{events.push('cancel-native');return true},
    closeBrowserImportDialog:()=>{events.push('close');return true},
    showBrowserImportProgress:()=>true,
    showBrowserImportDialog:()=>{
      events.push(++dialogs===1?'choose':'review')
      return {confirmed:true,selectedBrowsers:['dia'],selectedProfileIds:['source']}
    },
  }
  const prepared = {
    spaces:{get:()=>({id:'space',profileId:'imported'}),update:()=>{}},
    preparePreview:async()=>({spaces:[{id:'space'}]}),
    publish:()=>events.push('publish'), dispose:async()=>{events.push('dispose-staging')},
  }
  const deps = {
    ImportContext: class { async dispose(){events.push('dispose-context')} },
    addImportAppearance:async(value:unknown)=>value,
    browserImportFidelityWarnings:()=>[],
    captureBrowserImportFlowEvent:()=>{},
    chooseBrowserImportRecovery:async()=>({}),
    createMacNativeSettingsBridge:()=>bridge,
    createPreparedBrowserImport:()=>prepared,
    dialog:{showMessageBox:async()=>({response:0})},
    discoverBrowserImportsInBackground:async()=>discovered,
    discoverBrowserImportsWithGrantedAccess:async()=>discovered,
    getSpaceRegistry:()=>{throw Error('A NUX import stays in its prepared store')},
    prepareBrowserImportSource:(value:unknown)=>value,
    readImportInBackground:async()=>({maps:{byUrl:new Map(),byOrigin:new Map(),byHost:new Map()},arc:new Map()}),
    refreshDiaPinnedTabsForSelectedProfiles:async(profiles:unknown)=>({profiles,warnings:[]}),
    runBrowserImport:async()=>{events.push('transfer');return {profiles:[{profile:imported,spaceId:'space',summary:{success:true,warnings:[]}}],warnings:[]}},
    unlockChromiumImportTabs:async(value:unknown)=>value,
    waitForImportProgressPaint:async()=>{},
    ...overrides,
  } as unknown as BrowserImportWizardDeps
  const run = () => runBrowserImportWizardWithOutcome({presentationMode:'nux',skipSignal:controller.signal,isCurrent:()=>current},deps)
  return {events,controller,bridge,prepared,discovered,imported,run,setCurrent:(value:boolean)=>{current=value}}
}

test('already skipped does not discover, open a chooser or touch native cancellation', async()=>{
  const f=fixture();f.controller.abort()
  const result=await f.run()
  assert.equal(result.outcome.status,'cancelled');assert.equal(result.profiles.length,0)
  assert.deepEqual(f.events,['dispose-context'])
})
test('pending discovery drains without showing its late result', async()=>{
  const wait=deferred<unknown>(),f=fixture({discoverBrowserImportsInBackground:()=>wait.promise})
  const running=f.run();f.controller.abort();wait.resolve(f.discovered)
  assert.equal((await running).outcome.status,'cancelled');assert(!f.events.includes('choose'))
})
test('Skip cancels source selection synchronously and never starts transfer',async()=>{
  const f=fixture()
  f.bridge.showBrowserImportDialog=()=>{f.events.push('choose');f.controller.abort();return {confirmed:false,selectedBrowsers:[],selectedProfileIds:[]}}
  assert.equal((await f.run()).outcome.status,'cancelled')
  assert.deepEqual(f.events,['choose','cancel-native','dispose-context'])
})
test('active executor is not interrupted; staging and native cancellation drain before resolution',async()=>{
  const transfer=deferred<unknown>(),cleanup=deferred<void>(),native=deferred<boolean>()
  let finished=false
  const f=fixture({runBrowserImport:()=>transfer.promise})
  f.prepared.dispose=()=>{f.events.push('dispose-staging');return cleanup.promise}
  f.bridge.cancelBrowserImportDialog=()=>{f.events.push('cancel-native');return native.promise}
  const running=f.run().then(result=>{finished=true;return result})
  await tick();f.controller.abort();await tick();assert(!finished)
  transfer.resolve({profiles:[],warnings:[]});await tick()
  assert(f.events.includes('dispose-staging'));assert(!finished);assert(!f.events.includes('review'))
  cleanup.resolve();await tick();assert(!finished)
  native.resolve(true)
  const result=await running
  assert.equal(result.outcome.status,'cancelled');assert.equal(result.profiles.length,0);assert(!f.events.includes('publish'))
})
test('review cancellation does not publish and cannot reopen review',async()=>{
  const f=fixture(),show=f.bridge.showBrowserImportDialog
  f.bridge.showBrowserImportDialog=()=>{const result=show();if(f.events.includes('review'))f.controller.abort();return result}
  const result=await f.run()
  assert.equal(result.outcome.status,'cancelled');assert(!f.events.includes('publish'))
  assert.equal(f.events.filter(e=>e==='review').length,1);assert(f.events.includes('dispose-staging'))
})
test('Skip during final cleanup retains explicitly published identities',async()=>{
  const f=fixture()
  f.prepared.dispose=async()=>{f.events.push('dispose-staging');f.controller.abort()}
  const result=await f.run()
  assert.equal(result.outcome.status,'cancelled');assert(f.events.includes('publish'))
  assert.equal(result.profiles[0].id,'imported')
})
test('the real NUX coordinator receives published IDs when Skip arrives during cleanup',async()=>{
  const f=fixture(),prepared:string[]=[]
  f.prepared.dispose=async()=>{f.controller.abort()}
  const result=await runNuxImportAttempt({
    runWizard:f.run,
    prepareProfiles:async profiles=>{prepared.push(...profiles.map(profile=>profile.id))},
    analytics:{interaction:()=>{},stepFailed:()=>{}},
  })
  assert.equal(result.outcome.status,'cancelled')
  assert.deepEqual(prepared,['imported'])
})
test('ownership invalidation remains separate while cancellation drains',async()=>{
  const wait=deferred<unknown>(),f=fixture({discoverBrowserImportsInBackground:()=>wait.promise})
  const running=f.run();f.controller.abort();f.setCurrent(false);wait.resolve(f.discovered)
  await assert.rejects(running,/no longer active/);assert(!f.events.includes('choose'))
})
test('repeated Skip is idempotent, listeners detach, and foreign owner cancellation is harmless',async()=>{
  const controller=new AbortController(),owners:string[]=[]
  const skip=createBrowserImportSkip(controller.signal,async owner=>{owners.push(owner);return false})
  controller.abort();controller.abort();await skip.finish()
  assert.equal(owners.length,1);assert.equal(owners[0],skip.ownerId)
  assert.throws(()=>skip.checkpoint(),BrowserImportSkipped)
  const later=new AbortController(),inactive=createBrowserImportSkip(later.signal,async()=>{throw Error('listener leaked')})
  await inactive.finish();later.abort();await tick()
})
test('Skip prevents new secret prompts but lets an existing key request drain',async()=>{
  const controller=new AbortController(),pending=deferred<Buffer>();let loads=0
  const skip=createBrowserImportSkip(controller.signal,async()=>false)
  const context=new ImportContext(async()=>{loads++;return pending.promise},()=>skip.checkpoint())
  const key=context.key('chrome');controller.abort()
  assert.throws(()=>context.key('dia'),BrowserImportSkipped);assert.equal(loads,1)
  pending.resolve(Buffer.from('synthetic'));await key;await context.dispose();await skip.finish()
})
