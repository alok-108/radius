import { prepareChatMessage } from '../../src/renderer/internal-pages/chat/chat-message-content'
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ACCEPTED_BROWSER_SHELL_ATTACHMENT_TYPES,
  buildChatInputAttachmentFeature,
  createImageAttachmentMetadata,
  createPastedTextAttachmentFile,
  createPastedTextAttachmentTitle,
  getSupportedImageFilesFromDataTransfer,
  IMAGE_ATTACHMENT_STORE_TIMEOUT_MS,
  isSupportedAttachmentFile,
  isSupportedImageFile,
  materializeImageAttachmentsForSend,
  persistImageAttachmentDataUrls,
  resetImageAttachmentStoreAvailabilityForTests,
  resolveMessageAttachmentPreview,
  shouldAttachPastedTextAsFile,
  storeImageAttachment,
  stripTransientAttachmentData,
  useBrowserShellImageAttachments,
} from '../../src/renderer/features/chat/input/browser-shell-image-attachments.ts'
import {
  isPageAttachmentEligibleUrl,
  pageReferenceForSnapshot,
} from '../../src/renderer/features/chat/input/browser-shell-page-attachment.tsx'
import { createVideoThumbnailDataUrl } from '../../src/renderer/features/chat/input/browser-shell-video-thumbnail.ts'

test('sent image and video previews recover from disk when the attachment cache is unavailable', async () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const paths: string[] = []
  try {
    for (const isVideo of [false, true]) {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: { browserShell: { readTextFile: async ({ path }: { path: string }) => {
          paths.push(path)
          return { success: true, previewKind: isVideo ? 'video' : 'image', previewUrl: 'radius-file-preview://preview/media' }
        } } },
      })
      assert.deepEqual(await resolveMessageAttachmentPreview({ id: 'restored', isVideo, path: '/repo/media' }), [
        'restored', 'radius-file-preview://preview/media',
      ])
    }
    assert.deepEqual(paths, ['/repo/media', '/repo/media'])
    assert.equal(await resolveMessageAttachmentPreview({ id: 'missing', isVideo: false }), null)
    assert.equal(await resolveMessageAttachmentPreview({ id: 'wrong-kind', isVideo: false, path: '/repo/media' }), null)
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { browserShell: { readTextFile: async () => { throw new Error('Missing file') } } },
    })
    assert.equal(await resolveMessageAttachmentPreview({ id: 'missing', isVideo: false, path: '/repo/media' }), null)
  } finally {
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else Reflect.deleteProperty(globalThis, 'window')
    resetImageAttachmentStoreAvailabilityForTests()
  }
})

function makeImageAttachmentState(
  overrides: Partial<ReturnType<typeof useBrowserShellImageAttachments>> = {},
): ReturnType<typeof useBrowserShellImageAttachments> {
  return {
    attachments: [],
    attachmentItems: [],
    readyAttachments: [],
    hasAttachments: false,
    hasPendingAttachments: false,
    hasErroredAttachments: false,
    isDragOver: false,
    canUndoAttachmentChange: false,
    canRedoAttachmentChange: false,
    lastAttachmentHistoryMutationAt: 0,
    addFiles: () => {},
    addPastedText: () => false,
    readAttachmentText: async () => null,
    clearAttachments: () => {},
    restoreAttachments: async () => {},
    removeAttachment: () => {},
    undoAttachmentChange: () => false,
    redoAttachmentChange: () => false,
    handleDragEnter: () => {},
    handleDragOver: () => {},
    handleDragLeave: () => {},
    handleDrop: () => {},
    handlePaste: () => {},
    ...overrides,
  }
}

test('browser-shell image attachment helper filters supported image files', () => {
  assert.equal(isSupportedImageFile(new File(['x'], 'photo.png', { type: 'image/png' })), true)
  assert.equal(isSupportedImageFile(new File(['x'], 'vector.svg', { type: '' })), true)
  assert.equal(isSupportedImageFile(new File(['x'], 'notes.txt', { type: 'text/plain' })), false)
})

