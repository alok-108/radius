import test from 'node:test'
import assert from 'node:assert/strict'
import type { Editor } from '@tiptap/react'

import {
  composerFileLinkFromHref,
  getEditorTextWithMarkdownLinks,
  parsePastedLinkContent,
} from '../../../packages/chat-ui/src/composer/pastedLinks.ts'

type TextNode = { text: string; href?: string }

function editorWith(nodes: TextNode[]): Editor {
  return {
    getText: ({ textSerializers }: { textSerializers: { text: (props: { node: unknown }) => string } }) =>
      nodes.map(({ text, href }) => textSerializers.text({
        node: { text, marks: href ? [{ type: { name: 'link' }, attrs: { href } }] : [] },
      })).join(''),
  } as unknown as Editor
}

test('pasting a Markdown link shows its label and links the label to the destination', () => {
  assert.deepEqual(parsePastedLinkContent('see [Radius docs](https://radius.dev/docs) now'), {
    text: 'see Radius docs now',
    ranges: [{ from: 4, to: 15, href: 'https://radius.dev/docs' }],
  })
  assert.deepEqual(parsePastedLinkContent('![image](https://radius.dev/a.png)').text, '![image](https://radius.dev/a.png)')
})

test('pasting raw web addresses links them, adds https to www addresses and drops trailing punctuation', () => {
  const text = 'go to www.example.test, or (https://radius.dev). README.md stays text'
  assert.deepEqual(parsePastedLinkContent(text), {
    text,
    ranges: [
      { from: 6, to: 22, href: 'https://www.example.test/' },
      { from: 28, to: 46, href: 'https://radius.dev/' },
    ],
  })

  const wiki = 'https://en.wikipedia.org/wiki/Rust_(programming_language)'
  assert.deepEqual(parsePastedLinkContent(`(${wiki})`).ranges, [{ from: 1, to: 1 + wiki.length, href: wiki }])
})

test('pasted Markdown links to absolute local paths keep their line suffix', () => {
  assert.deepEqual(parsePastedLinkContent('[index.ts](/repo/src/index.ts:6192)'), {
    text: 'index.ts',
    ranges: [{ from: 0, to: 8, href: '/repo/src/index.ts:6192' }],
  })
  assert.deepEqual(parsePastedLinkContent('[host](//example.test/a)'), { text: '[host](//example.test/a)', ranges: [] })
  assert.deepEqual(parsePastedLinkContent('[script](javascript:alert(1))'), { text: '[script](javascript:alert(1))', ranges: [] })
})

test('agent-bound text keeps the destination of a labelled link and leaves bare addresses alone', () => {
  const sent = getEditorTextWithMarkdownLinks(editorWith([
    { text: 'Read ' },
    { text: 'the [docs]', href: 'https://radius.dev/a_(b)' },
    { text: ' and ' },
    { text: 'www.example.test', href: 'https://www.example.test/' },
  ]))

  assert.equal(sent, 'Read [the \\[docs\\]](https://radius.dev/a_\\(b\\)) and www.example.test')
  assert.deepEqual(parsePastedLinkContent(sent), {
    text: 'Read the [docs] and www.example.test',
    ranges: [
      { from: 5, to: 15, href: 'https://radius.dev/a_(b)' },
      { from: 20, to: 36, href: 'https://www.example.test/' },
    ],
  })
})

test('composer file links resolve a path and line from plain paths, file URLs and Radius file URLs', () => {
  assert.deepEqual(composerFileLinkFromHref('/repo/src/index.ts:12:3'), { filePath: '/repo/src/index.ts', line: 12 })
  assert.deepEqual(composerFileLinkFromHref('/repo/src/index.ts'), { filePath: '/repo/src/index.ts' })
  assert.deepEqual(composerFileLinkFromHref('file:///repo/my%20notes.md?line=4'), { filePath: '/repo/my notes.md', line: 4 })
  assert.deepEqual(composerFileLinkFromHref('radius://files/?path=/repo/src/index.ts:9'), { filePath: '/repo/src/index.ts', line: 9 })
  assert.equal(composerFileLinkFromHref('https://radius.dev/repo/index.ts:9'), null)
  assert.equal(composerFileLinkFromHref('src/index.ts:9'), null)
})
