import test from 'node:test'
import assert from 'node:assert/strict'
import { isValidElement } from 'react'

import {
  PI_CODEX_DEFAULT_RUNTIME_MODEL_ID,
} from '../../src/shared/pi/codex-models.ts'
import {
  resolveBrowserShellRuntimeSelection,
  resolveBrowserShellRuntimeSelectionForModelSelection,
  resolveInitialRuntimeSelection,
  resolveRuntimeSelectionForConversation,
  runtimeSelectionForProviderExecution,
} from '../../src/renderer/features/chat/runtime/browser-shell-runtime-selection.ts'
import {
  CLAUDE_CODE_API_KEY_CREDENTIAL_SOURCE,
  CLAUDE_CODE_DEFAULT_CREDENTIAL_SOURCE,
  CLAUDE_CODE_DEFAULT_RUNTIME_MODEL_ID,
  CLAUDE_CODE_NATIVE_CONFIG_CREDENTIAL_SOURCE,
  CLAUDE_CODE_PROVIDER_ID,
} from '../../src/shared/claude-code/claude-code-runtime.ts'
import {
  CURSOR_AGENT_DEFAULT_RUNTIME_MODEL_ID,
  CURSOR_AGENT_PROVIDER_ID,
} from '../../src/shared/cursor/cursor-agent-runtime.ts'
import {
  CODEX_BRIDGE_DEFAULT_RUNTIME_MODEL_ID,
  CODEX_BRIDGE_PROVIDER_ID,
} from '../../src/shared/codex/codex-bridge-runtime.ts'
import type { BrowserShellAgentAuthStatuses } from '../../src/shared/agent-auth/contracts.ts'
import { ANTIGRAVITY_DEFAULT_MODEL } from '../../src/shared/agent-runtime/antigravity-model-id.ts'
import {
  chatModeForLabel,
  defaultNewtabModelOption,
  isPlanModeAvailableForRuntimeModel,
  newtabModelOptionForRuntimeModelId,
  newtabModelOptions,
  newtabRuntimeModelId,
  primaryNewtabModelOptions,
} from '../../src/renderer/internal-pages/newtab/helpers/control-options.ts'
import {
  applyRuntimeProviderModelsFromSettingsPreferences,
  intelligenceOptionsForRuntimeModel,
  runtimeModelGroupsForModel,
  runtimeModelForProvider,
} from '../../src/renderer/features/chat/runtime/browser-shell-runtime-provider-data.ts'
import {
  chatModeOptionsForProvider,
  modelGroupsForRuntimeModel,
  providerOptionsForRuntimeCatalog,
} from '../../src/renderer/features/chat/runtime/browser-shell-runtime-providers.ts'
import {
  settingsPreferencesRuntimeSignature,
  settingsPreferencesSnapshotFromPreferences,
} from '../../src/renderer/features/settings/state/settings-preferences-store.ts'

function agentAuthStatuses(entries: Record<string, boolean>): BrowserShellAgentAuthStatuses {
  return Object.fromEntries(
    Object.entries(entries).map(([provider, connected]) => [provider, {
      connected,
      source: connected ? provider : 'none',
      credentialSource: connected ? 'auth-file' : 'none',
      credentialType: connected ? 'oauth' : 'none',
    }]),
  ) as BrowserShellAgentAuthStatuses
}

test('initial runtime selection seeds from the enabled catalog default when nothing is declared', () => {
  const selection = resolveInitialRuntimeSelection(null, { agentExecutionMode: 'project' })

  assert.equal(selection.provider, CLAUDE_CODE_PROVIDER_ID)
  assert.equal(selection.model, CLAUDE_CODE_DEFAULT_RUNTIME_MODEL_ID)
  assert.equal(selection.credentialSource, CLAUDE_CODE_DEFAULT_CREDENTIAL_SOURCE)
  assert.equal(selection.agentExecutionMode, 'project')
})

test('Claude promotes three developer-configured models before More Models', () => {
  assert.deepEqual(
    primaryNewtabModelOptions(CLAUDE_CODE_PROVIDER_ID).map((model) => model.label),
    ['Fable 5.2', 'Opus 5.5', 'Sonnet 5.5'],
  )
})

