import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'

import '../helpers/electron.ts'
import { getDefaultSkillPaths } from '../../src/main/lib/skills/default-skills.ts'
import {
  BROWSER_HARNESS_CONTEXT_MESSAGE,
  COMMIT_ATTRIBUTION_INSTRUCTIONS,
  PLAN_MODE_CONTEXT_MESSAGE,
} from '../../src/main/lib/pi/runtime-extension/policies/plan-mode.ts'
import {
  BROWSER_HARNESS_TOOL_NAMES,
  isBrowserHarnessToolName,
} from '../../src/main/lib/pi/runtime-extension/tools/tool-names.ts'
import { PI_CUSTOM_PROVIDER_ROW, PI_INFERENCE_PROVIDERS } from '../../src/shared/pi/inference-providers.ts'

const { PI_CODING_AGENT_VERSION } = await import('../../src/main/lib/pi/pi-cli.ts')

const repoRoot = join(import.meta.dirname, '../../..')
const defaultSkill = (id: string) => readFile(join(repoRoot, 'radius/assets/default-skills', id, 'SKILL.md'), 'utf8')

test('Radius packages runtime dependencies used by production main-process agents', async () => {
  const packageJson = JSON.parse(
    await readFile(join(repoRoot, 'radius/package.json'), 'utf8'),
  ) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }
  const builder = await readFile(join(repoRoot, 'radius/electron-builder.yml'), 'utf8')
  const lockfile = await readFile(join(repoRoot, 'pnpm-lock.yaml'), 'utf8')
  const radiusImporter = lockfile.match(/^ {2}radius:\n([\s\S]*?)(?=^ {2}\S|\npackages:)/m)?.[1] ?? ''
  const piCodingAgentVersion = packageJson.dependencies?.['@earendil-works/pi-coding-agent']

  assert.equal(piCodingAgentVersion, '0.79.1')
  assert.equal(PI_CODING_AGENT_VERSION, piCodingAgentVersion)
  assert.equal(packageJson.dependencies?.['@earendil-works/pi-ai'], '0.79.1')
  assert.equal(packageJson.dependencies?.['better-sqlite3'], undefined)
  assert.equal(packageJson.dependencies?.['rope-sequence'], undefined)
  assert.equal(packageJson.devDependencies?.['@types/better-sqlite3'], undefined)
  assert.equal(packageJson.devDependencies?.['@types/diff'], undefined)
  assert.match(builder, /node_modules\/@earendil-works\/pi-coding-agent\/\*\*/)
  assert.match(builder, /node_modules\/@earendil-works\/pi-agent-core\/\*\*/)
  assert.match(builder, /node_modules\/@earendil-works\/pi-ai\/\*\*/)
  assert.doesNotMatch(builder, /resources\/bin\/agents/)
  assert.doesNotMatch(builder, /resources\/codex|resources\/claude-code/)
  assert.match(builder, /resources\/agent-binaries\.yaml/)
  assert.match(builder, /mac:\n(?:[\s\S]*?\n)? {2}icon: resources\/build\/icons\/radius-prod\.icns/)
  assert.match(builder, /dmg:\n(?:[\s\S]*?\n)? {2}icon: resources\/build\/icons\/radius-prod\.icns/)
  assert.match(
    radiusImporter,
    /'@earendil-works\/pi-coding-agent':[\s\S]*specifier: 0\.79\.1/,
  )
  assert.match(
    radiusImporter,
    /'@earendil-works\/pi-ai':[\s\S]*specifier: 0\.79\.1/,
  )
  assert.doesNotMatch(radiusImporter, /better-sqlite3/)
  assert.doesNotMatch(radiusImporter, /rope-sequence/)

  const tsconfig = await readFile(join(repoRoot, 'radius/tsconfig.node.json'), 'utf8')
  assert.doesNotMatch(tsconfig, /agent-versions\.json/)
})

