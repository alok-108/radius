import { EventEmitter } from 'node:events'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type {
  BrowserShellPermissionReplyPayload,
  BrowserShellRuntimeProvider,
} from '@shared/chat/contracts'
import type {
  AgentHarnessModelCatalogListInput,
  AgentHarnessModelCatalogsByProvider,
  AgentHarnessRuntimeCatalogsByProvider,
  AgentHarnessRuntimeProviderRuntimeCatalog,
} from '@shared/agent-runtime/harness-model-catalog'
import { agentHarnessModelCatalogsFromRuntimeCatalogs } from '@shared/agent-runtime/harness-model-catalog'
import type { AgentHarnessSettingsConfigSource } from '@shared/agent-runtime/harness-settings-catalog.ts'
import { BUNDLED_AGENT_HARNESS_EXTENSIONS, BUNDLED_AGENT_HARNESS_SETTINGS_CONFIGS } from '@main/extensions/agent-harnesses/bundled.ts'
import {
  AGENT_HARNESS_DISABLED_MARKER,
  defaultAgentHarnessUserExtensionRoot,
  discoverExternalAgentHarnessExtensionDescriptors,
  discoverInstalledAgentHarnessExtensionDescriptors,
  loadBundledAgentHarnessExtensionDescriptors,
  loadBundledAgentHarnessExtensions,
  parseAgentHarnessManifest,
  verifyInstalledAgentHarnessDescriptor,
} from './loader.ts'
import { RuntimeManagedAgentExtensionRegistry } from './registry.ts'
import type {
  AgentHarnessExtensionDescriptor,
  AgentHarnessTranscriptCapabilities,
  BundledAgentHarnessExtensionDefinition,
  InstalledAgentHarnessStatus,
} from './plugin-types.ts'
import type {
  RuntimeAgentPlanResponseInput,
  RuntimeAgentPlanResponseResult,
  RuntimeManagedAgentExtension,
} from './types.ts'
import {
  createExternalProcessRuntimeExtension,
  type ExternalProcessRuntimeManagedAgentExtension,
} from './external-process-adapter.ts'

type AgentHarnessRegistryServiceEvents = {
  refresh: [snapshot: AgentHarnessRegistrySnapshot]
}

export type AgentHarnessRegistrySnapshot = {
  statuses: InstalledAgentHarnessStatus[]
  runtimeCatalogs: AgentHarnessRuntimeCatalogsByProvider
}

type AgentHarnessRegistryServiceOptions = {
  bundledDefinitions?: readonly BundledAgentHarnessExtensionDefinition[]
  env?: NodeJS.ProcessEnv
  extensionRoot?: string
}

type RegistryRecord = {
  descriptor: AgentHarnessExtensionDescriptor
  extension?: RuntimeManagedAgentExtension
  status: InstalledAgentHarnessStatus
}

function readyStatusForDescriptor(descriptor: AgentHarnessExtensionDescriptor): InstalledAgentHarnessStatus {
  return {
    id: descriptor.manifest.id,
    provider: descriptor.manifest.runtime.provider,
    label: descriptor.manifest.runtime.label,
    source: descriptor.packageSource ?? (descriptor.trustLevel === 'bundled' ? 'bundled' : 'installed'),
    state: 'ready',
    extensionRoot: descriptor.extensionRoot,
    manifestPath: descriptor.manifestPath,
    trustLevel: descriptor.trustLevel,
  }
}

function unavailableCatalogForStatus(status: InstalledAgentHarnessStatus): AgentHarnessRuntimeProviderRuntimeCatalog | null {
  if (!status.provider) return null
  if (status.state === 'conflict') return null
  const label = status.label ?? status.provider
  return {
    provider: status.provider,
    harnessId: status.id,
    label,
    shortLabel: label,
    defaultModel: 'unavailable',
    models: [{
      id: 'unavailable',
      label: 'Harness unavailable',
      description: status.message,
      disabled: true,
    }],
  }
}

function statusMessageForState(status: InstalledAgentHarnessStatus): string {
  if (status.message) return status.message
  if (status.state === 'disabled') return 'Harness is disabled.'
  if (status.state === 'conflict') return 'Provider id conflicts with an already registered harness.'
  if (status.state === 'unsupported-platform') return 'Harness is not available on this platform.'
  if (status.state === 'process-error') return 'Harness process failed.'
  if (status.state === 'invalid') return 'Harness package is invalid.'
  return ''
}