test('Antigravity displays the discovered CLI default while preserving the runtime alias', () => {
  const provider = 'antigravity'
  const hydrogen = 'antigravity:hydrogen'
  const catalog = {
    provider,
    label: 'Antigravity',
    defaultModel: ANTIGRAVITY_DEFAULT_MODEL,
    models: [{ id: ANTIGRAVITY_DEFAULT_MODEL, label: 'Default' }],
  }
  try {
    applyRuntimeProviderModelsFromSettingsPreferences({ agentHarnessRuntimeCatalogs: { [provider]: catalog } })
    assert.equal(defaultNewtabModelOption(provider).label, 'Default')

    applyRuntimeProviderModelsFromSettingsPreferences({
      agentHarnessRuntimeCatalogs: {
        [provider]: {
          ...catalog,
          providerDefaultModel: hydrogen,
          models: [
            ...catalog.models,
            { id: 'antigravity:another-model', label: 'Another model' },
            { id: hydrogen, label: 'Gemini 4 Hydrogen', thinking: true, supportedThinkingLevels: ['low', 'high'] },
          ],
        },
      },
    })
    const modelGroup = runtimeModelGroupsForModel(ANTIGRAVITY_DEFAULT_MODEL, provider)
      .find((group) => group.id === provider)
    assert.equal(modelGroup?.defaultModelId, hydrogen)
    assert.deepEqual(modelGroup?.options.map((model) => model.label), ['Another model', 'Gemini 4 Hydrogen'])
    assert.equal(defaultNewtabModelOption(provider).id, hydrogen)
    assert.equal(newtabModelOptionForRuntimeModelId(provider, ANTIGRAVITY_DEFAULT_MODEL)?.id, hydrogen)
    assert.equal(newtabRuntimeModelId(provider), ANTIGRAVITY_DEFAULT_MODEL)
    assert.equal(newtabRuntimeModelId(provider, hydrogen, ANTIGRAVITY_DEFAULT_MODEL), hydrogen)
    assert.equal(runtimeModelForProvider(provider, ANTIGRAVITY_DEFAULT_MODEL), ANTIGRAVITY_DEFAULT_MODEL)
    assert.deepEqual(intelligenceOptionsForRuntimeModel(ANTIGRAVITY_DEFAULT_MODEL).map((option) => option.id), ['low', 'high'])
  } finally {
    applyRuntimeProviderModelsFromSettingsPreferences({})
  }
})

