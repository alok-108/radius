import { app, session } from 'electron'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { setImmediate as yieldToUi } from 'node:timers/promises'
import { createProfileRegistry, getProfileRegistry } from '../registry/profile-registry'
import { SpaceRegistry } from '../registry/space-registry'
import { getSpaceRegistry } from '../registry/space-store'
import { readTabSessionProfile, writeTabSessionProfileSnapshot } from '@main/features/tabs/tab-session-store'
import { BrowserImportReceiptStore } from './browser-import-receipts'
import { nuxAppearancePreview } from '@main/features/nux/nux-appearance-preview'

const defaultDeps = {
  getProfileRegistry,
  getSpaceRegistry,
  readTabSessionProfile,
  session,
  writeTabSessionProfileSnapshot,
}

/** The live catalog and stores a prepared import publishes to. The app uses the defaults; a test passes its own. */
export type PreparedBrowserImportDeps = typeof defaultDeps

export type PreparedBrowserImport = ReturnType<typeof createPreparedBrowserImport>

/** Private catalog for work completed while the transfer screen is visible.
 * No profile or Space is advertised by the live registry before review. */
export function createPreparedBrowserImport(deps: PreparedBrowserImportDeps = defaultDeps) {
  const { getProfileRegistry, getSpaceRegistry, readTabSessionProfile, session, writeTabSessionProfileSnapshot } = deps
  const registry = createProfileRegistry({ initialData: { version: 1, profiles: [] }, persist: () => {} })
  const spaces = new SpaceRegistry({ profiles: () => registry.listProfiles(), load: () => null, save: () => {} })
  // Preparation receipts are durable but private. They must never be offered as
  // completed live imports after a cancelled review or a discarded Space.
  const receipts = new BrowserImportReceiptStore(join(app.getPath('userData'), 'browser-imports', 'prepared', randomUUID()))
  const published = new Set<string>()
  const sessions = new Map<string, ReturnType<typeof readTabSessionProfile>>()
  return {
    registry, spaces, receipts,
    async preparePreview(cachedFavicon: Parameters<typeof nuxAppearancePreview>[3]) {
      // Read each private native session once while the transfer UI is visible.
      // Yield between accounts so the import animation and window stay responsive.
      for (const profile of registry.listProfiles()) {
        await yieldToUi()
        sessions.set(profile.id, readTabSessionProfile(profile.id, true, registry))
      }
      return nuxAppearancePreview(spaces.list(), undefined, space =>
        (sessions.get(space.profileId)?.windows ?? []).filter(window =>
          spaces.spaceForSession(space.profileId, window.id)?.id === space.id), cachedFavicon)
    },
    publish(ids: readonly string[]) {
      if (!ids.length) throw new Error('No imported Spaces are ready to publish. Please retry the import.')
      const keptSpaces = [...new Set(ids)].map(id => {
        const space = spaces.get(id)
        if (!space) throw new Error('A prepared import is no longer available.')
        return space
      })
      const selected = [...new Set(keptSpaces.map(space => space.profileId))]
        .filter(id => !published.has(id)).map(id => {
          const profile = registry.getProfile(id)
          if (!profile) throw new Error('A prepared import profile is no longer available.')
          return profile
        })
      const kept = new Set(ids)
      // Work only on still-private native sessions. Never filter a live account
      // or replay source tabs after the user has started browsing.
      for (const profile of selected) {
        // Keeping an account's entire import requires no session rewrite/read.
        if (spaces.list().filter(space => space.profileId === profile.id).every(space => kept.has(space.id))) continue
        const before = sessions.has(profile.id) ? sessions.get(profile.id) : readTabSessionProfile(profile.id, true, registry)
        if (before) {
          const windows = before.windows.filter(window => {
            const space = spaces.spaceForSession(profile.id, window.id)
            if (!space) throw new Error('An imported session has no owning Space.')
            return kept.has(space.id)
          })
          if (windows.length !== before.windows.length && !writeTabSessionProfileSnapshot(profile.id, {
            ...before, windows,
            lastActiveWindowId: windows.some(window => window.id === before.lastActiveWindowId)
              ? before.lastActiveWindowId : windows[0]?.id ?? null,
          }, registry)) throw new Error('The selected Spaces could not be saved. Your source data is unchanged.')
        }
        // Pending profile-wide tabs must not resurrect a deselected first Space.
        if (!kept.has(profile.id)) delete profile.pendingImportedTabsSnapshot
      }
      for (const profile of selected) {
        if (!profile) continue
        // Persistence can throw after the live registry has changed. Preserve
        // that uncertain destination rather than clearing data it may now own.
        published.add(profile.id)
      }
      const live = getProfileRegistry()
      const records = selected.filter(profile => profile !== null)
      const selectedProfiles = new Set(records.map(profile => profile.id))
      const entries = keptSpaces.filter(space => space && selectedProfiles.has(space.profileId))
      // Publish the catalog first: profile preference observers synchronously
      // read Spaces and would otherwise synthesize duplicate default entries.
      if (entries.length) getSpaceRegistry().publishImportEntries(entries, () => {
        // One catalog/config write, not one full rewrite per selected Space.
        if (live.upsertProfiles) live.upsertProfiles(records)
        else for (const profile of records) live.upsertProfile(profile)
      })
      // The review works against a private catalog. A staged profile object is
      // not evidence that the live browser can open or customize its Spaces.
      for (const space of keptSpaces) {
        if (!live.getProfile(space.profileId) || getSpaceRegistry().get(space.id)?.profileId !== space.profileId) {
          throw new Error('The selected import was not published to the browser. Please retry the import.')
        }
      }
    },
    async dispose() {
      for (const profile of registry.listProfiles()) {
        await yieldToUi()
        if (published.has(profile.id)) continue
        // Only IDs allocated for this private run can reach session cleanup.
        if (!/^(?:nux-staged|import)-[a-f0-9-]{36}$/.test(profile.id)) continue
        if (getProfileRegistry().getProfile(profile.id)) continue
        try {
          const ses = session.fromPartition(profile.partition)
          for (const extension of ses.extensions.getAllExtensions()) ses.extensions.removeExtension(extension.id)
          ses.clearBrowserTabSession()
          // Chromium still owns these open databases. Never unlink its live
          // profile directory. Keep unregistered stores/recovery archives, as for
          // removed Profiles, and clear website storage through the native API.
          await ses.clearStorageData()
        } catch {
          // Do not turn a successful selection/cancellation into an import
          // failure. Unregistered data remains private and is never restored.
          console.warn('[browser-import] Private import cleanup could not finish.')
        }
      }
    },
  }
}