function settingsTomlFromStatus(status: InstalledAgentHarnessStatus): string {
  const label = status.label ?? status.id
  const description = status.state === 'ready'
    ? `External harness provider ${status.provider ?? status.id}.`
    : statusMessageForState(status)
  return [
    'schemaVersion = 1',
    `id = ${JSON.stringify(status.id)}`,
    `label = ${JSON.stringify(label)}`,
    `shortLabel = ${JSON.stringify(label)}`,
    'logo = "sparkles"',
    `description = ${JSON.stringify(description)}`,
    status.provider ? `runtimeProvider = ${JSON.stringify(status.provider)}` : '',
    status.provider ? `runtimeLabel = ${JSON.stringify(status.provider)}` : '',
    'models = []',
    `settings = [${JSON.stringify(status.state)}]`,
    'capabilities = []',
    '',
    '[[setupLanes]]',
    'id = "harness-package"',
    'label = "Harness package"',
    `description = ${JSON.stringify(description)}`,
    'credentialType = "none"',
    'configTarget = "agent-directory"',
    '',
  ].filter(Boolean).join('\n')
}

export class AgentHarnessRegistryService extends EventEmitter<AgentHarnessRegistryServiceEvents> {
  private readonly bundledDefinitions: readonly BundledAgentHarnessExtensionDefinition[]
  private readonly env: NodeJS.ProcessEnv
  private readonly extensionRoot?: string
  private readonly registry = new RuntimeManagedAgentExtensionRegistry()
  private readonly recordsByProvider = new Map<BrowserShellRuntimeProvider, RegistryRecord>()
  private statuses: InstalledAgentHarnessStatus[] = []
  private settingsConfigSources: AgentHarnessSettingsConfigSource[] = [...BUNDLED_AGENT_HARNESS_SETTINGS_CONFIGS]

  constructor(options: AgentHarnessRegistryServiceOptions = {}) {
    super()
    this.bundledDefinitions = options.bundledDefinitions ?? BUNDLED_AGENT_HARNESS_EXTENSIONS
    this.env = options.env ?? process.env
    this.extensionRoot = options.extensionRoot
    this.refresh()
  }

  refresh(): AgentHarnessRegistrySnapshot {
    const records: RegistryRecord[] = []
    const statuses: InstalledAgentHarnessStatus[] = []
    const providerOwners = new Map<BrowserShellRuntimeProvider, RegistryRecord>()
    const bundledDescriptors = loadBundledAgentHarnessExtensionDescriptors(this.bundledDefinitions)
    const bundledById = new Map(this.bundledDefinitions.map((definition) => {
      const manifest = parseAgentHarnessManifest(definition.manifestYaml, definition.sourceLabel)
      return [manifest.id, definition] as const
    }))
    const installed = discoverInstalledAgentHarnessExtensionDescriptors({
      env: this.env,
      extensionRoot: this.extensionRoot,
    })
    const devDescriptors = discoverExternalAgentHarnessExtensionDescriptors({ env: this.env })
    const descriptors = [
      ...bundledDescriptors,
      ...installed.descriptors,
      ...devDescriptors,
    ]
    statuses.push(...installed.statuses)

    for (const descriptor of descriptors) {
      const status = descriptor.trustLevel === 'bundled'
        ? readyStatusForDescriptor(descriptor)
        : verifyInstalledAgentHarnessDescriptor(descriptor)
      const provider = descriptor.manifest.runtime.provider
      if (status.state !== 'ready') {
        statuses.push(status)
        records.push({ descriptor, status })
        continue
      }
      const existing = providerOwners.get(provider)
      if (existing) {
        const conflict: InstalledAgentHarnessStatus = {
          ...status,
          state: 'conflict',
          message: `Provider "${provider}" is already registered by ${existing.descriptor.manifest.id}.`,
        }
        statuses.push(conflict)
        records.push({ descriptor, status: conflict })
        continue
      }

      let extension: RuntimeManagedAgentExtension
      if (descriptor.activationMode === 'external-process-required') {
        let createdExtension: RuntimeManagedAgentExtension | undefined
        createdExtension = createExternalProcessRuntimeExtension({
          descriptor,
          onProcessError: (message) => {
            this.markProcessError(provider, message, createdExtension)
          },
        })
        extension = createdExtension
      } else {
        const definition = bundledById.get(descriptor.manifest.id)
        if (!definition) {
          const invalid = {
            ...status,
            state: 'invalid' as const,
            message: 'Main-process harness is not bundled with Radius.',
          }
          statuses.push(invalid)
          records.push({ descriptor, status: invalid })
          continue
        }
        extension = loadBundledAgentHarnessExtensions([definition])[0]
      }
      const record = { descriptor, extension, status }
      providerOwners.set(provider, record)
      records.push(record)
      statuses.push(status)
    }

    const previousExtensions = this.registry.list()
    this.registry.replaceAll(records.flatMap((record) => record.extension ? [record.extension] : []))
    this.recordsByProvider.clear()
    for (const record of records) {
      const provider = record.descriptor.manifest.runtime.provider
      if (!this.recordsByProvider.has(provider) || record.status.state === 'ready') {
        this.recordsByProvider.set(provider, record)
      }
    }
    this.statuses = statuses
    this.settingsConfigSources = [
      ...BUNDLED_AGENT_HARNESS_SETTINGS_CONFIGS,
      ...this.installedSettingsConfigSources(statuses),
    ]
    void this.shutdownExtensions(previousExtensions)
    const snapshot = this.snapshot()
    this.emit('refresh', snapshot)
    return snapshot
  }

