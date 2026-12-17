import test from 'node:test'
import assert from 'node:assert/strict'
import { Schema } from '@tiptap/pm/model'
import { EditorState, Plugin, PluginKey } from '@tiptap/pm/state'
import type { Editor } from '@tiptap/react'

import { buildSkillMentionContent } from '../../src/renderer/features/chat/input/browser-shell-skill-command.ts'
import { extractMentionContextsFromJSON } from '../../src/renderer/features/chat/input/browser-shell-mention-context.ts'
import {
  browserShellSkillSuggestionPluginKey,
  createSkillSlashCommandSuggestion,
  isBrowserShellSkillSuggestionSendBlocked,
} from '../../src/renderer/features/chat/input/browser-shell-skill-suggestion.tsx'
import {
  getSuggestionPluginState,
  isCurrentSuggestionState,
} from '../../src/renderer/features/chat/input/browser-shell-suggestion-utils.ts'

type SuggestionState = { active: boolean; query?: string | null; range?: { from: number; to: number } }

function editorWithSuggestion(key: PluginKey, suggestion: SuggestionState): Editor {
  const schema = new Schema({ nodes: { doc: { content: 'text*' }, text: {} } })
  const plugin = new Plugin({ key, state: { init: () => suggestion, apply: (_transaction, value) => value } })
  return { state: EditorState.create({ schema, plugins: [plugin] }) } as unknown as Editor
}

test('browser-shell skill slash command inserts a real mention node payload', () => {
  assert.deepEqual(buildSkillMentionContent({ id: 'visual-debug' }), {
    type: 'mention',
    attrs: {
      id: 'visual-debug',
      label: 'visual-debug',
      mentionSuggestionChar: '/',
      path: 'skill',
      commandId: 'visual-debug',
    },
  })
})

test('browser-shell mention extraction includes skill mention nodes', () => {
  const contexts = extractMentionContextsFromJSON({
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          {
            type: 'mention',
            attrs: {
              id: 'svg-animations',
              label: '/svg-animations',
              path: 'skill',
              commandId: 'svg-animations',
            },
          },
        ],
      },
    ],
  })

  assert.equal(contexts.length, 1)
  assert.equal(contexts[0]?.id, 'svg-animations')
  assert.equal(contexts[0]?.label, '/svg-animations')
  assert.equal(contexts[0]?.path, 'skill')
  assert.equal(contexts[0]?.commandId, 'svg-animations')
  assert.equal(contexts[0]?.kind, 'skill')
  assert.equal(contexts[0]?.startLine, undefined)
  assert.equal(contexts[0]?.endLine, undefined)
})

test('browser-shell mention extraction keeps legacy slashCommand compatibility', () => {
  const contexts = extractMentionContextsFromJSON({
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          {
            type: 'slashCommand',
            attrs: {
              id: 'legacy-skill',
              label: 'legacy-skill',
              path: 'skill',
              commandId: 'legacy-skill',
            },
          },
        ],
      },
    ],
  })

  assert.equal(contexts.length, 1)
  assert.equal(contexts[0]?.path, 'skill')
  assert.equal(contexts[0]?.commandId, 'legacy-skill')
})

test('Enter waits while skills load, sends literal text when nothing selectable matched, and selects a matching skill', async () => {
  const editor = editorWithSuggestion(browserShellSkillSuggestionPluginKey, { active: true, query: 'vis' })
  let loaded: Array<{ id: string; disabled?: boolean }> = []
  const suggestion = createSkillSlashCommandSuggestion(async () => loaded)

  assert.equal(isBrowserShellSkillSuggestionSendBlocked(editor), true, 'the load is still in flight')

  await suggestion.items({ editor, query: 'vis' })
  assert.equal(isBrowserShellSkillSuggestionSendBlocked(editor), false, 'no skill matched')

  loaded = [{ id: 'visual-debug' }]
  await suggestion.items({ editor, query: 'visu' })
  assert.equal(isBrowserShellSkillSuggestionSendBlocked(editor), false, 'a late load for another query changes nothing')

  await suggestion.items({ editor, query: 'vis' })
  assert.equal(isBrowserShellSkillSuggestionSendBlocked(editor), true, 'a skill can be selected')

  loaded = [{ id: 'harness-command:compact', disabled: true }]
  await suggestion.items({ editor, query: 'vis' })
  assert.equal(isBrowserShellSkillSuggestionSendBlocked(editor), false, 'disabled rows cannot be selected')
})

test('Enter is never blocked without an active skill suggestion or a readable editor', () => {
  const inactive = editorWithSuggestion(browserShellSkillSuggestionPluginKey, { active: false, query: 'vis' })
  const otherPlugin = editorWithSuggestion(new PluginKey('other'), { active: true, query: 'vis' })

  assert.equal(isBrowserShellSkillSuggestionSendBlocked(inactive), false)
  assert.equal(isBrowserShellSkillSuggestionSendBlocked(otherPlugin), false)
  assert.equal(isBrowserShellSkillSuggestionSendBlocked({ state: {} }), false)
  assert.equal(isBrowserShellSkillSuggestionSendBlocked(null), false)
})

test('a suggestion render callback is current only while the plugin is active for the same range and query', () => {
  const key = new PluginKey('suggestion')
  const range = { from: 3, to: 7 }
  const current = getSuggestionPluginState({ editor: editorWithSuggestion(key, { active: true, query: 'vis', range }) }, key)

  assert.equal(isCurrentSuggestionState({ range, query: 'vis' }, current), true)
  assert.equal(isCurrentSuggestionState({ range, query: 'vi' }, current), false)
  assert.equal(isCurrentSuggestionState({ range: { from: 3, to: 6 }, query: 'vis' }, current), false)
  assert.equal(isCurrentSuggestionState({ range, query: 'vis' }, { ...current, active: false }), false)
  assert.equal(isCurrentSuggestionState({ range, query: 'vis' }, null), false)
  assert.equal(isCurrentSuggestionState({ range, query: null }, { active: true, range }), true)

  const tornDown = { get state(): never { throw new Error('editor destroyed') } } as unknown as Editor
  assert.equal(getSuggestionPluginState({ editor: tornDown }, key), null)
})
