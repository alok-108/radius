import { isChromiumImportSource } from '@shared/profiles/import-sources'
import { downloadStoreExtension } from './extension-store-package'
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

import {
  app,
  session,
  type Extension,
  type Extensions,
  type Session,
} from 'electron'
import {
  discoverChromiumExtensions,
  type ChromiumExtensionInstallation,
} from '@inspector/profile-extractor'

import type {
  BrowserImportSource,
  BrowserShellProfileRecord,
} from '@shared/profiles/contracts'
import { profileAllowsExtensionAccess } from '@shared/profiles/extension-access'
import {
  loadExtensionIntoSession,
} from '@main/features/browser-extensions/extensions'

type ExtensionSession = Session & {
  extensions?: Extensions & {
    setActionPinned?: (extensionId: string, pinned: boolean) => boolean
  }
}

const defaultDeps = {
  discoverChromiumExtensions,
  downloadStoreExtension,
  loadExtensionIntoSession,
  sessionFromPartition: (partition: string): Session => session.fromPartition(partition),
}

/** What the import calls outside this file. The app uses the defaults; a test passes its own. */
export type BrowserExtensionImportDeps = typeof defaultDeps

export type BrowserExtensionImportResult = {
  importedCount: number
  skippedCount: number
  /** The part of `skippedCount` this profile already had installed. */
  alreadyInstalledCount?: number
  warnings: string[]
  /** Entries of `warnings` for extensions that were imported. */
  expectedWarnings?: string[]
  copiedCount?: number
  storeCount?: number
}

function isChromiumExtensionImportSource(source: BrowserImportSource): boolean {
  return isChromiumImportSource(source)
}

function importedExtensionPath(
  profileId: string,
  installation: ChromiumExtensionInstallation,
): string {
  return resolve(
    app.getPath('userData'),
    'extensions',
    'imported',
    profileId,
    installation.id,
    installation.versionDirectory,
  )
}

async function copyExtensionForImport(
  profileId: string,
  installation: ChromiumExtensionInstallation,
): Promise<string> {
  const root = dirname(importedExtensionPath(profileId, installation))
  await mkdir(root, { recursive: true })
  const destination = await mkdtemp(resolve(root, 'copy-'))
  try { await cp(installation.path, destination, { recursive: true }); return destination }
  catch (error) { await rm(destination, { recursive: true, force: true }); throw error }
}

function serializeExtensionLabel(installation: ChromiumExtensionInstallation): string {
  return installation.name
    ? `${installation.name} (${installation.id})`
    : installation.id
}

function pinImportedExtensionAction(
  extensions: NonNullable<ExtensionSession['extensions']>,
  extension: Extension,
  pinned: boolean,
): void {
  try {
    extensions.setActionPinned?.(extension.id, pinned)
  } catch (error) {
    console.warn('[browser-shell:extensions] failed to pin imported extension action', {
      extensionId: extension.id,
      pinned,
      error,
    })
  }
}

export async function importBrowserExtensionsToProfile(options: {
  sourceBrowser: BrowserImportSource
  sourceProfilePath: string
  profile: BrowserShellProfileRecord
  extensionIds?: readonly string[]
  skipExisting?: boolean
}, deps: BrowserExtensionImportDeps = defaultDeps): Promise<BrowserExtensionImportResult> {
  const { discoverChromiumExtensions, downloadStoreExtension, loadExtensionIntoSession } = deps
  if (!isChromiumExtensionImportSource(options.sourceBrowser)) {
    return { importedCount: 0, skippedCount: 0, warnings: [] }
  }

  if (!profileAllowsExtensionAccess(options.profile)) {
    return {
      importedCount: 0,
      skippedCount: 0,
      warnings: ['Extension import skipped because extensions are disabled for this profile.'],
    }
  }

  const installations = discoverChromiumExtensions(options.sourceProfilePath)
    .filter(item => !options.extensionIds || options.extensionIds.includes(item.id))
  if (installations.length === 0) {
    return { importedCount: 0, skippedCount: 0, warnings: [] }
  }

  const ses = deps.sessionFromPartition(options.profile.partition) as ExtensionSession
  if (!ses.extensions) {
    return {
      importedCount: 0,
      skippedCount: installations.length,
      warnings: ['Extension import skipped because this Electron build does not expose session.extensions.'],
    }
  }

  let importedCount = 0
  let copiedCount = 0
  let storeCount = 0
  let skippedCount = 0
  let alreadyInstalledCount = 0
  const warnings: string[] = []
  const expectedWarnings: string[] = []

  for (const installation of installations) {
    try {
      if (options.skipExisting && ses.extensions.getExtension(installation.id)) {
        skippedCount += 1
        alreadyInstalledCount += 1
        continue
      }
      let destination: string | undefined
      let extension = ses.extensions.getExtension(installation.id)
      if (extension) { skippedCount++; alreadyInstalledCount++; continue }
      try {
        destination = await downloadStoreExtension(installation, resolve(app.getPath('userData'), 'extensions', 'imported', options.profile.id))
        extension = await loadExtensionIntoSession(options.profile.id, ses, { path: destination, allowFileAccess: installation.allowFileAccessInSource === true })
        storeCount++
      } catch {
        if (destination) await rm(destination, { recursive: true, force: true })
        destination = await copyExtensionForImport(options.profile.id, installation)
        try {
          extension = await loadExtensionIntoSession(options.profile.id, ses, { path: destination, allowFileAccess: installation.allowFileAccessInSource === true })
          copiedCount++
        } catch (error) { await rm(destination, { recursive: true, force: true }); throw error }
      }
      // Mirror the source browser's toolbar pinning. Profiles without recorded
      // pinning state fall back to pinned so imported extensions stay reachable
      // (Radius has no unpinned-extensions overflow menu).
      pinImportedExtensionAction(ses.extensions, extension, installation.pinnedInSource ?? true)
      if (extension.id !== installation.id) {
        const generated = `Imported ${serializeExtensionLabel(installation)} with generated extension id ${extension.id}.`
        warnings.push(generated)
        expectedWarnings.push(generated)
      }
      importedCount += 1
    } catch (error) {
      skippedCount += 1
      warnings.push(
        `Extension import skipped ${serializeExtensionLabel(installation)}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
  }

  return { importedCount, skippedCount, warnings, copiedCount, storeCount,
    ...(alreadyInstalledCount ? { alreadyInstalledCount } : {}),
    ...(expectedWarnings.length ? { expectedWarnings } : {}) }
}