  getByProvider(provider: BrowserShellRuntimeProvider): RuntimeManagedAgentExtension | null {
    const record = this.recordsByProvider.get(provider)
    if (record?.status.state !== 'ready') return null
    return this.registry.getByProvider(provider)
  }

  /**
   * Manifest-declared transcript presentation capabilities for a provider
   * (interleaved tool grouping mode). chat-turn-service stamps this onto
   * `turn.started` payloads; unknown providers get undefined and the
   * transcript falls back to the legacy source map.
   */
  getTranscriptCapabilitiesForProvider(
    provider: BrowserShellRuntimeProvider,
  ): AgentHarnessTranscriptCapabilities | undefined {
    return this.recordsByProvider.get(provider)?.descriptor.manifest.runtime.transcript
  }

  listRuntimeCatalogs(input: AgentHarnessModelCatalogListInput = {}): AgentHarnessRuntimeCatalogsByProvider {
    const catalogs = this.registry.listRuntimeCatalogs(input)
    for (const status of this.statuses) {
      if (status.state === 'ready') continue
      const catalog = unavailableCatalogForStatus(status)
      if (!catalog || catalogs[catalog.provider]) continue
      catalogs[catalog.provider] = catalog
    }
    return catalogs
  }

  listModelCatalogs(input: AgentHarnessModelCatalogListInput = {}): AgentHarnessModelCatalogsByProvider {
    return agentHarnessModelCatalogsFromRuntimeCatalogs(this.listRuntimeCatalogs(input))
  }

  list(): RuntimeManagedAgentExtension[] {
    return this.registry.list()
  }

  listStatuses(): InstalledAgentHarnessStatus[] {
    return [...this.statuses]
  }

  listSettingsConfigSources(): AgentHarnessSettingsConfigSource[] {
    return [...this.settingsConfigSources]
  }

  installFromDirectory(sourceDirectory: string, id?: string): AgentHarnessRegistrySnapshot {
    const manifestPath = join(sourceDirectory, 'manifest.yaml')
    const manifest = parseAgentHarnessManifest(
      existsSync(manifestPath) ? readFileSync(manifestPath, 'utf8') : '',
      manifestPath,
    )
    const targetId = id?.trim() || manifest.id
    this.shutdownExtensionById(targetId)
    const root = this.extensionRoot ?? defaultAgentHarnessUserExtensionRoot(this.env)
    const target = join(root, targetId)
    mkdirSync(root, { recursive: true })
    rmSync(target, { recursive: true, force: true })
    cpSync(sourceDirectory, target, { recursive: true })
    return this.refresh()
  }

  remove(id: string): AgentHarnessRegistrySnapshot {
    const root = this.extensionRoot ?? defaultAgentHarnessUserExtensionRoot(this.env)
    this.shutdownExtensionById(id)
    rmSync(join(root, id), { recursive: true, force: true })
    return this.refresh()
  }

  setEnabled(id: string, enabled: boolean): AgentHarnessRegistrySnapshot {
    const root = this.extensionRoot ?? defaultAgentHarnessUserExtensionRoot(this.env)
    const marker = join(root, id, AGENT_HARNESS_DISABLED_MARKER)
    if (!enabled) this.shutdownExtensionById(id)
    if (enabled) rmSync(marker, { force: true })
    else writeFileSync(marker, 'disabled\n', 'utf8')
    return this.refresh()
  }

  snapshot(): AgentHarnessRegistrySnapshot {
    return {
      statuses: this.listStatuses(),
      runtimeCatalogs: this.listRuntimeCatalogs(),
    }
  }

  private markProcessError(
    provider: BrowserShellRuntimeProvider,
    message: string,
    sourceExtension?: RuntimeManagedAgentExtension,
  ): void {
    const record = this.recordsByProvider.get(provider)
    if (!record || (sourceExtension && record.extension !== sourceExtension)) return
    record.status = {
      ...record.status,
      state: 'process-error',
      message,
    }
    this.statuses = this.statuses.map((status) =>
      status.id === record.status.id ? record.status : status
    )
    this.emit('refresh', this.snapshot())
  }