test('Codex promotes the current fallback models and preserves explicit legacy selections', () => {
  assert.deepEqual(
    primaryNewtabModelOptions(CODEX_BRIDGE_PROVIDER_ID).map((model) => model.label),
    ['GPT-6.2 Sol', 'GPT-6.2 Astra', 'GPT-6.1 Terra'],
  )
  const terra = resolveInitialRuntimeSelection({
    model: 'codex-bridge/gpt-6.1-terra', intelligenceLevel: 'ultra', speed: 'fast',
  })
  assert.equal(terra.model, 'codex-bridge/gpt-6.1-terra')
  assert.equal(terra.intelligenceLevel, 'ultra')
  assert.equal(terra.speed, 'fast')
  for (const model of ['gpt-6-astra', 'gpt-6.1-sol', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-6-luna']) {
    const selection = resolveInitialRuntimeSelection({ model: `codex-bridge/${model}` })
    assert.equal(selection.model, `codex-bridge/${model}`)
  }
})

test('initial runtime selection honors a valid declared model and clamps its settings', () => {
  const selection = resolveInitialRuntimeSelection({
    model: 'claude-code/fable-5',
    intelligenceLevel: 'xhigh',
    speed: 'fast',
  })

  assert.equal(selection.provider, CLAUDE_CODE_PROVIDER_ID)
  assert.equal(selection.model, 'claude-code/fable-5')
  assert.equal(selection.intelligenceLevel, 'xhigh')
  // Fable 5 has no fast mode; the last-used speed clamps to standard.
  assert.equal(selection.speed, 'standard')
})

test('Claude model selection follows the same canonical model when the auth lane changes', () => {
  const claudeCatalog = (
    credentialSource: 'claude-native-config' | 'claude-api-key',
    defaultModel: string,
    opusModel: string,
  ) => ({
    provider: CLAUDE_CODE_PROVIDER_ID,
    harnessId: 'claude-code',
    label: 'Claude Code',
    shortLabel: 'Claude',
    credentialSource,
    defaultModel,
    models: [
      {
        id: opusModel,
        runtimeModelId: opusModel.slice('claude-code/'.length),
        canonicalModelId: 'claude-opus-5-5',
        label: 'Opus 5.5',
        credentialSource,
      },
      {
        id: 'claude-code/sonnet',
        runtimeModelId: 'sonnet',
        canonicalModelId: 'claude-sonnet-5-5',
        label: 'Sonnet 5.5',
        credentialSource,
      },
    ],
  })

  try {
    applyRuntimeProviderModelsFromSettingsPreferences({
      agentHarnessRuntimeCatalogs: {
        [CLAUDE_CODE_PROVIDER_ID]: claudeCatalog(
          CLAUDE_CODE_NATIVE_CONFIG_CREDENTIAL_SOURCE,
          'claude-code/sonnet',
          'claude-code/opus',
        ),
      },
    })
    assert.equal(
      resolveInitialRuntimeSelection({ model: CLAUDE_CODE_DEFAULT_RUNTIME_MODEL_ID }).model,
      'claude-code/opus',
    )

    applyRuntimeProviderModelsFromSettingsPreferences({
      agentHarnessRuntimeCatalogs: {
        [CLAUDE_CODE_PROVIDER_ID]: claudeCatalog(
          CLAUDE_CODE_API_KEY_CREDENTIAL_SOURCE,
          'claude-code/opus[1m]',
          'claude-code/opus[1m]',
        ),
      },
    })
    assert.equal(
      resolveInitialRuntimeSelection({ model: CLAUDE_CODE_DEFAULT_RUNTIME_MODEL_ID }).model,
      'claude-code/opus[1m]',
    )
    assert.equal(
      runtimeModelForProvider(CLAUDE_CODE_PROVIDER_ID, 'claude-code/opus'),
      'claude-code/opus[1m]',
    )
    assert.equal(
      newtabRuntimeModelId(
        CLAUDE_CODE_PROVIDER_ID,
        'claude-code/opus',
        CLAUDE_CODE_DEFAULT_RUNTIME_MODEL_ID,
      ),
      'claude-code/opus[1m]',
    )
  } finally {
    applyRuntimeProviderModelsFromSettingsPreferences({})
  }
})

test('legacy Codex Sol selections migrate before renderer catalog validation', () => {
  const declared = resolveInitialRuntimeSelection({
    model: 'codex-bridge/gpt-5.6-radius',
  })
  assert.equal(declared.provider, 'codex-bridge')
  assert.equal(declared.model, 'codex-bridge/gpt-5.6-sol')

  const persisted = resolveRuntimeSelectionForConversation({
    provider: 'codex-bridge',
    model: 'codex-bridge/gpt-5.6-radius',
  })
  assert.equal(persisted.provider, 'codex-bridge')
  assert.equal(persisted.model, 'codex-bridge/gpt-5.6-sol')
})

test('initial runtime selection preserves Opus 5 max effort without leaking it to other models', () => {
  const opus5 = resolveInitialRuntimeSelection({
    model: 'claude-code/opus-5',
    intelligenceLevel: 'max',
    speed: 'fast',
  })
  assert.equal(opus5.model, 'claude-code/opus-5')
  assert.equal(opus5.intelligenceLevel, 'max')
  assert.equal(opus5.speed, 'fast')

  const opus48 = resolveInitialRuntimeSelection({
    model: 'claude-code/opus-4-8',
    intelligenceLevel: 'max',
  })
  assert.equal(opus48.model, 'claude-code/opus-4-8')
  assert.equal(opus48.intelligenceLevel, 'xhigh')

  const codex = resolveInitialRuntimeSelection({
    model: 'codex-bridge/gpt-5.5',
    intelligenceLevel: 'max',
  })
  assert.equal(codex.intelligenceLevel, 'xhigh')
})

test('initial runtime selection falls back when the declared model is not in a catalog', () => {
  const staleModel = resolveInitialRuntimeSelection({ model: 'claude-code/removed-model' })
  assert.equal(staleModel.model, CLAUDE_CODE_DEFAULT_RUNTIME_MODEL_ID)

  // Codex is a registered runtime catalog, so a declared codex model is honored.
  const codexModel = resolveInitialRuntimeSelection({ model: 'codex-bridge/gpt-5.5' })
  assert.equal(codexModel.provider, 'codex-bridge')
  assert.equal(codexModel.model, 'codex-bridge/gpt-5.5')

  // Pi models have no runtime catalog and fall back to the default harness.
  const piModel = resolveInitialRuntimeSelection({ model: PI_CODEX_DEFAULT_RUNTIME_MODEL_ID })
  assert.equal(piModel.provider, CLAUDE_CODE_PROVIDER_ID)
  assert.equal(piModel.model, CLAUDE_CODE_DEFAULT_RUNTIME_MODEL_ID)
})

test('new and inheriting chats fall back from a disconnected provider to a connected provider', () => {
  const statuses = agentAuthStatuses({
    [CLAUDE_CODE_PROVIDER_ID]: false,
    [CODEX_BRIDGE_PROVIDER_ID]: true,
    [CURSOR_AGENT_PROVIDER_ID]: false,
  })

  const initial = resolveInitialRuntimeSelection({
    model: 'claude-code/fable-5',
    intelligenceLevel: 'max',
  }, { agentAuthStatuses: statuses })
  assert.equal(initial.provider, CODEX_BRIDGE_PROVIDER_ID)
  assert.equal(initial.model, CODEX_BRIDGE_DEFAULT_RUNTIME_MODEL_ID)
  assert.equal(initial.intelligenceLevel, 'xhigh')

  const inheriting = resolveRuntimeSelectionForConversation(
    {
      provider: CLAUDE_CODE_PROVIDER_ID,
      model: CLAUDE_CODE_DEFAULT_RUNTIME_MODEL_ID,
    },
    null,
    'inheriting',
    { agentAuthStatuses: statuses },
  )
  assert.equal(inheriting.provider, CODEX_BRIDGE_PROVIDER_ID)
  assert.equal(inheriting.model, CODEX_BRIDGE_DEFAULT_RUNTIME_MODEL_ID)

  const scoped = resolveRuntimeSelectionForConversation(
    {
      provider: CLAUDE_CODE_PROVIDER_ID,
      model: CLAUDE_CODE_DEFAULT_RUNTIME_MODEL_ID,
    },
    null,
    'conversation-scoped',
    { agentAuthStatuses: statuses },
  )
  assert.equal(scoped.provider, CLAUDE_CODE_PROVIDER_ID)
  assert.equal(scoped.model, CLAUDE_CODE_DEFAULT_RUNTIME_MODEL_ID)
})

test('initial runtime selection stays stable before auth is known or when no provider is connected', () => {
  const optimistic = resolveInitialRuntimeSelection({ model: 'claude-code/fable-5' })
  assert.equal(optimistic.model, 'claude-code/fable-5')

  const disconnected = resolveInitialRuntimeSelection({ model: 'claude-code/fable-5' }, {
    agentAuthStatuses: agentAuthStatuses({
      [CLAUDE_CODE_PROVIDER_ID]: false,
      [CODEX_BRIDGE_PROVIDER_ID]: false,
      [CURSOR_AGENT_PROVIDER_ID]: false,
    }),
  })
  assert.equal(disconnected.model, 'claude-code/fable-5')
})

test('initial runtime selection seeds one shared permission mode for every provider', () => {
  const bypass = resolveInitialRuntimeSelection({
    model: 'claude-code/fable-5',
    permissions: 'bypass',
  })
  assert.equal(bypass.permissionMode, 'bypass')

  const manual = resolveInitialRuntimeSelection({
    model: 'codex-bridge/gpt-5.5',
    permissions: 'manual',
  })
  assert.equal(manual.permissionMode, 'ask')

  // Missing or invalid settings fall back to the hardcoded default.
  assert.equal(resolveInitialRuntimeSelection(null).permissionMode, 'default')
  assert.equal(
    resolveInitialRuntimeSelection({
      model: 'claude-code/fable-5',
      permissions: 'yolo',
    }).permissionMode,
    'default',
  )
})

test('permission mode is retained across provider and model switches', () => {
  const runtime = resolveBrowserShellRuntimeSelection({
    patch: {
      provider: CLAUDE_CODE_PROVIDER_ID,
      model: 'claude-code/fable-5',
      permissionMode: 'bypass',
    },
  })

  // Model-selection resolution applies the switch too.
  const switched = resolveBrowserShellRuntimeSelectionForModelSelection({
    runtime,
    selection: { model: 'codex-bridge/gpt-5.5', provider: 'codex-bridge' },
  })
  assert.equal(switched.provider, 'codex-bridge')
  assert.equal(switched.permissionMode, 'bypass')
})

test('unsupported providers clamp only their execution copy of the shared permission mode', () => {
  const claude = resolveBrowserShellRuntimeSelection({
    patch: {
      provider: CLAUDE_CODE_PROVIDER_ID,
      model: CLAUDE_CODE_DEFAULT_RUNTIME_MODEL_ID,
      permissionMode: 'ask',
    },
  })
  const cursor = resolveBrowserShellRuntimeSelectionForModelSelection({
    runtime: claude,
    selection: {
      model: CURSOR_AGENT_DEFAULT_RUNTIME_MODEL_ID,
      provider: CURSOR_AGENT_PROVIDER_ID,
    },
  })

  assert.equal(cursor.permissionMode, 'ask', 'conversation keeps the shared choice')
  assert.equal(
    runtimeSelectionForProviderExecution(cursor).permissionMode,
    'default',
    'Cursor receives its supported fallback',
  )

  const backToClaude = resolveBrowserShellRuntimeSelectionForModelSelection({
    runtime: cursor,
    selection: { model: CLAUDE_CODE_DEFAULT_RUNTIME_MODEL_ID, provider: CLAUDE_CODE_PROVIDER_ID },
  })
  assert.equal(backToClaude.permissionMode, 'ask', 'round trip restores the unchanged shared choice')
})

test('conversation runtime resolution seeds unpicked chats from declared defaults', () => {
  const declared = {
    model: 'codex-bridge/gpt-5.5',
    permissions: 'full' as const,
  }

  // No stored patch at all: the side-chat composer and send path track the
  // declared settings default, not the hardcoded bundled default.
  const unpicked = resolveRuntimeSelectionForConversation(undefined, declared)
  assert.equal(unpicked.provider, 'codex-bridge')
  assert.equal(unpicked.model, 'codex-bridge/gpt-5.5')
  assert.equal(unpicked.permissionMode, 'auto-approve')

  // A partial patch without a harness/model pick wins field-wise while the
  // rest keeps tracking the declared default.
  const permissionTweak = resolveRuntimeSelectionForConversation(
    { permissionMode: 'ask' },
    declared,
  )
  assert.equal(permissionTweak.provider, 'codex-bridge')
  assert.equal(permissionTweak.model, 'codex-bridge/gpt-5.5')
  assert.equal(permissionTweak.permissionMode, 'ask')

  // Same for an effort-only tweak (reducer-shaped: tweak + revision only):
  // model and permissions keep tracking settings.
  const effortTweak = resolveRuntimeSelectionForConversation(
    { intelligenceLevel: 'high', revision: 2 },
    declared,
  )
  assert.equal(effortTweak.model, 'codex-bridge/gpt-5.5')
  assert.equal(effortTweak.intelligenceLevel, 'high')
  assert.equal(effortTweak.permissionMode, 'auto-approve')
  assert.equal(effortTweak.revision, 2)

  // Once the first message scopes the conversation, its snapshot resolves
  // alone and declared defaults stop applying.
  const picked = resolveRuntimeSelectionForConversation(
    {
      provider: CLAUDE_CODE_PROVIDER_ID,
      model: CLAUDE_CODE_DEFAULT_RUNTIME_MODEL_ID,
      permissionMode: 'bypass',
    },
    declared,
    'conversation-scoped',
  )
  assert.equal(picked.provider, CLAUDE_CODE_PROVIDER_ID)
  assert.equal(picked.model, CLAUDE_CODE_DEFAULT_RUNTIME_MODEL_ID)
  assert.equal(picked.permissionMode, 'bypass')

  const changedDefaults = { ...declared, permissions: 'manual' as const }
  const inheritingAfterDefaultChange = resolveRuntimeSelectionForConversation(
    { intelligenceLevel: 'high' },
    changedDefaults,
    'inheriting',
  )
  assert.equal(inheritingAfterDefaultChange.permissionMode, 'ask')
  const inheritingHarnessChoice = resolveRuntimeSelectionForConversation(
    {
      provider: CLAUDE_CODE_PROVIDER_ID,
      model: CLAUDE_CODE_DEFAULT_RUNTIME_MODEL_ID,
    },
    changedDefaults,
    'inheriting',
  )
  assert.equal(inheritingHarnessChoice.permissionMode, 'ask', 'a model pick alone does not scope an empty chat')
  const scopedAfterDefaultChange = resolveRuntimeSelectionForConversation(
    picked,
    changedDefaults,
    'conversation-scoped',
  )
  assert.equal(scopedAfterDefaultChange.permissionMode, 'bypass')

  // No declaration degrades to the bundled default, exactly as before.
  const bare = resolveRuntimeSelectionForConversation(undefined, null)
  assert.equal(bare.provider, CLAUDE_CODE_PROVIDER_ID)
  assert.equal(bare.model, CLAUDE_CODE_DEFAULT_RUNTIME_MODEL_ID)
  assert.equal(bare.permissionMode, 'default')
})

test('settings preferences store validates the shared declared permission mode', () => {
  const snapshot = settingsPreferencesSnapshotFromPreferences({
    radiusChatDefaults: {
      model: 'claude-code/fable-5',
      permissions: 'full',
      agentNetworkAccess: {
        'codex-bridge': false,
        'claude-code': 'yes',
      },
    },
  })
  assert.deepEqual(snapshot.declaredChatDefaults, {
    model: 'claude-code/fable-5',
    permissions: 'full',
  })

  const invalid = settingsPreferencesSnapshotFromPreferences({
    radiusChatDefaults: { permissions: 'yolo' },
  })
  assert.equal(invalid.declaredChatDefaults, null)
})

test('browser-shell runtime selection defaults to the enabled Claude Code harness', () => {
  assert.equal(
    resolveBrowserShellRuntimeSelection().provider,
    CLAUDE_CODE_PROVIDER_ID,
  )
  assert.equal(
    resolveBrowserShellRuntimeSelection().model,
    CLAUDE_CODE_DEFAULT_RUNTIME_MODEL_ID,
  )
  assert.equal(
    resolveBrowserShellRuntimeSelection().credentialSource,
    CLAUDE_CODE_DEFAULT_CREDENTIAL_SOURCE,
  )
})

test('existing Pi runtime patches remain on the internal runtime', () => {
  const selection = resolveBrowserShellRuntimeSelection({
    patch: {
      provider: 'pi',
      model: PI_CODEX_DEFAULT_RUNTIME_MODEL_ID,
    },
  })

  assert.equal(selection.provider, 'pi')
  assert.equal(selection.model, PI_CODEX_DEFAULT_RUNTIME_MODEL_ID)
})

test('browser-shell runtime selection preserves Claude Code model overrides', () => {
  const selection = resolveBrowserShellRuntimeSelection({
    patch: {
      provider: CLAUDE_CODE_PROVIDER_ID,
      model: 'claude-code/sonnet-5',
      intelligenceLevel: 'xhigh',
      agentExecutionMode: 'project',
      chatMode: 'plan',
    },
  })

  assert.equal(selection.provider, CLAUDE_CODE_PROVIDER_ID)
  assert.equal(selection.model, 'claude-code/sonnet-5')
  assert.equal(selection.credentialSource, CLAUDE_CODE_DEFAULT_CREDENTIAL_SOURCE)
  assert.equal(selection.intelligenceLevel, 'xhigh')
  assert.equal(selection.chatMode, 'plan')
})

test('newtab model selection uses Claude runtime model ids instead of display labels', () => {
  // A stale pick from a disabled provider falls back to the catalog default.
  assert.equal(
    newtabRuntimeModelId(CLAUDE_CODE_PROVIDER_ID, PI_CODEX_DEFAULT_RUNTIME_MODEL_ID),
    CLAUDE_CODE_DEFAULT_RUNTIME_MODEL_ID,
  )
  // A valid pick wins; a valid seed is used when nothing is picked.
  assert.equal(
    newtabRuntimeModelId(CLAUDE_CODE_PROVIDER_ID, 'claude-code/fable-5', 'claude-code/sonnet-5'),
    'claude-code/fable-5',
  )
  assert.equal(
    newtabRuntimeModelId(CLAUDE_CODE_PROVIDER_ID, undefined, 'claude-code/sonnet-5'),
    'claude-code/sonnet-5',
  )
  assert.equal(
    defaultNewtabModelOption(CLAUDE_CODE_PROVIDER_ID).runtimeModelId,
    CLAUDE_CODE_DEFAULT_RUNTIME_MODEL_ID,
  )
  assert.ok(
    newtabModelOptions(CLAUDE_CODE_PROVIDER_ID)
      .some((model) => model.runtimeModelId === CLAUDE_CODE_DEFAULT_RUNTIME_MODEL_ID),
  )
  assert.ok(
    newtabModelOptions(CLAUDE_CODE_PROVIDER_ID)
      .some((model) => model.runtimeModelId === 'claude-code/fable-5'),
  )
})

test('settings preferences snapshot derives catalogs at the renderer boundary', () => {
  const snapshot = settingsPreferencesSnapshotFromPreferences({
    piRuntimeModelOverrides: {
      anthropic: [
        {
          modelId: 'claude-test',
          runtimeModelId: 'anthropic/claude-test',
          label: 'Claude Test',
        },
      ],
    },
  })

  assert.deepEqual(Object.keys(snapshot.piRuntimeModelOverrides), ['anthropic'])
  assert.deepEqual(snapshot.agentHarnessRuntimeCatalogs, {})
  assert.deepEqual(snapshot.agentHarnessModelCatalogs, {})
  assert.equal(
    settingsPreferencesRuntimeSignature(snapshot),
    JSON.stringify([
      snapshot.piRuntimeModelOverrides,
      snapshot.agentHarnessRuntimeCatalogs,
      snapshot.declaredChatDefaults,
      snapshot.chatLastUsedRuntime,
    ]),
  )
})

test('the model picker groups models by visible harness and keeps the internal Pi runtime out', () => {
  const groups = runtimeModelGroupsForModel('')
  assert.deepEqual(
    groups.map((group) => [group.provider, group.label]),
    [
      [CLAUDE_CODE_PROVIDER_ID, 'Claude Code'],
      [CODEX_BRIDGE_PROVIDER_ID, 'Codex'],
      [CURSOR_AGENT_PROVIDER_ID, 'Cursor'],
    ],
  )
  for (const group of groups) {
    assert.ok(group.options.length > 0, `${group.label} lists its models`)
    assert.ok(group.options.every((option) => option.id.startsWith(`${group.provider}/`)), `${group.label} lists only its own models`)
  }

  const harnesses = groups.map((group) => group.provider)
  try {
    applyRuntimeProviderModelsFromSettingsPreferences({
      agentHarnessRuntimeCatalogs: {
        pi: { provider: 'pi', label: 'Pi', defaultModel: 'pi/internal', models: [{ id: 'pi/internal', label: 'Internal' }] },
      },
    })
    assert.deepEqual(runtimeModelGroupsForModel('').map((group) => group.provider), harnesses)
  } finally {
    applyRuntimeProviderModelsFromSettingsPreferences({})
  }
})

test('plan mode is offered only for harnesses whose catalog declares it', () => {
  const provider = 'antigravity'
  const model = `${provider}/plan-probe`
  const catalog = { provider, label: 'Antigravity', defaultModel: model, models: [{ id: model, label: 'Probe' }] }
  try {
    applyRuntimeProviderModelsFromSettingsPreferences({
      agentHarnessRuntimeCatalogs: { [provider]: { ...catalog, chatModes: ['agent'] } },
    })
    assert.equal(isPlanModeAvailableForRuntimeModel(model), false)
    applyRuntimeProviderModelsFromSettingsPreferences({
      agentHarnessRuntimeCatalogs: { [provider]: { ...catalog, chatModes: ['agent', 'plan'] } },
    })
    assert.equal(isPlanModeAvailableForRuntimeModel(model), true)
  } finally {
    applyRuntimeProviderModelsFromSettingsPreferences({})
  }

  for (const bundled of [CLAUDE_CODE_PROVIDER_ID, CODEX_BRIDGE_PROVIDER_ID, CURSOR_AGENT_PROVIDER_ID]) {
    assert.equal(isPlanModeAvailableForRuntimeModel(defaultNewtabModelOption(bundled).runtimeModelId), true, bundled)
  }
  assert.equal(chatModeForLabel('Agent'), 'agent')
  assert.equal(chatModeForLabel('Plan'), 'plan')
})

test('the provider menu is built from the runtime catalog: one titled, iconed entry per visible harness', () => {
  const bundled = [
    [CLAUDE_CODE_PROVIDER_ID, 'Claude Code'],
    [CODEX_BRIDGE_PROVIDER_ID, 'Codex'],
    [CURSOR_AGENT_PROVIDER_ID, 'Cursor'],
  ]
  const menu = () => providerOptionsForRuntimeCatalog().map((option) => [option.id, option.label])
  assert.deepEqual(menu(), bundled)
  assert.ok(providerOptionsForRuntimeCatalog().every((option) => isValidElement(option.icon)), 'every harness has an icon')

  const model = 'antigravity/menu-probe'
  try {
    applyRuntimeProviderModelsFromSettingsPreferences({
      agentHarnessRuntimeCatalogs: {
        antigravity: { provider: 'antigravity', label: 'Antigravity', defaultModel: model, models: [{ id: model, label: 'Probe' }] },
        pi: { provider: 'pi', label: 'Pi', defaultModel: 'pi/internal', models: [{ id: 'pi/internal', label: 'Internal' }] },
      },
    })
    assert.deepEqual(menu(), [...bundled, ['antigravity', 'Antigravity']], 'a harness the host adds appears; the internal Pi runtime does not')
  } finally {
    applyRuntimeProviderModelsFromSettingsPreferences({})
  }
  assert.deepEqual(menu(), bundled)
})

test('the model menu stamps every option with the harness and icon of its group', () => {
  const groups = modelGroupsForRuntimeModel('')
  assert.deepEqual(groups.map((group) => group.id), [CLAUDE_CODE_PROVIDER_ID, CODEX_BRIDGE_PROVIDER_ID, CURSOR_AGENT_PROVIDER_ID])
  for (const group of groups) {
    assert.ok(isValidElement(group.icon), `${group.label} has an icon`)
    assert.ok(group.options.length > 0, `${group.label} lists its models`)
    for (const option of group.options) {
      assert.equal(option.provider, group.id, option.id)
      assert.equal(option.icon, group.icon, option.id)
    }
  }
})

test('the chat mode menu always offers Agent and enables Plan only for a harness whose catalog declares it', () => {
  const provider = 'antigravity'
  const model = `${provider}/mode-probe`
  const catalog = { provider, label: 'Antigravity', defaultModel: model, models: [{ id: model, label: 'Probe' }] }
  const modes = () => chatModeOptionsForProvider(provider).map((option) => [option.id, option.label, option.disabled === true])
  try {
    applyRuntimeProviderModelsFromSettingsPreferences({ agentHarnessRuntimeCatalogs: { [provider]: { ...catalog, chatModes: ['agent'] } } })
    assert.deepEqual(modes(), [['agent', 'Agent', false], ['plan', 'Plan', true]])
    applyRuntimeProviderModelsFromSettingsPreferences({ agentHarnessRuntimeCatalogs: { [provider]: { ...catalog, chatModes: ['agent', 'plan'] } } })
    assert.deepEqual(modes(), [['agent', 'Agent', false], ['plan', 'Plan', false]])
  } finally {
    applyRuntimeProviderModelsFromSettingsPreferences({})
  }
})
