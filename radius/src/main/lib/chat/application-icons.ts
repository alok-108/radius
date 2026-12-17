import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

import { app, ipcMain } from 'electron'
import {
  CHAT_RESOLVE_APPLICATION_ICON_CHANNEL,
  applicationIconRequestKey,
  normalizeApplicationIconRequest,
  type ChatApplicationIconRequest,
} from '@shared/chat/application-icons'
import { ApplicationIconCache } from '@shared/chat/application-icon-cache'
import { loadNativeModule } from '../native/load-native-module'

const execFileAsync = promisify(execFile)

const defaultDeps = {
  platform: process.platform,
  existsSync,
  execFileAsync,
  loadNativeModule,
  getFileIcon: (...args: Parameters<typeof app.getFileIcon>) => app.getFileIcon(...args),
  iconCache: new ApplicationIconCache(),
}
export type ChatApplicationIconDeps = typeof defaultDeps

type NativeApplicationIconModule = {
  getApplicationIcon: (bundlePath: string) => Promise<Buffer | null>
}

function applicationBundlePath(value: string, deps: ChatApplicationIconDeps): string | null {
  const appSuffixIndex = value.toLowerCase().indexOf('.app')
  if (appSuffixIndex < 0) return null
  const bundlePath = value.slice(0, appSuffixIndex + 4)
  return deps.existsSync(bundlePath) ? bundlePath : null
}

function directApplicationCandidates(name: string): string[] {
  if (!name) return []
  if (isAbsolute(name)) return [name]
  const bundleName = name.toLowerCase().endsWith('.app') ? name : `${name}.app`
  return [
    join('/Applications', bundleName),
    join(homedir(), 'Applications', bundleName),
    join('/System/Applications', bundleName),
    join('/System/Applications/Utilities', bundleName),
    join('/System/Library/CoreServices', bundleName),
  ]
}

function spotlightLiteral(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

async function findApplicationBundle(
  request: ChatApplicationIconRequest,
  deps: ChatApplicationIconDeps,
): Promise<string | null> {
  const { applicationId, applicationName } = normalizeApplicationIconRequest(request)

  for (const candidate of directApplicationCandidates(applicationName || applicationId || '')) {
    const bundlePath = applicationBundlePath(candidate, deps)
    if (bundlePath) return bundlePath
  }
  if (deps.platform !== 'darwin') return null

  const predicates: string[] = []
  if (applicationId) {
    predicates.push(`kMDItemCFBundleIdentifier == "${spotlightLiteral(applicationId)}"cd`)
  }
  if (applicationName) {
    const escapedName = spotlightLiteral(applicationName.replace(/\.app$/i, ''))
    predicates.push(`kMDItemDisplayName == "${escapedName}"cd`)
    predicates.push(`kMDItemFSName == "${escapedName}.app"cd`)
  }
  if (predicates.length === 0) return null

  try {
    const { stdout } = await deps.execFileAsync('/usr/bin/mdfind', [
      `kMDItemContentType == "com.apple.application-bundle" && (${predicates.join(' || ')})`,
    ], {
      timeout: 1_500,
      maxBuffer: 256 * 1024,
    })
    for (const line of stdout.split('\n')) {
      const bundlePath = applicationBundlePath(line.trim(), deps)
      if (bundlePath) return bundlePath
    }
  } catch {
    return null
  }
  return null
}

async function resolveApplicationIcon(
  request: ChatApplicationIconRequest,
  deps: ChatApplicationIconDeps,
): Promise<string | null> {
  const { applicationId, applicationName } = normalizeApplicationIconRequest(request)
  if (!applicationId && !applicationName) return null

  const bundlePath = await findApplicationBundle({ applicationId, applicationName }, deps)
  if (!bundlePath) return null
  try {
    if (deps.platform === 'darwin') {
      // Electron's macOS getFileIcon groups by content type, so every .app
      // gets the same generic artwork. Use NSWorkspace.iconForFile instead.
      const native = deps.loadNativeModule<NativeApplicationIconModule>(
        'macos-application-icon', 'application_icon_bridge.node',
      )
      const png = await native?.getApplicationIcon(bundlePath)
      return Buffer.isBuffer(png) && png.length > 0
        ? `data:image/png;base64,${png.toString('base64')}`
        : null
    }
    const icon = await deps.getFileIcon(bundlePath, { size: 'small' })
    return icon.isEmpty() ? null : icon.toDataURL()
  } catch {
    return null
  }
}

export function registerChatApplicationIconHandlers(deps: ChatApplicationIconDeps = defaultDeps): void {
  ipcMain.handle(
    CHAT_RESOLVE_APPLICATION_ICON_CHANNEL,
    (_event, request: ChatApplicationIconRequest) => {
      const normalized = normalizeApplicationIconRequest(request)
      if (!normalized.applicationId && !normalized.applicationName) return Promise.resolve(null)
      return deps.iconCache.resolve(applicationIconRequestKey(normalized), () => resolveApplicationIcon(normalized, deps))
    },
  )
}