  private shutdownExtensionById(id: string): void {
    void this.shutdownExternalProcesses(id)
  }

  private shutdownExtensions(extensions: readonly RuntimeManagedAgentExtension[]): Promise<void> {
    return Promise.allSettled(
      extensions.map((extension) =>
        (extension as Partial<ExternalProcessRuntimeManagedAgentExtension>).shutdownExternalProcess?.(),
      ),
    ).then(() => undefined)
  }

  /** Stops the worker of one extension, or of every extension. */
  async shutdownExternalProcesses(id?: string): Promise<void> {
    await this.shutdownExtensions(
      this.registry.list().filter((extension) => id === undefined || extension.id === id),
    )
  }

  private installedSettingsConfigSources(
    statuses: readonly InstalledAgentHarnessStatus[],
  ): AgentHarnessSettingsConfigSource[] {
    return statuses
      .filter((status) => status.source !== 'bundled')
      .map((status) => {
        const configPath = status.extensionRoot ? join(status.extensionRoot, 'config.toml') : null
        if (status.state === 'ready' && configPath && existsSync(configPath)) {
          return {
            toml: readFileSync(configPath, 'utf8'),
            sourceLabel: configPath,
          }
        }
        return {
          toml: settingsTomlFromStatus(status),
          sourceLabel: status.manifestPath
            ? `${status.manifestPath}#status`
            : `agent-harness:${status.id}:status`,
        }
      })
  }
}

export const agentHarnessRegistryService = new AgentHarnessRegistryService()

export function getRuntimeManagedAgentExtensionForProvider(
  provider: BrowserShellRuntimeProvider,
): RuntimeManagedAgentExtension | null {
  return agentHarnessRegistryService.getByProvider(provider)
}

export function getAgentHarnessTranscriptCapabilitiesForProvider(
  provider: BrowserShellRuntimeProvider,
): AgentHarnessTranscriptCapabilities | undefined {
  return agentHarnessRegistryService.getTranscriptCapabilitiesForProvider(provider)
}

export function listRuntimeManagedAgentExtensions(): RuntimeManagedAgentExtension[] {
  return agentHarnessRegistryService.list()
}

export async function respondToRuntimeManagedAgentPlan(
  input: RuntimeAgentPlanResponseInput,
): Promise<RuntimeAgentPlanResponseResult> {
  const extension = getRuntimeManagedAgentExtensionForProvider(input.provider)
  if (!extension) throw new Error(`Harness ${input.provider} is not registered.`)
  if (!extension.plan) throw new Error(`Harness ${input.provider} does not support plan responses.`)
  return await extension.plan.respond(input)
}

export async function respondToRuntimeManagedAgentPermission(
  provider: BrowserShellRuntimeProvider,
  input: BrowserShellPermissionReplyPayload,
): Promise<boolean> {
  const extension = agentHarnessRegistryService.list().find((candidate) => (
    candidate.provider === provider || candidate.rawAdapter === provider
  ))
  if (!extension?.permissions) return false
  return await extension.permissions.respond(input)
}

export function listRuntimeManagedAgentRuntimeCatalogs(
  input: AgentHarnessModelCatalogListInput = {},
): AgentHarnessRuntimeCatalogsByProvider {
  return agentHarnessRegistryService.listRuntimeCatalogs(input)
}

export function listRuntimeManagedAgentModelCatalogs(
  input: AgentHarnessModelCatalogListInput = {},
): AgentHarnessModelCatalogsByProvider {
  return agentHarnessRegistryService.listModelCatalogs(input)
}

export function listAgentHarnessSettingsConfigSources(): AgentHarnessSettingsConfigSource[] {
  return agentHarnessRegistryService.listSettingsConfigSources()
}

export function listInstalledAgentHarnessStatuses(): InstalledAgentHarnessStatus[] {
  return agentHarnessRegistryService.listStatuses()
}

export function refreshAgentHarnessRegistry(): AgentHarnessRegistrySnapshot {
  return agentHarnessRegistryService.refresh()
}

export function ensureAgentHarnessUserExtensionRoot(): string {
  const root = defaultAgentHarnessUserExtensionRoot()
  mkdirSync(root, { recursive: true })
  return root
}

export function onAgentHarnessRegistryChanged(
  listener: (snapshot: AgentHarnessRegistrySnapshot) => void,
): () => void {
  agentHarnessRegistryService.on('refresh', listener)
  return () => {
    agentHarnessRegistryService.off('refresh', listener)
  }
}
