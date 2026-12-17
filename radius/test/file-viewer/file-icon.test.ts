import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createFileIconSvg, fileIconDataUri, projectFolderIconDataUri, resolveFileIcon, themedFileIconDataUri } from '@inspector/brand-icons/file-icons'
import { extensions, paths } from '../../../packages/brand-icons/src/file-icons/file-icon-catalog.generated.mts'
import { getBrowserTabFaviconsForUrl, getFilePageFaviconDataUri } from '../../src/renderer/features/tabs/lib/chat-page-favicon.ts'
import { deriveFileViewerTabDisplayMetadata } from '../../src/renderer/features/tabs/lib/chat-tab-display-title.ts'
import { tabFromNativeSnapshotState } from '../../src/renderer/features/tabs/runtime/renderer-browser-tab-projector.ts'

test('the web and native picker catalogs and folder artwork are exactly what the generator emits', () => {
  const generator = fileURLToPath(new URL('../../scripts/file-icons/generate-native-file-icons.mjs', import.meta.url))
  execFileSync(process.execPath, [generator, '--check'], { stdio: 'pipe' })
})

test('file names resolve to the glyph or badge the catalog maps them to', () => {
  for (const [name, glyph] of Object.entries({ 'PLAN.PY': 'python', 'src/App.tsx': 'react',
    'file.ts': 'typescript', 'main.swift': 'swift', 'README.md': 'markdown', 'run.sh': 'shell',
    'Cargo.toml': 'rust', 'package.json': 'npm', 'config.toml': 'config', 'Dockerfile.dev': 'docker',
    '.env.local': 'config', 'archive.tar.gz': 'zip', 'photo.heic': 'image', '__proto__': 'default' })) {
    assert.equal(resolveFileIcon(name).glyph, glyph, name)
  }
  for (const [extension, value] of Object.entries(extensions)) {
    const icon = resolveFileIcon(`radius-icon.${extension}`)
    assert.equal(icon.badge ? '@' + icon.badge : icon.glyph, value.split('|')[0], extension)
  }
})

test('unknown names stay bounded, safe, and deterministic without embedding paths', () => {
  for (const name of ['file.unknownextension', 'file.ßßß', 'file.🔥', 'file.', 'README', '', '.secret', 'file.__proto__']) {
    const icon = resolveFileIcon(name)
    assert((icon.badge?.length ?? 0) <= 6)
    assert.equal(fileIconDataUri(name), fileIconDataUri(name))
    assert(!createFileIconSvg(icon).includes('<script'))
  }
  assert.equal(resolveFileIcon('file.unknownextension').badge, 'UNK')
  assert.equal(fileIconDataUri('/private/project/main.py'), fileIconDataUri('/other/main.py'))
  assert(!decodeURIComponent(fileIconDataUri('/private/project/main.py')).includes('/private'))
})

test('file-tab artwork is themed, survives in-page navigation, and replaces legacy pixels', () => {
  const emitted = fileIconDataUri('README.md')
  const url = 'radius://files/?path=%2Fproject%2Fmain.py'
  assert.deepEqual(getBrowserTabFaviconsForUrl(url, [emitted], null, null, null, null, 'dark'), [fileIconDataUri('README.md', 'dark')])
  assert.deepEqual(getBrowserTabFaviconsForUrl(url, ['data:image/png;base64,old'], null), [fileIconDataUri('main.py')])
  assert.equal(getFilePageFaviconDataUri('main.py', 'dark'), fileIconDataUri('main.py', 'dark'))
  assert.notEqual(fileIconDataUri('main.py'), fileIconDataUri('main.py', 'dark'))
  assert.equal(themedFileIconDataUri('data:image/svg+xml,%', 'light'), null)
  assert.equal(themedFileIconDataUri('https://example.test/logo.svg', 'light'), null)
  assert.deepEqual(getBrowserTabFaviconsForUrl('https://example.test', ['original-site-icon'], null), ['original-site-icon'])
})

test('favicon plates survive missing SVG gradient fills and give small glyphs balanced padding', () => {
  for (const theme of ['light', 'dark'] as const) {
    for (const glyph of Object.keys(paths)) {
      const svg = createFileIconSvg({ glyph, tone: 'blue', badge: null }, theme)
      assert.match(svg, /data-radius-file-solid="plate"[^>]*fill="#[A-F0-9]{6}"/)
      assert.match(svg, /transform="translate\(3 21\) scale\(1\.125 -1\.125\)"/)
      assert.equal((svg.match(/<g fill=/g) ?? []).length, 1, 'One sharp glyph, no offset duplicate')
      assert(!svg.includes('<filter'))
    }
  }
})

test('folder art shares blue depth, a fixed canvas, and distinct open/closed silhouettes', () => {
  const closed = decodeURIComponent(projectFolderIconDataUri())
  const open = decodeURIComponent(projectFolderIconDataUri(true))
  for (const svg of [closed, open]) {
    assert.match(svg, /viewBox="0 0 24 24"/)
    assert.match(svg, /#64C8F1/)
    assert.match(svg, /linearGradient/)
    assert.match(svg, /data-radius-folder-solid="back"[^>]*fill="#4EB3E1"/)
    assert.match(svg, /data-radius-folder-solid="front"[^>]*fill="#64C8F1"/)
    assert(!svg.includes('currentColor'))
    assert(!svg.includes('<filter'))
  }
  assert.notEqual(closed, open)
  for (const svg of [closed, open]) {
    assert(!svg.includes('data-radius-folder-perspective'), 'Both states stay front-facing')
    assert(!svg.includes('transform='), 'Do not tilt or warp the original folder artwork')
  }
})

test('export actual tab SVGs for the opt-in native pixel/size review', () => {
  const directory = process.env.RADIUS_ICON_REVIEW_DIR
  if (!directory) return
  mkdirSync(directory, { recursive: true })
  const names = ['main.py', 'main.ts', 'App.tsx', 'main.js', 'README.md', 'run.sh', 'main.swift', 'main.rs',
    'main.go', 'main.cpp', 'style.css', 'index.html', 'config.toml', 'package.json', 'data.json', 'Dockerfile',
    'photo.png', 'report.pdf', 'archive.zip', 'file.xyz']
  const examples = names.map(name => {
    const url = `radius://files/?path=${encodeURIComponent('/owned/' + name)}`
    const projectedSource = (theme: 'light' | 'dark') => tabFromNativeSnapshotState({ id: 1, url }, 1, false,
      deriveFileViewerTabDisplayMetadata(url, { faviconTheme: theme }) ?? undefined).favicons[0]
    return { name, light: createFileIconSvg(resolveFileIcon(name)), dark: createFileIconSvg(resolveFileIcon(name), 'dark'),
      lightSource: projectedSource('light'), darkSource: projectedSource('dark') }
  })
  writeFileSync(join(directory, 'tab-icons.json'), JSON.stringify(examples, null, 2))
})