test('browser-shell attachment helper extracts supported files from DataTransfer files and items', () => {
  const pngFile = new File(['x'], 'photo.png', { type: 'image/png' })
  const svgFile = new File(['x'], 'vector.svg', { type: '' })
  const textFile = new File(['x'], 'notes.txt', { type: 'text/plain' })
  const dataTransfer = {
    files: [pngFile, textFile],
    items: [
      { kind: 'file', type: '', getAsFile: () => svgFile },
      { kind: 'file', type: 'text/plain', getAsFile: () => textFile },
    ],
  } as unknown as DataTransfer

  assert.deepEqual(getSupportedImageFilesFromDataTransfer(dataTransfer), [pngFile, textFile, svgFile])
})

test('browser-shell attachment helper dedupes clipboard file and item mirrors', () => {
  const pngFile = new File(['x'], 'image.png', { type: 'image/png', lastModified: 1 })
  const mirroredPngFile = new File(['x'], 'image.png', { type: 'image/png', lastModified: 2 })
  const dataTransfer = {
    files: [pngFile],
    items: [
      { kind: 'file', type: 'image/png', getAsFile: () => mirroredPngFile },
    ],
  } as unknown as DataTransfer

  assert.deepEqual(getSupportedImageFilesFromDataTransfer(dataTransfer), [pngFile])
})

test('browser-shell attachment helper rejects archives until archive extraction is supported', () => {
  assert.equal(isSupportedAttachmentFile(new File(['x'], 'bundle.zip', { type: 'application/zip' })), false)
  assert.equal(isSupportedAttachmentFile(new File(['x'], 'part.obj', { type: 'model/obj' })), false)
  assert.equal(isSupportedAttachmentFile(new File(['x'], 'notes.md', { type: 'text/markdown' })), true)
})

test('browser-shell attachment helper accepts STL files with missing or inconsistent MIME types', () => {
  assert.ok(ACCEPTED_BROWSER_SHELL_ATTACHMENT_TYPES.split(',').includes('.stl'))
  for (const type of ['', 'application/octet-stream', 'model/stl', 'application/sla', 'text/plain']) {
    for (const name of ['part.stl', 'part.STL']) {
      const file = new File(['solid part\nendsolid part'], name, { type })
      assert.equal(isSupportedAttachmentFile(file), true)
      assert.equal(createImageAttachmentMetadata(file).attachmentKind, 'model')
      assert.deepEqual(getSupportedImageFilesFromDataTransfer({
        files: [file],
        items: [],
      } as unknown as DataTransfer), [file])
    }
  }
})

test('browser-shell attachment helper accepts common screen recording formats', () => {
  assert.match(ACCEPTED_BROWSER_SHELL_ATTACHMENT_TYPES, /video\/\*/)
  assert.match(ACCEPTED_BROWSER_SHELL_ATTACHMENT_TYPES, /\.mov/)
  assert.equal(isSupportedAttachmentFile(new File(['x'], 'recording.mov', { type: 'video/quicktime' })), true)
  assert.equal(isSupportedAttachmentFile(new File(['x'], 'recording.mp4', { type: 'video/mp4' })), true)
  assert.equal(isSupportedAttachmentFile(new File(['x'], 'recording.webm', { type: '' })), true)
})

test('browser-shell attachment metadata preserves the native recording path', () => {
  const hadWindow = 'window' in globalThis
  const originalWindow = globalThis.window
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      browserShell: {
        getPathForFile: () => '/tmp/recording.mov',
      },
    } as Window,
  })

  try {
    const metadata = createImageAttachmentMetadata(
      new File(['x'], 'recording.mov', { type: 'video/quicktime' }),
      'file-picker',
    )
    assert.equal(metadata.attachmentKind, 'video')
    assert.equal(metadata.absolutePath, '/tmp/recording.mov')
  } finally {
    if (hadWindow) {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: originalWindow })
    } else {
      delete (globalThis as { window?: Window }).window
    }
  }
})

test('video thumbnail helper safely no-ops outside a browser document', async () => {
  assert.equal(await createVideoThumbnailDataUrl(new Blob(['video'])), null)
})

