import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

const repoRoot = resolve(import.meta.dirname, '../..')

function readMainOmnibarOverlaySource(): string {
  return readFileSync(
    resolve(repoRoot, 'src/main/features/navigation/omnibar-overlay.ts'),
    'utf8',
  )
}

function readContractsSource(): string {
  return readFileSync(
    resolve(repoRoot, 'src/shared/omnibar-overlay/contracts.ts'),
    'utf8',
  )
}

function readSource(relativePath: string): string {
  return readFileSync(resolve(repoRoot, relativePath), 'utf8')
}

test('the omnibar retries a negative preload check after native chrome attaches', async () => {
  const source = readSource('src/preload/lib/browser-shell.ts')
  const start = source.indexOf('let omnibarOverlayAvailabilityPromise')
  const end = source.indexOf('const captureProductAnalyticsEvent', start)
  assert.ok(start >= 0 && end > start)
  const { outputText } = ts.transpileModule(source.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  })
  let attached = false
  let checks = 0
  const context = {
    OMNIBAR_OVERLAY_AVAILABILITY_CHANNEL: 'availability',
    ipcRenderer: {
      invoke: async () => {
        checks += 1
        return attached
      },
    },
  }
  const getAvailability = runInNewContext(
    `${outputText}\ngetOmnibarOverlayAvailability`, context,
  ) as () => boolean | Promise<boolean>

  assert.equal(await getAvailability(), false)
  assert.equal(checks, 1, 'preload and concurrent requests share a check')
  attached = true
  assert.equal(await getAvailability(), true)
  assert.equal(getAvailability(), true, 'a successful check is cached synchronously')
  assert.equal(checks, 2)
})