test('the agent host is built as its own main entry, and source-only packages are bundled', async () => {
  const viteConfig = await readFile(join(repoRoot, 'radius/electron.vite.config.ts'), 'utf8')
  const viteAliases = await readFile(join(repoRoot, 'radius/build/radius-vite-aliases.ts'), 'utf8')

  assert.match(viteConfig, /'agent-host': resolve\(__dirname, 'src\/main\/lib\/agent-runtime\/host\/agent-host-entry\.ts'\)/)
  assert.match(viteConfig, /const bundledMainDeps = \[[\s\S]*'@sandbox-technologies\/release-kit'[\s\S]*'@inspector\/chat-core'[\s\S]*'@inspector\/contracts'[\s\S]*\]/)
  assert.match(viteConfig, /externalizeDepsPlugin\(\{ exclude: bundledMainDeps \}\)/)
  const preload = viteConfig.slice(viteConfig.indexOf('\n  preload: {'), viteConfig.indexOf('\n  renderer: {'))
  assert.match(preload, /isolatedEntries: true/)
  assert.match(preload, /externalizeDeps: false/)
  assert.doesNotMatch(preload, /externalizeDepsPlugin\(/)
  assert.match(viteConfig, /RADIUS_VITE_RESOLVE_EXTENSIONS/)
  assert.match(viteAliases, /@inspector\/chat-core\/agent\/browser-harness/)
  assert.match(viteAliases, /RADIUS_VITE_RESOLVE_EXTENSIONS = \['\.tsx', '\.ts', '\.jsx', '\.js', '\.mjs', '\.json'\]/)
})

test('Pi announces the six browser harness tools and none of the retired ones', () => {
  assert.deepEqual([...BROWSER_HARNESS_TOOL_NAMES], [
    'browser_observe',
    'browser_navigate',
    'browser_tabs',
    'browser_claim_tab',
    'browser_run',
    'browser_save_skill',
  ])
  for (const retired of ['browser_click', 'browser_visible_dom', 'done']) assert.equal(isBrowserHarnessToolName(retired), false)
})

test('the Pi runtime extension loads its browser harness, plan mode and commit attribution prompts', () => {
  assert.match(BROWSER_HARNESS_CONTEXT_MESSAGE, /Follow the injected Browser Harness system skill/)
  assert.doesNotMatch(BROWSER_HARNESS_CONTEXT_MESSAGE, /The efficient default path is browser_run/)
  assert.ok(PLAN_MODE_CONTEXT_MESSAGE.trim())
  assert.match(COMMIT_ATTRIBUTION_INSTRUCTIONS, /Git commit attribution/)
  assert.match(COMMIT_ATTRIBUTION_INSTRUCTIONS, /preserve the user's configured Git author and committer metadata/)
  assert.match(COMMIT_ATTRIBUTION_INSTRUCTIONS, /Co-authored-by: Radius Browser <noreply@radiusbrowser\.com>/)
})

test('Radius ships the default skills Pi loads, with the browser harness skill owning its operating guidance', async () => {
  const shipped = getDefaultSkillPaths().map(path => basename(dirname(path)))
  for (const id of ['captcha-solver', 'radius-browser-harness', 'radius-introduction', 'radius-cli', 'radius-project-settings']) {
    assert.ok(shipped.includes(id), `${id} is a default skill`)
  }

  const browserHarness = await defaultSkill('radius-browser-harness')
  assert.match(browserHarness, /name: radius-browser-harness/)
  assert.match(browserHarness, /tools:\n {2}- browser_observe[\s\S]* {2}- web_search[\s\S]* {2}- figma_copy_svg/)
  assert.match(browserHarness, /## Browser Harness/)
  assert.match(browserHarness, /## Sharing progress updates/)
  assert.match(browserHarness, /Prefer browser_run as the efficient Radius path/)
  assert.match(browserHarness, /Use existing browser authentication when available/)

  const captchaSolver = await defaultSkill('captcha-solver')
  assert.match(captchaSolver, /name: captcha-solver/)
  assert.match(captchaSolver, /Use the `captcha` global in REPL/)
  const introduction = await defaultSkill('radius-introduction')
  assert.match(introduction, /name: radius-introduction/)
  assert.match(introduction, /radius group create "Radius CLI Demo"/)
  assert.match(introduction, /--background/)
  const cli = await defaultSkill('radius-cli')
  assert.match(cli, /name: radius-cli/)
  assert.match(cli, /REVISION_CONFLICT/)
  const projectSettings = await defaultSkill('radius-project-settings')
  assert.match(projectSettings, /name: radius-project-settings/)
  assert.match(projectSettings, /\.radius\/settings\.local\.toml/)

  const electronBuilder = await readFile(join(repoRoot, 'radius/electron-builder.yml'), 'utf8')
  assert.match(electronBuilder, /- from: assets\s+to: assets\s+filter:\s+- '\*\*\/\*'/)
})

test('Settings offers the Codex account, Copilot, Azure, Bedrock and custom inference providers', () => {
  const labels = PI_INFERENCE_PROVIDERS.map(provider => provider.label)
  for (const label of ['Codex account', 'GitHub Copilot', 'Amazon Bedrock']) assert.ok(labels.includes(label), label)
  assert.ok(PI_INFERENCE_PROVIDERS.some(provider => provider.id === 'azure-openai-responses'))
  assert.equal(PI_CUSTOM_PROVIDER_ROW.label, 'Custom Providers')
})
