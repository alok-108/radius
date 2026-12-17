import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  evaluateUpdatePolicy,
  parseReleaseKitDesktopUpdatePolicyResponse,
  releaseKitProduct,
} from '@sandbox-technologies/release-kit/desktop'
import { createReleaseKitElectronProductUpdates } from '@sandbox-technologies/release-kit/electron'
import { randomUUID } from 'node:crypto'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

function readSource(relativePath) {
  return readFileSync(resolve(repoRoot, relativePath), 'utf8')
}

function createRadiusReleaseKitProduct() {
  return releaseKitProduct({
    key: 'radiusbrowser',
    appId: 'radiusbrowser',
    displayName: 'Radius Browser',
    productName: 'Radius',
    // Runtime cleanup addresses launchd by bundle ID, independently of the
    // fake filesystem paths. Never let a test address the installed Radius job.
    bundleId: `com.inspector.radius-update-test.${randomUUID()}`,
    channels: {
      stable: { public: true, requireConfirmation: true },
      nightly: { public: true },
      internal: { public: false },
    },
  })
}

function createFakeAutoUpdater() {
  const handlers = new Map()
  const calls = []
  const feeds = []
  const emit = (event, ...args) => {
    for (const handler of handlers.get(event) ?? []) handler(...args)
  }
  const updater = {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    autoRunAppAfterInstall: false,
    logger: null,
    downloadVersion: undefined,
    updateInfoVersion: undefined,
    squirrelDownloadedUpdate: null,
    setFeedURL(feed) {
      feeds.push(feed)
    },
    async checkForUpdates() {
      calls.push('check')
    },
    async getUpdateInfoAndProvider() {
      calls.push('get-info')
      return {
        info: {
          version: this.updateInfoVersion ?? this.downloadVersion,
          files: [],
        },
        provider: {
          resolveFiles() {
            return []
          },
        },
      }
    },
    async downloadUpdate() {
      calls.push('download')
      this.squirrelDownloadedUpdate = { version: this.downloadVersion }
      emit('download-progress', { percent: 100, transferred: 100, total: 100 })
      emit('update-downloaded', { version: this.downloadVersion })
    },
    quitAndInstall(isSilent, isForceRunAfter) {
      calls.push(`quit:${isSilent}:${isForceRunAfter}`)
    },
    on(event, handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler])
    },
  }
  return { updater, calls, feeds }
}

const wait = (ms) => new Promise((resolve) => globalThis.setTimeout(resolve, ms))

async function waitForCall(calls, expected, timeoutMs = 2_000) {
  const startedAt = Date.now()
  while (!calls.includes(expected)) {
    if (Date.now() - startedAt > timeoutMs) {
      assert.fail(`Timed out waiting for ${expected}; saw ${calls.join(', ')}`)
    }
    await wait(25)
  }
}

test('Radius build metadata loads through the packaged ReleaseKit SDK export', () => {
  const packageMetadata = JSON.parse(readSource('package.json'))
  assert.match(packageMetadata.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)

  const result = spawnSync(resolve(repoRoot, 'node_modules/.bin/tsx'), [
    '-e',
    `
      async function main() {
        const { readRadiusBrowserBuildMetadata } = await import('./build/radius-build-metadata.ts')
        const metadata = readRadiusBrowserBuildMetadata({
          name: 'radiusbrowser',
          version: ${JSON.stringify(packageMetadata.version)},
          releaseKit: {
            lane: 'production',
            channel: 'stable'
          }
        }, { isPackaged: true })
        if (metadata.appId !== 'radiusbrowser') throw new Error('unexpected appId ' + metadata.appId)
        if (metadata.releaseKitUrl !== 'https://release-kit.dev') throw new Error('unexpected releaseKitUrl ' + metadata.releaseKitUrl)
        if (metadata.releaseChannel !== 'stable') throw new Error('unexpected releaseChannel ' + metadata.releaseChannel)
      }
      main().catch((error) => {
        console.error(error)
        process.exitCode = 1
      })
    `,
  ], {
    cwd: repoRoot,
    encoding: 'utf8',
  })

  assert.equal(result.status, 0, [result.stdout, result.stderr].filter(Boolean).join('\n'))
})