test('browser-shell long pasted text helper only attaches large text payloads', () => {
  assert.equal(shouldAttachPastedTextAsFile('short pasted note'), false)
  assert.equal(shouldAttachPastedTextAsFile(`${'x'.repeat(1999)}`), false)
  assert.equal(shouldAttachPastedTextAsFile(`${'x'.repeat(2000)}`), true)
  assert.equal(shouldAttachPastedTextAsFile(Array.from({ length: 30 }, (_, index) => `line ${index}`).join('\n')), true)
})

test('browser-shell long pasted text helper creates a text file attachment payload', async () => {
  const file = createPastedTextAttachmentFile('hello\r\nworld', 42)

  assert.equal(file.name, 'pasted-text.txt')
  assert.equal(file.type, 'text/plain')
  assert.equal(file.lastModified, 42)
  assert.equal(await file.text(), 'hello\nworld')
})

test('browser-shell long pasted text helper creates a short visible title preview', () => {
  assert.equal(createPastedTextAttachmentTitle('  short note  '), 'short note')
  assert.equal(
    createPastedTextAttachmentTitle('I do not think we are looking at the right failing path.'),
    'I do not think we are looking...',
  )
  assert.equal(createPastedTextAttachmentTitle('\n\n'), 'pasted-text.txt')
})

test('send, queue and steer keep the same file and quote order without copying data URLs to the echo', () => {
  const files = [
    { id: 'img', originalName: 'photo.png', mimeType: 'image/png', dataUrl: 'data:image/png;base64,abc' },
    { id: 'file', originalName: 'notes.txt', mimeType: 'text/plain' },
  ]
  const prepared = prepareChatMessage('Read', files, [{ id: 'q', text: 'excerpt' }])
  assert.equal(prepared.combinedMessage,
    'Read\n\nAttached files:\n1. photo.png\n2. notes.txt\n\n<selected_text_context>\nexcerpt\n</selected_text_context>')
  assert.equal('dataUrl' in prepared.imageAttachmentMetadata[0]!, false)
  assert.ok(files[0]!.dataUrl)
  assert.equal(prepareChatMessage('', [], []).combinedMessage, '')
})

test('browser-shell image attachment helper strips transient data URLs', () => {
  assert.deepEqual(
    stripTransientAttachmentData([
      {
        id: 'img-1',
        originalName: 'photo.png',
        mimeType: 'image/png',
        dataUrl: 'data:image/png;base64,aGVsbG8=',
      },
    ]),
    [
      {
        id: 'img-1',
        originalName: 'photo.png',
        mimeType: 'image/png',
      },
    ],
  )
})

test('browser-shell image attachment materialization reads pending files directly', async () => {
  const file = new File(['hello'], 'photo.png', { type: 'image/png' })
  const attachments = await materializeImageAttachmentsForSend([
    {
      id: 'img-1',
      file,
      previewUrl: 'blob:preview',
      metadata: {
        id: 'img-1',
        originalName: 'photo.png',
        mimeType: 'image/png',
        size: file.size,
        createdAt: 1,
      },
      status: 'pending',
    },
  ])

  assert.equal(attachments.length, 1)
  assert.equal(attachments[0].originalName, 'photo.png')
  assert.match(attachments[0].dataUrl ?? '', /^data:image\/png;base64,/)
})

test('browser-shell recording materialization keeps native files path-backed', async () => {
  const file = new File(['video bytes must not be copied into IPC'], 'recording.mov', {
    type: 'video/quicktime',
  })
  const attachments = await materializeImageAttachmentsForSend([
    {
      id: 'video-1',
      file,
      metadata: {
        id: 'video-1',
        attachmentKind: 'video',
        source: 'file-picker',
        absolutePath: '/tmp/recording.mov',
        originalName: 'recording.mov',
        mimeType: 'video/quicktime',
        size: file.size,
        createdAt: 1,
      },
      status: 'pending',
    },
  ])

  assert.deepEqual(attachments, [{
    id: 'video-1',
    attachmentKind: 'video',
    source: 'file-picker',
    absolutePath: '/tmp/recording.mov',
    originalName: 'recording.mov',
    mimeType: 'video/quicktime',
    size: file.size,
    createdAt: 1,
  }])
})