test('native omnibar overlay width is capped by the window, not a fixed 1200px max', () => {
  const source = readMainOmnibarOverlaySource()

  assert.match(source, /function sanitizeRequest\(\s*request: OmnibarOverlayShowRequest,\s*maxAnchorWidth = 4096,/)
  assert.match(source, /const maxWidth = Number\.isFinite\(maxAnchorWidth\)/)
  assert.match(source, /Math\.min\(maxWidth, Math\.round\(anchor\.width\)\)/)
  assert.match(source, /sanitizeRequest\(\s*rawRequest,\s*sourceWindow\.getContentBounds\(\)\.width,/)
  assert.match(source, /selectInitialText: request\?\.selectInitialText === false \? false : true/)
  assert.match(source, /initialSelectionStart:/)
  assert.match(source, /targetTabId/)
  assert.match(source, /targetCellId/)
  assert.match(source, /sourceNativeLayoutRevision/)
  assert.doesNotMatch(source, /Math\.min\(1200, Math\.round\(anchor\.width\)\)/)
})

test('native omnibar overlay update payload carries selection and default metadata', () => {
  const source = readMainOmnibarOverlaySource()
  const contracts = readContractsSource()

  assert.match(contracts, /export interface OmnibarOverlaySelection/)
  assert.match(contracts, /state: 'normal' \| 'keyword' \| 'action'/)
  assert.match(contracts, /selection\?: OmnibarOverlaySelection \| null/)
  assert.match(contracts, /defaultIndex\?: number \| null/)
  assert.match(source, /function sanitizeSelection\(rawSelection: unknown\): OmnibarOverlaySelection \| null/)
  assert.match(source, /function sanitizeDefaultIndex\(rawDefaultIndex: unknown\): number \| null/)
  assert.match(source, /const selection = sanitizeSelection\(request\?\.selection\)/)
  assert.match(source, /const defaultIndex = sanitizeDefaultIndex\(request\?\.defaultIndex\)/)
  assert.match(source, /selection,\s*defaultIndex,/)
})

test('Swift-owned omnibar updates and hides do not depend on the legacy addon', () => {
  const source = readMainOmnibarOverlaySource()

  assert.match(source, /const presenter = activePresenters\.get\(promptId\)/)
  assert.match(source, /presenter\.kind === 'swift' && !nativeShellBridge\.isOmniboxAvailable\(\)/)
  assert.match(source, /presenter\.kind === 'objective-c' && !bridge\.isAvailable\(\)/)
  assert.doesNotMatch(
    source,
    /OMNIBAR_OVERLAY_UPDATE_CHANNEL[\s\S]{0,180}if \(!bridge\.isAvailable\(\)\) return false/,
  )
  assert.doesNotMatch(
    source,
    /OMNIBAR_OVERLAY_HIDE_CHANNEL[\s\S]{0,180}if \(!bridge\.isAvailable\(\)\)/,
  )
})

test('the integrated Swift omnibar is default with an explicit legacy opt-out', () => {
  const source = readMainOmnibarOverlaySource()
  const contracts = readContractsSource()

  assert.match(source, /const value = process\.env\.RADIUS_SWIFT_OMNIBAR\?\.trim\(\)\.toLowerCase\(\)/)
  assert.match(source, /return value !== '0' && value !== 'false'/)
  assert.match(source, /nativeShellId && nativeShellBridge\.isOmniboxAvailable\(\)/)
  assert.match(contracts, /anchorRect\?: \{/)
  assert.match(source, /function hasUsableLegacyAnchorRect\(request: OmnibarOverlayShowRequest\)/)
  assert.match(source, /!useSwiftPresenter &&[\s\S]{0,120}!hasLegacyFallbackPresentation/)
  assert.match(
    source,
    /response\.action === 'fallback' &&[\s\S]{0,160}hasLegacyFallbackPresentation/,
  )
})

test('native omnibar overlay can submit extension actions and visible deletion affordances', () => {
  const contracts = readContractsSource()
  const nativeBridge = readSource(
    'src/main/features/navigation/native-omnibar-overlay-bridge.ts',
  )
  const nativePayload = readSource(
    'src/main/features/navigation/omnibar-native-payload.ts',
  )
  const addressBar = readSource(
    'src/renderer/features/navigation/components/address-bar.tsx',
  )
  const controller = readSource(
    'src/shared/navigation/omnibox/session-controller.ts',
  )
  const windowController = readSource(
    'src/renderer/features/navigation/services/renderer-omnibox-window-controller.ts',
  )
  const actionService = readSource(
    'src/shared/navigation/omnibox/action-service.ts',
  )
  const submissionService = readSource(
    'src/shared/navigation/omnibox/submission-service.ts',
  )
  const nativeOverlay = readSource(
    'native/macos-omnibar-overlay/src/omnibar_overlay_bridge.mm',
  )
  const mainIndex = readSource('src/main/index.ts')
  const tabSwitcher = readSource('src/main/features/tabs/tab-switcher.ts')

  assert.match(contracts, /export interface OmnibarOverlaySelectedSuggestion \{[\s\S]*?actionIndex\?: number/)
  assert.match(contracts, /tabSwitchConfirmed\?: boolean/)
  assert.match(nativeBridge, /parseNativeOmnibarResponse/)
  assert.match(nativePayload, /typeof candidate\.actionIndex === 'number'/)
  assert.match(nativePayload, /candidate\.tabSwitchConfirmed === true/)
  assert.match(nativePayload, /\.\.\.\(actionIndex !== undefined \? \{ actionIndex \} : \{\}\)/)
  assert.match(nativePayload, /\.\.\.\(tabSwitchConfirmed \? \{ tabSwitchConfirmed \} : \{\}\)/)
  assert.match(addressBar, /nativeOmniboxWindowController\.update\(nativeOmniboxSurfaceOwner/)
  assert.match(windowController, /onResponse: async \(response\) => \{[\s\S]{0,700}await this\.session\.handleResponse\(promptId, response\)/)
  assert.match(controller, /this\.dependencies\.submission\.submit\(\{/)
  assert.match(submissionService, /actionIndex: options\.response\.selectedSuggestion\?\.actionIndex/)
  assert.match(submissionService, /options\.response\.selectedSuggestion\?\.tabSwitchConfirmed === true/)
  assert.match(submissionService, /this\.actions\.executeSelectionAction\(\{/)
  assert.match(actionService, /actionIndex !== undefined && selection/)
  assert.match(actionService, /api\.executeAction\(\{ \.\.\.selection, actionIndex \}\)/)
  assert.match(nativeOverlay, /@property\(nonatomic, copy\) void \(\^onActionClick\)\(NSInteger actionIndex\)/)
  assert.match(nativeOverlay, /@property\(nonatomic, copy\) void \(\^onDeleteClick\)\(void\)/)
  assert.match(nativeOverlay, /actionSuggestion\[@"actionIndex"\] = @\(actionIndex\)/)
  assert.match(nativeOverlay, /actionSuggestion\[@"tabSwitchConfirmed"\] = @YES/)
  assert.match(nativeOverlay, /payload\[@"actionIndex"\] = @\(\[actionIndex integerValue\]\)/)
  assert.match(nativeOverlay, /payload\[@"tabSwitchConfirmed"\] = @YES/)
  assert.match(nativeOverlay, /_deleteButton\.action = @selector\(omnibarDeleteButtonPressed:\)/)
  assert.match(mainIndex, /ExperimentalOmniboxLabs/)
  assert.match(tabSwitcher, /parsed\.protocol === 'chrome-extension:'/)
  assert.match(tabSwitcher, /nativeImage\.createFromBuffer\(buffer\)/)
})

test('native omnibar keyword scope label refreshes from active keyword-mode results', () => {
  const controller = readSource(
    'src/shared/navigation/omnibox/session-controller.ts',
  )
  const queryState = readSource(
    'src/shared/navigation/omnibox/query-state-service.ts',
  )
  const resultMapper = readSource(
    'src/shared/navigation/omnibox/result-mapper.ts',
  )
  const swiftSession = readSource(
    'native/macos-native-browser-shell/src/swift/Sources/RadiusNativeTabs/RadiusNativeOmniboxSession.swift',
  )
  const nativeOverlay = readSource(
    'native/macos-omnibar-overlay/src/omnibar_overlay_bridge.mm',
  )

  assert.match(resultMapper, /export function isExtensionOmniboxSuggestion/)
  assert.match(queryState, /function keywordHintMatchesValue/)
  assert.match(queryState, /suggestion\.fillIntoEdit === value && normalizedKeyword === normalizedPrefix/)
  assert.doesNotMatch(queryState, /suggestion\.fillIntoEdit && suggestion\.fillIntoEdit === value\) return true/)
  assert.match(queryState, /return candidates\.find\(isExtensionOmniboxSuggestion\) \?\? candidates\[0\] \?\? null/)
  assert.match(queryState, /export function shouldProbeNativeSpaceKeywordMode/)
  assert.match(queryState, /function keywordModeSuggestionMatchesPrefix/)
  assert.match(queryState, /function keywordModeSuggestionForPrefix/)
  assert.match(queryState, /candidate\.type !== 'keyword-scope-placeholder'/)
  assert.match(queryState, /const nativeKeywordModeSuggestion = shouldProbeNativeSpaceKeywordMode\(value\)/)
  assert.match(queryState, /label: scopeLabel\(nativeKeywordModeSuggestion\)/)
  assert.match(queryState, /function extensionScopeLabel/)
  assert.match(queryState, /if \(extensionLabel\) return extensionLabel/)
  assert.match(queryState, /const titleSearchTarget = suggestion\.title\n\s+\.match\(\/\^Search/)
  assert.match(queryState, /extensionLabel \|\|\n\s+suggestion\.keywordPlaceholder/)
  assert.match(resultMapper, /const keywordLabel = isExtensionItem\n\s+\? item\.description \|\| item\.keywordPlaceholder \|\| item\.keyword/)
  assert.match(queryState, /private refreshKeywordModeLabelFromSuggestions/)
  assert.match(queryState, /private adoptKeywordModeFromSuggestions/)
  assert.match(queryState, /syncKeywordModeFromSuggestions\(/)
  assert.match(queryState, /label: scopeLabel\(suggestion\)/)
  assert.match(queryState, /this\.keywordModeValue = \{ \.\.\.keywordMode, label \}/)
  assert.match(queryState, /const shouldProbeSpaceKeyword =/)
  assert.match(queryState, /shouldProbeNativeSpaceKeywordMode\(params\.input\)/)
  assert.match(queryState, /shouldProbeSpaceKeyword \? 'space-at-end' : undefined/)
  assert.match(controller, /let next = await this\.mapResult\(active, result, input\)/)
  assert.match(controller, /next = this\.dependencies\.queryState\.syncKeywordModeFromSuggestions\(/)
  assert.match(controller, /let next = await this\.mapResult\(active, result, input, true\)/)
  assert.match(swiftSession, /public let scopeActive: Bool/)
  assert.match(swiftSession, /private func spaceActivatedScope/)
  assert.match(swiftSession, /keywordModeEntryMethod = "space-at-end"/)
  assert.match(nativeOverlay, /- \(BOOL\)isExtensionOmniboxSuggestion:/)
  assert.match(nativeOverlay, /if \(extensionSubject\.length > 0\) return extensionSubject;/)
  assert.match(nativeOverlay, /- \(NSString\*\)scopeSubjectFromSearchTitle:/)
  assert.match(nativeOverlay, /- \(NSDictionary\*\)keywordHintSuggestionForActivation/)
  assert.match(nativeOverlay, /\[self isExtensionOmniboxSuggestion:candidate\]\) return candidate/)
})