test('Radius 0.1.17 packaged updater path hands ReleaseKit policy feeds to electron-updater', async () => {
  const feedUrl = 'https://release-kit.dev/fixtures/radiusbrowser-0.1.18/latest-mac.yml'
  const policyRequests = []
  const updater = {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    autoRunAppAfterInstall: false,
    logger: null,
    feed: null,
    checks: 0,
    setFeedURL(feed) {
      this.feed = feed
    },
    async checkForUpdates() {
      this.checks += 1
      return {}
    },
    async downloadUpdate() {
      throw new Error('downloadUpdate should wait for an explicit user action')
    },
    quitAndInstall() {},
    on() {},
  }
  const product = createRadiusReleaseKitProduct()

  const updates = createReleaseKitElectronProductUpdates(product, {
    app: {
      isPackaged: true,
      getPath: () => tmpdir(),
    },
    autoUpdater: updater,
    state: {
      buildMetadata: {
        schemaVersion: 1,
        appId: 'radiusbrowser',
        releaseLane: 'production',
        releaseChannel: 'stable',
        releaseKitUrl: 'https://release-kit.dev',
        updateChecksEnabled: true,
      },
      currentVersion: () => '0.1.17',
      getInstallId: () => 'radius-test-install',
      platform: 'darwin',
      arch: 'arm64',
    },
    preferences: {
      getChannel: () => 'stable',
    },
    releaseKitClient: {
      async fetchPolicy(request) {
        policyRequests.push(request)
        return {
          status: 'optional-update',
          appId: 'radiusbrowser',
          currentVersion: request.currentVersion,
          version: '0.1.18',
          channel: 'stable',
          platform: 'darwin',
          arch: 'arm64',
          feedUrl,
          message: 'Update available.',
        }
      },
      async tryReportEvent() {
        return { ok: true }
      },
    },
    logger: {
      info() {},
      warn() {},
    },
    startupDelayMs: 60_000,
    checkIntervalMs: 60_000,
  })

  let result
  try {
    updates.start()
    result = await updates.checkManually({ showNativePrompt: false })
  } finally {
    updates.stop()
  }

  assert.equal(result.ok, true)
  assert.equal(policyRequests.length, 1)
  assert.equal(policyRequests[0].appId, 'radiusbrowser')
  assert.equal(policyRequests[0].currentVersion, '0.1.17')
  assert.deepEqual(updater.feed, {
    provider: 'generic',
    url: feedUrl,
    useMultipleRangeRequest: false,
  })
  assert.equal(updater.checks, 1)
  assert.equal(updater.autoDownload, false)
})