test('browser-shell image attachment feature forwards drag state to shared composer', () => {
  const handleDragEnter = () => {}
  const handleDragOver = () => {}
  const handleDragLeave = () => {}
  const handleDrop = () => {}
  const removeAttachment = () => {}
  const undoAttachmentChange = () => true
  const redoAttachmentChange = () => true

  const feature = buildChatInputAttachmentFeature(
    makeImageAttachmentState({
      attachmentItems: [],
      isDragOver: true,
      canUndoAttachmentChange: true,
      canRedoAttachmentChange: true,
      lastAttachmentHistoryMutationAt: 42,
      removeAttachment,
      undoAttachmentChange,
      redoAttachmentChange,
      handleDragEnter,
      handleDragOver,
      handleDragLeave,
      handleDrop,
    }),
    {
      enabled: true,
      imagePicker: {
        icon: null,
        onClick: () => {},
        ariaLabel: 'Add image',
      },
    },
  )

  if (!feature) assert.fail('expected enabled attachment feature')
  assert.equal(feature.isDragOver, true)
  assert.equal(feature.onDragEnter, handleDragEnter)
  assert.equal(feature.onDragOver, handleDragOver)
  assert.equal(feature.onDragLeave, handleDragLeave)
  assert.equal(feature.onDrop, handleDrop)
  assert.equal(feature.canUndo, true)
  assert.equal(feature.canRedo, true)
  assert.equal(feature.lastHistoryMutationAt, 42)
  assert.equal(feature.onUndo, undoAttachmentChange)
  assert.equal(feature.onRedo, redoAttachmentChange)
})

test('browser-shell image attachment picker stays enabled while streaming', () => {
  const feature = buildChatInputAttachmentFeature(
    makeImageAttachmentState({
      attachmentItems: [],
      isDragOver: false,
      removeAttachment: () => {},
      handleDragEnter: () => {},
      handleDragOver: () => {},
      handleDragLeave: () => {},
      handleDrop: () => {},
    }),
    {
      enabled: true,
      imagePicker: {
        icon: null,
        onClick: () => {},
        ariaLabel: 'Add image',
      },
    },
  )

  if (!feature) assert.fail('expected enabled attachment feature')
  assert.equal(feature.imagePicker?.disabled, undefined)
})

test('hung IndexedDB never wedges attachment storage or send materialization', async () => {
  const hadIndexedDb = 'indexedDB' in globalThis
  const originalIndexedDb = (globalThis as { indexedDB?: IDBFactory }).indexedDB
  // A broken Chromium storage service leaves open() requests permanently
  // silent: no success, no error. Model that with a request that never fires.
  ;(globalThis as { indexedDB?: unknown }).indexedDB = {
    open: () => ({}),
  }

  try {
    const file = new File(['pasted body'], 'pasted-text.txt', { type: 'text/plain' })
    const metadata = {
      id: 'att-hung-store',
      attachmentKind: 'text' as const,
      source: 'paste' as const,
      originalName: 'pasted-text.txt',
      mimeType: 'text/plain',
      size: file.size,
      createdAt: 123,
    }

    // The send path must produce a data URL from the in-memory File without
    // waiting on the hung cache write: submits stay instant.
    const materializeStartedAt = Date.now()
    const materialized = await materializeImageAttachmentsForSend([
      { id: metadata.id, file, metadata, status: 'pending' },
    ])
    assert.ok(Date.now() - materializeStartedAt < IMAGE_ATTACHMENT_STORE_TIMEOUT_MS)
    assert.equal(materialized.length, 1)
    assert.match(materialized[0]?.dataUrl ?? '', /^data:text\/plain;base64,/)

    const startedAt = Date.now()
    const storeOutcome = await storeImageAttachment(file, metadata).then(
      () => 'resolved',
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    )
    assert.match(String(storeOutcome), /timed out/)
    assert.ok(Date.now() - startedAt < IMAGE_ATTACHMENT_STORE_TIMEOUT_MS + 2_000)

    // The first timeout trips the breaker: later operations fail fast instead
    // of each paying the full timeout.
    const fastFailStartedAt = Date.now()
    const fastFailOutcome = await storeImageAttachment(file, metadata).then(
      () => 'resolved',
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    )
    assert.match(String(fastFailOutcome), /unavailable/)
    assert.ok(Date.now() - fastFailStartedAt < 500)
  } finally {
    resetImageAttachmentStoreAvailabilityForTests()
    if (hadIndexedDb) {
      (globalThis as { indexedDB?: IDBFactory }).indexedDB = originalIndexedDb
    } else {
      delete (globalThis as { indexedDB?: unknown }).indexedDB
    }
  }
})

