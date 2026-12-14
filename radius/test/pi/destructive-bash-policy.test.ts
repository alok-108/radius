import assert from 'node:assert/strict'
import test from 'node:test'

import { isSafePlanCommand } from '../../src/main/lib/pi/runtime-extension/policies/destructive-bash.ts'

test('allows read-only single commands, quoted operators, and safe pipelines', () => {
  const allowed = [
    'ls -la',
    'cat package.json',
    'git status',
    'git status && git diff --stat | head -n 20',
    'rg -n "foo" src | sort -u | wc -l',
    'grep "a > b" README.md',
    "grep -E 'foo|bar' notes.txt",
    'git status 2>&1 | tail -n 5',
    'git branch -a',
    'git remote -v',
    'curl -s https://example.com/health',
    'sed -n "1,20p" package.json',
    'awk "$1 > 0 {print $1}" numbers.txt',
    'env',
  ]

  for (const command of allowed) {
    assert.equal(isSafePlanCommand(command), true, `expected safe plan command: ${command}`)
  }
})

test('blocks chained/piped mutations, substitutions, redirections, and mutating flags', () => {
  const blocked = [
    '',
    '   ',
    'ls && python3 -c "open(\'x\',\'w\')"',
    'cat README.md | bash',
    'echo hi; node -e "console.log(1)"',
    'echo $(python3 -c "print(1)")',
    'echo "`node -v`"',
    'cat <(ls)',
    'ls > out.txt',
    'echo hi >> out.txt',
    'ls 2> err.log',
    'ls >& out.txt',
    'sleep 5 &',
    'ls &&',
    'cat "unclosed',
    'find . -delete',
    'find . -exec python3 -c "print(1)" \\;',
    'curl -X POST https://api.example.com/items',
    'curl -d "{}" https://api.example.com/items',
    'curl -o out.json https://api.example.com/items',
    'sed -n -i "1p" file.txt',
    'sed -ni "1p" file.txt',
    'sort -o sorted.txt input.txt',
    'awk "BEGIN { system(\\"id\\") }"',
    'awk "{ print > \\"out.txt\\" }"',
    'env python3 -c "print(1)"',
    'git branch -m old new',
    'git remote add origin https://example.com/repo.git',
  ]

  for (const command of blocked) {
    assert.equal(isSafePlanCommand(command), false, `expected blocked plan command: ${command}`)
  }
})