test('local Radius Electron update journey moves between independent stable and nightly lanes', async () => {
  const tmp = tmpdir()
  const product = createRadiusReleaseKitProduct()
  const appPolicy = {
    appId: 'radiusbrowser',
    defaultChannel: 'stable',
    allowPublicChannelOptIn: {
      stable: true,
      nightly: true,
    },
  }
  const stableFinalFeedUrl = 'https://local.release-kit.test/radiusbrowser/stable/0.1.25'
  const nightlyPrereleaseFeedUrl = 'https://local.release-kit.test/radiusbrowser/nightly/0.1.25-nightly.1'
  const nightlyPrerelease = {
    id: 'radiusbrowser:nightly:darwin:arm64:0.1.25-nightly.1',
    appId: 'radiusbrowser',
    version: '0.1.25-nightly.1',
    lane: 'nightly',
    channel: 'nightly',
    platform: 'darwin',
    arch: 'arm64',
    feedUrl: nightlyPrereleaseFeedUrl,
  }
  const stableFinal = {
    id: 'radiusbrowser:stable:darwin:arm64:0.1.25',
    appId: 'radiusbrowser',
    version: '0.1.25',
    lane: 'production',
    channel: 'stable',
    platform: 'darwin',
    arch: 'arm64',
    feedUrl: stableFinalFeedUrl,
  }
  const releases = [nightlyPrerelease]
  let installedVersion = '0.1.24'
  let installedLane = 'production'
  let installedChannel = 'stable'
  let preferredChannel = 'stable'
  const policyRequests = []

  const launch = () => {
    const fake = createFakeAutoUpdater()
    const updates = createReleaseKitElectronProductUpdates(product, {
      app: {
        isPackaged: true,
        getPath: () => tmp,
      },
      autoUpdater: fake.updater,
      state: {
        buildMetadata: {
          schemaVersion: 1,
          appId: 'radiusbrowser',
          releaseLane: installedLane,
          releaseChannel: installedChannel,
          releaseKitUrl: 'https://local.release-kit.test',
          updateChecksEnabled: true,
        },
        currentVersion: () => installedVersion,
        getInstallId: () => 'radius-local-update-journey',
        platform: 'darwin',
        arch: 'arm64',
      },
      preferences: {
        getChannel: () => preferredChannel,
        setChannel: (channel) => {
          preferredChannel = channel
        },
      },
      releaseKitClient: {
        async fetchPolicy(request) {
          policyRequests.push(request)
          return parseReleaseKitDesktopUpdatePolicyResponse(evaluateUpdatePolicy(request, {
            apps: { radiusbrowser: appPolicy },
            releases,
          }))
        },
        async tryReportEvent() {
          return { ok: true }
        },
      },
      logger: {
        info() {},
        warn() {},
      },
      startupDelayMs: 60_000,
      checkIntervalMs: 60_000,
    })
    updates.start()
    return { updates, ...fake }
  }

  const installAvailableUpdate = async (running, nextBuild) => {
    running.updater.downloadVersion = running.updates.getState().version
    assert.equal(running.updater.downloadVersion, nextBuild.version)
    await running.updates.download({ installAfterDownload: false })
    assert.equal(running.updates.getState().status, 'ready-to-install')
    assert.equal(running.updates.install().ok, true)
    assert.ok(running.calls.includes('download'))
    await waitForCall(running.calls, 'quit:false:true')
    running.updates.stop()
    installedVersion = nextBuild.version
    installedLane = nextBuild.lane
    installedChannel = nextBuild.channel
  }

  const stableApp = launch()
  try {
    const nightlyResult = await stableApp.updates.setChannel('nightly', { showNativePrompt: false })
    assert.equal(nightlyResult.ok, true)
    assert.equal(preferredChannel, 'nightly')
    assert.equal(nightlyResult.state.status, 'forced-update-required')
    assert.equal(nightlyResult.state.version, '0.1.25-nightly.1')
    assert.equal(nightlyResult.state.channel, 'nightly')
    assert.equal(nightlyResult.state.forced, true)
    assert.equal(nightlyResult.state.policy.channelSwitch, true)
    assert.equal(nightlyResult.state.policy.allowDowngrade, true)
    assert.equal(stableApp.updater.allowDowngrade, true)
    assert.deepEqual(stableApp.feeds.at(-1), {
      provider: 'generic',
      url: nightlyPrereleaseFeedUrl,
      channel: 'nightly',
      useMultipleRangeRequest: false,
    })
    assert.equal(policyRequests.at(-1).channel, 'nightly')
    assert.equal(policyRequests.at(-1).requestedChannel, 'nightly')
    await installAvailableUpdate(stableApp, {
      version: '0.1.25-nightly.1',
      lane: 'nightly',
      channel: 'nightly',
    })
  } finally {
    stableApp.updates.stop()
  }

  releases.push(stableFinal)

  const nightlyApp = launch()
  try {
    const nightlyCheck = await nightlyApp.updates.checkManually({ showNativePrompt: false })
    assert.equal(nightlyCheck.ok, true)
    assert.equal(nightlyCheck.state.status, 'no-update')
    assert.equal(nightlyCheck.state.version, '0.1.25-nightly.1')
    assert.equal(nightlyCheck.state.channel, 'nightly')
    assert.equal(nightlyApp.feeds.length, 0)
    assert.equal(policyRequests.at(-1).channel, 'nightly')
    assert.equal(policyRequests.at(-1).requestedChannel, 'nightly')
  } finally {
    nightlyApp.updates.stop()
  }

  const stableTargetApp = launch()
  try {
    const stableResult = await stableTargetApp.updates.setChannel('stable', { showNativePrompt: false })
    assert.equal(stableResult.ok, true)
    assert.equal(preferredChannel, 'stable')
    assert.equal(stableResult.state.status, 'update-available')
    assert.equal(stableResult.state.version, '0.1.25')
    assert.equal(stableResult.state.channel, 'stable')
    assert.deepEqual(stableTargetApp.feeds.at(-1), {
      provider: 'generic',
      url: stableFinalFeedUrl,
      useMultipleRangeRequest: false,
    })
    assert.equal(policyRequests.at(-1).channel, 'stable')
    assert.equal(policyRequests.at(-1).requestedChannel, 'stable')
    await installAvailableUpdate(stableTargetApp, {
      version: '0.1.25',
      lane: 'production',
      channel: 'stable',
    })
  } finally {
    stableTargetApp.updates.stop()
  }
})