test('seeded data-URL attachments are written to the attachment store and keep their identity for sending', async () => {
  const hadIndexedDb = 'indexedDB' in globalThis
  const originalIndexedDb = (globalThis as { indexedDB?: IDBFactory }).indexedDB
  const stored: Array<{ id: string; metadata: { originalName: string; mimeType: string; size: number }; blob: File }> = []
  const settled = <T,>(result: T) => {
    const request: { result: T; onsuccess?: () => void } = { result }
    queueMicrotask(() => request.onsuccess?.())
    return request
  }
  ;(globalThis as { indexedDB?: unknown }).indexedDB = {
    open: () => settled({
      close: () => {},
      transaction: () => ({
        objectStore: () => ({ put: (record: (typeof stored)[number]) => { stored.push(record); return settled(record.id) } }),
      }),
    }),
  }

  try {
    const [seeded, pathBacked] = await persistImageAttachmentDataUrls([
      { originalName: 'seed.png', dataUrl: 'data:image/png;base64,AAAA' },
      { id: 'on-disk', originalName: 'disk.png', absolutePath: '/tmp/disk.png' },
    ])

    assert.equal(stored.length, 1)
    assert.equal(stored[0]?.id, seeded?.id)
    assert.deepEqual(
      { ...stored[0]?.metadata, id: undefined, createdAt: undefined, absolutePath: undefined, relativePath: undefined },
      { originalName: 'seed.png', mimeType: 'image/png', size: 3, id: undefined, createdAt: undefined, absolutePath: undefined, relativePath: undefined },
    )
    assert.equal(stored[0]?.blob.size, 3)
    assert.equal(typeof seeded?.id, 'string')
    assert.equal(seeded?.mimeType, 'image/png')
    assert.equal(seeded?.size, 3)
    assert.equal(seeded?.dataUrl, 'data:image/png;base64,AAAA')
    assert.deepEqual(pathBacked, { id: 'on-disk', originalName: 'disk.png', absolutePath: '/tmp/disk.png' })
  } finally {
    if (hadIndexedDb) {
      (globalThis as { indexedDB?: IDBFactory }).indexedDB = originalIndexedDb
    } else {
      delete (globalThis as { indexedDB?: unknown }).indexedDB
    }
  }
})

test('a seeded attachment is still sent when the attachment store is unavailable', async () => {
  assert.equal('indexedDB' in globalThis, false)
  const seeded = { originalName: 'seed.png', dataUrl: 'data:image/png;base64,AAAA' }
  assert.deepEqual(await persistImageAttachmentDataUrls([seeded]), [seeded])
})

test('the current page card is sent as a browser-tab page reference with its title, address and favicon', () => {
  assert.deepEqual(
    pageReferenceForSnapshot({ tabId: 7, url: 'https://example.test/docs', title: ' Docs ', favicon: 'data:image/png;base64,AAAA' }),
    { id: 'tab:7', path: 'browser-tab', label: 'Docs', url: 'https://example.test/docs', favicon: 'data:image/png;base64,AAAA' },
  )
  assert.deepEqual(
    pageReferenceForSnapshot({ tabId: 8, url: 'https://example.test/untitled', title: '', favicon: undefined }),
    { id: 'tab:8', path: 'browser-tab', label: 'example.test', url: 'https://example.test/untitled' },
  )
})

test('every tab with an address can be attached as page context, including internal pages', () => {
  for (const url of ['https://example.test/', 'radius://newtab', 'chrome://settings', 'devtools://devtools/inspector.html']) {
    assert.equal(isPageAttachmentEligibleUrl(url), true, url)
  }
  for (const url of ['', '   ', null, undefined]) {
    assert.equal(isPageAttachmentEligibleUrl(url), false)
  }
})
