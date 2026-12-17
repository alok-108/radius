import assert from 'node:assert/strict'
import test from 'node:test'

import {
  formatSkillsForRadiusPrompt,
  rewritePiSkillsSystemPrompt,
} from '../../src/main/lib/pi/runtime-extension/skills-prompt.ts'

test('Pi skills prompt uses absolute file paths for compact skill lists', () => {
  const prompt = formatSkillsForRadiusPrompt([
    {
      name: 'visual-debug',
      description: 'Visually inspect and debug CSS layout issues.',
      filePath: '/Users/test/.codex/skills/visual-debug/SKILL.md',
    },
  ])

  assert.ok(prompt)
  assert.match(prompt, /### Available skills/)
  assert.match(prompt, /visual-debug: Visually inspect and debug CSS layout issues\./)
  assert.match(prompt, /\(file: \/Users\/test\/\.codex\/skills\/visual-debug\/SKILL\.md\)/)
  assert.match(prompt, /name \+ description \+ file path/)
  assert.match(prompt, /open its `SKILL\.md`/)
  assert.doesNotMatch(prompt, /### Skill roots/)
})

test('Pi skills prompt aliases repeated skill roots when shorter', () => {
  const root = '/Users/test/Library/Application Support/Radius/Very/Long/Skill/Root/skills'
  const prompt = formatSkillsForRadiusPrompt([
    {
      name: 'first',
      description: 'First skill.',
      filePath: `${root}/first-skill/SKILL.md`,
    },
    {
      name: 'second',
      description: 'Second skill.',
      filePath: `${root}/second-skill/SKILL.md`,
    },
    {
      name: 'third',
      description: 'Third skill.',
      filePath: `${root}/third-skill/SKILL.md`,
    },
    {
      name: 'fourth',
      description: 'Fourth skill.',
      filePath: `${root}/fourth-skill/SKILL.md`,
    },
  ])

  assert.ok(prompt)
  assert.match(prompt, /### Skill roots/)
  assert.match(prompt, /- `r0` = `\/Users\/test\/Library\/Application Support\/Radius\/Very\/Long\/Skill\/Root\/skills`/)
  assert.match(prompt, /\(file: r0\/first-skill\/SKILL\.md\)/)
  assert.match(prompt, /expand the listed short `path`/)
})

test('Pi runtime extension replaces Pi stock skills XML with Radius resolver wording', () => {
  const stockPrompt = [
    'You are Pi.',
    '',
    'The following skills provide specialized instructions for specific tasks.',
    '<available_skills>',
    '<skill><name>visual-debug</name></skill>',
    '</available_skills>',
    '',
    'Current date: 2026-05-29',
  ].join('\n')

  const rewritten = rewritePiSkillsSystemPrompt(stockPrompt, [
    {
      name: 'visual-debug',
      description: 'Visually inspect and debug CSS layout issues.',
      filePath: '/Users/test/.codex/skills/visual-debug/SKILL.md',
    },
  ])

  assert.ok(rewritten)
  assert.doesNotMatch(rewritten, /<available_skills>/)
  assert.match(rewritten, /### Available skills/)
  assert.match(rewritten, /Trigger rules: If the user names a skill/)
  assert.match(rewritten, /Current date: 2026-05-29/)
})