test('same-version channel switch remains downloadable across independent lanes', async () => {
  const tmp = tmpdir()
  const product = createRadiusReleaseKitProduct()
  const nightlyFeedUrl = 'https://local.release-kit.test/radiusbrowser/nightly/0.1.30'
  const appPolicy = {
    appId: 'radiusbrowser',
    defaultChannel: 'stable',
    allowPublicChannelOptIn: {
      stable: true,
      nightly: true,
    },
  }
  const releases = [{
    id: 'radiusbrowser:nightly:darwin:arm64:0.1.30',
    appId: 'radiusbrowser',
    version: '0.1.30',
    lane: 'nightly',
    channel: 'nightly',
    platform: 'darwin',
    arch: 'arm64',
    feedUrl: nightlyFeedUrl,
  }]
  let preferredChannel = 'stable'
  const policyRequests = []
  const fake = createFakeAutoUpdater()
  fake.updater.updateInfoVersion = '0.1.30'

  const updates = createReleaseKitElectronProductUpdates(product, {
    app: {
      isPackaged: true,
      getPath: () => tmp,
    },
    autoUpdater: fake.updater,
    state: {
      buildMetadata: {
        schemaVersion: 1,
        appId: 'radiusbrowser',
        releaseLane: 'production',
        releaseChannel: 'stable',
        releaseKitUrl: 'https://local.release-kit.test',
        updateChecksEnabled: true,
      },
      currentVersion: () => '0.1.30',
      getInstallId: () => 'same-version-channel-switch',
      platform: 'darwin',
      arch: 'arm64',
    },
    preferences: {
      getChannel: () => preferredChannel,
      setChannel: (channel) => {
        preferredChannel = channel
      },
    },
    releaseKitClient: {
      async fetchPolicy(request) {
        policyRequests.push(request)
        return parseReleaseKitDesktopUpdatePolicyResponse(evaluateUpdatePolicy(request, {
          apps: { radiusbrowser: appPolicy },
          releases,
        }))
      },
      async tryReportEvent() {
        return { ok: true }
      },
    },
    logger: {
      info() {},
      warn() {},
    },
    startupDelayMs: 60_000,
    checkIntervalMs: 60_000,
  })

  try {
    updates.start()
    const result = await updates.setChannel('nightly', { showNativePrompt: false })
    assert.equal(result.ok, true)
    assert.equal(result.state.status, 'forced-update-required')
    assert.equal(result.state.version, '0.1.30')
    assert.equal(result.state.channel, 'nightly')
    assert.equal(result.state.canDownload, true)
    assert.equal(result.state.policy.channelSwitch, true)
    assert.equal(fake.updater.allowDowngrade, true)
    assert.deepEqual(fake.feeds.at(-1), {
      provider: 'generic',
      url: nightlyFeedUrl,
      channel: 'nightly',
      useMultipleRangeRequest: false,
    })
    assert.ok(fake.calls.includes('get-info'))
    assert.equal(fake.calls.includes('check'), false)

    fake.updater.downloadVersion = result.state.version
    await updates.download({ installAfterDownload: false })
    assert.equal(updates.getState().status, 'ready-to-install')
    assert.ok(fake.calls.includes('download'))
    assert.equal(policyRequests.at(-1).channel, 'nightly')
    assert.equal(policyRequests.at(-1).requestedChannel, 'nightly')
  } finally {
    updates.stop()
  }
})

test('production Radius icon assets use the brand app icon artwork', () => {
  const radiusProductionPng = readFileSync(resolve(repoRoot, 'resources/build/icons/radius-prod.png'))
  const brandAppIconPng = readFileSync(fileURLToPath(import.meta.resolve('@inspector/brand/assets/icons/app-icon.png')))
  const radiusProductionIcns = readFileSync(resolve(repoRoot, 'resources/build/icons/radius-prod.icns'))

  assert.deepEqual(radiusProductionPng, brandAppIconPng)
  assert.ok(radiusProductionIcns.length > 0)
})

test('development Radius icon assets exactly match packaged production artwork', () => {
  const productionPng = readFileSync(resolve(repoRoot, 'resources/build/icons/radius-prod.png'))
  const developmentPng = readFileSync(resolve(repoRoot, 'resources/build/icons/radius-dev.png'))
  const productionIcns = readFileSync(resolve(repoRoot, 'resources/build/icons/radius-prod.icns'))
  const developmentIcns = readFileSync(resolve(repoRoot, 'resources/build/icons/radius-dev.icns'))

  assert.deepEqual(developmentPng, productionPng)
  assert.deepEqual(developmentIcns, productionIcns)
})
