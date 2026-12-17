import assert from 'node:assert/strict'
import test from 'node:test'
import { projectFolderArtwork } from '../../../packages/brand-icons/src/file-icons/project-folder.generated.mts'

test('folder artwork stays upright, with no perspective, gusset or filter', () => {
  for (const state of ['closed', 'open'] as const) {
    const svg = projectFolderArtwork[state]
    assert(!svg.includes('transform='))
    assert(!svg.includes('data-radius-folder-perspective'))
    assert(!svg.includes('gusset'))
    assert(!svg.includes('<filter'))
  }
})

test('open folder retains the original centered front flap and upper-left tab', () => {
  const svg = projectFolderArtwork.open
  assert(svg.includes('data-radius-folder-solid="front" d="M3 9.5h18'))
  assert(svg.includes('18.62 20H5.38'))
  assert.equal(18.62 + 5.38, 24, 'Bottom corners are centered on the 24-unit canvas')
  assert(svg.includes('data-radius-folder-solid="back" d="M2 6a2 2 0 0 1 2-2h5.1'))
})
