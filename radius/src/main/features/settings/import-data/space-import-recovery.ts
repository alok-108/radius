import { app } from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { getProfileRegistry } from '@main/features/profiles/registry/profile-registry'
import { getSpaceRegistry } from '@main/features/profiles/registry/space-store'
import { readTabSessionProfile } from '@main/features/tabs/tab-session-store'
import type { BrowserShellProfileRecord } from '@shared/profiles/contracts'
import type { ImportCandidate } from './flow'
import { spaceImportSourceProfileKey } from './space-catalog-transaction'
import { importFingerprint, SpaceImportJournal, syncImportCatalog } from './space-import-journal'
import { recoverSpaceImportEntry, type SpaceImportRecoveryResult } from './space-import-reconciliation'

const defaultDeps = { app, getProfileRegistry, getSpaceRegistry, readTabSessionProfile }

/** What recovery reads outside this file. The app uses the defaults; a test passes its own. */
export type SpaceImportRecoveryDeps = typeof defaultDeps

export function settingsSpaceImportJournal(deps: SpaceImportRecoveryDeps = defaultDeps): SpaceImportJournal {
  const { app } = deps
  return new SpaceImportJournal(join(app.getPath('userData'), 'settings-space-import-journal-v1.json'))
}
export function syncSettingsSpaceCatalog(deps: SpaceImportRecoveryDeps = defaultDeps): void {
  const { app } = deps
  const path = join(app.getPath('userData'), 'browser-shell-space-catalog.json')
  if (existsSync(path)) syncImportCatalog(path)
}

/** Bootstrap may call this once native sessions are available, before restore.
 * Settings also invokes it before Profile creation, secrets, and Space writes.
 * This function never publishes tabs or prompts for source/keychain access.
 * An unreadable/corrupt journal throws; bootstrap must surface that failure
 * rather than treating it as an empty recovery report. */
export function recoverSettingsSpaceImports(deps: SpaceImportRecoveryDeps = defaultDeps): SpaceImportRecoveryResult[] {
  const { getProfileRegistry, getSpaceRegistry, readTabSessionProfile } = deps
  const journal = settingsSpaceImportJournal(deps)
  const entries = journal.entries()
  const pending = entries.filter(entry => entry.phase !== 'committed' && entry.phase !== 'rolled-back')
  if (!pending.length) return []
  const profiles = getProfileRegistry().listProfiles().filter(profile => !profile.offTheRecord)
  const registry = getSpaceRegistry()
  return pending.map(entry => {
    const profile = profiles.find(profile => importFingerprint(profile.id) === entry.profileKey)
    return profile ? recoverSpaceImportEntry(entry, profile.id, {
      registry, journal, readSession: readTabSessionProfile, syncCatalog: () => syncSettingsSpaceCatalog(deps),
    }) : { operationId: entry.id, state: 'needs-attention', reason: 'profile-missing' }
  })
}

/** A receipt whose destination Profile no longer exists cannot be recovered,
 * reused or contradicted: the user deleted what it describes. Dropping it lets
 * the source be brought in again as if for the first time. */
export function forgetMissingSpaceImportDestinations(deps: SpaceImportRecoveryDeps = defaultDeps): number {
  const { getProfileRegistry } = deps
  const profiles = getProfileRegistry().listProfiles().filter(profile => !profile.offTheRecord)
  // An empty registry is a load problem, not evidence that everything was deleted.
  if (!profiles.length) return 0
  const live = new Set(profiles.map(profile => importFingerprint(profile.id)))
  return settingsSpaceImportJournal(deps).remove(entry => !live.has(entry.profileKey))
}

/** Forget one deleted Profile's receipts. Called by Profile deletion.
 * This includes the receipt of a Space the user had moved to another Profile.
 * A source's data is only ever sent to the Profile made for that source, and
 * with that Profile gone the next import makes a new one and brings the
 * Space in with its sign-ins. Keeping the receipt would instead split the
 * source: its tabs into a Space signed in as a different person, its
 * sign-ins into a new Profile with no tabs. The moved Space stays as it is. */
export function forgetSpaceImportDestination(profileId: string): number {
  const key = importFingerprint(profileId)
  return settingsSpaceImportJournal().remove(entry => entry.profileKey === key)
}

/** Durable destination identity takes precedence over heuristic profile reuse.
 * Older builds could record several destinations for one source; the one in
 * use wins, so imports converge on it instead of adding yet another. */
export function recordedSpaceImportProfile(
  candidate: ImportCandidate,
  deps: SpaceImportRecoveryDeps = defaultDeps,
): BrowserShellProfileRecord | undefined {
  const { getProfileRegistry } = deps
  forgetMissingSpaceImportDestinations(deps)
  recoverSettingsSpaceImports(deps)
  const entries = settingsSpaceImportJournal(deps).entries().filter(entry =>
    entry.sourceProfileKey === spaceImportSourceProfileKey(candidate) && entry.phase !== 'rolled-back')
  if (entries.some(entry => entry.phase !== 'committed')) {
    throw new Error('A previous Space import requires recovery review. No new source data was read.')
  }
  const keys = new Set(entries.map(entry => entry.profileKey))
  if (!keys.size) return undefined
  return getProfileRegistry().listProfiles()
    .filter(profile => !profile.offTheRecord && keys.has(importFingerprint(profile.id)))
    .sort((a, b) => (b.lastOpenedAtMs ?? 0) - (a.lastOpenedAtMs ?? 0) || a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id))[0]
}
