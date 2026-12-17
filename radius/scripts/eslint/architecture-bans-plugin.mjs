// Turns the list in architecture-bans.mjs into ESLint rules: one rule per ban,
// named radius-bans/<id>, applied only to that ban's files.
//
// These are the rules about how code is written that used to be enforced by
// tests matching source text (TESTING.md, "Never assert on source text"). A
// lint rule reads the syntax tree, so renaming a variable or reformatting a
// line cannot break it, and it reports the offending line in the editor.

const IMPORT_NODES = 'ImportDeclaration, ExportNamedDeclaration[source], ExportAllDeclaration, ImportExpression, CallExpression[callee.name="require"]'

// How a ban's `import` names a module:
//   'react'           that specifier exactly, with or without a file extension
//   '@xterm/*'        anything under @xterm/
//   '*/chat-sqlite'   any path that ends in /chat-sqlite, so ./chat-sqlite and
//                     @main/lib/chat/chat-sqlite are the same module to the ban
// A `node:` prefix is optional on both sides: 'node:child_process' also matches 'child_process'.
export function specifierMatcher(pattern) {
  const normalize = specifier => specifier.replace(/^node:/, '').replace(/\.[cm]?[jt]sx?$/, '')
  if (pattern.endsWith('/*')) return specifier => specifier.startsWith(pattern.slice(0, -1))
  if (pattern.startsWith('*/')) return specifier => normalize(specifier).endsWith(pattern.slice(1))
  return specifier => normalize(specifier) === normalize(pattern)
}

function specifierOf(node) {
  const source = node.type === 'CallExpression' ? node.arguments[0] : node.source
  return source?.type === 'Literal' && typeof source.value === 'string' ? source.value : null
}

function ruleFor(ban) {
  const meta = { type: 'problem', docs: { description: ban.message }, schema: [], messages: { banned: ban.message } }
  if (ban.syntax) {
    return { meta, create: context => ({ [ban.syntax]: node => context.report({ node, messageId: 'banned' }) }) }
  }
  const matches = specifierMatcher(ban.import)
  return {
    meta,
    create: context => ({
      [IMPORT_NODES](node) {
        // A type-only import has no effect at run time.
        if (node.importKind === 'type' || node.exportKind === 'type') return
        const specifier = specifierOf(node)
        if (specifier !== null && matches(specifier)) context.report({ node, messageId: 'banned' })
      },
    }),
  }
}

/** The plugin and the config objects for a list of bans: { id, files, message, and syntax or import }. Other fields, such as `example`, are ignored here. */
export function architectureBans(bans) {
  const ids = new Set()
  for (const ban of bans) {
    if (!ban.id || !ban.message || !ban.files?.length || Boolean(ban.syntax) === Boolean(ban.import)) {
      throw new Error(`An architecture ban needs id, files, message, and exactly one of syntax or import: ${JSON.stringify(ban)}`)
    }
    if (ids.has(ban.id)) throw new Error(`Duplicate architecture ban id: ${ban.id}`)
    ids.add(ban.id)
  }
  const plugin = { rules: Object.fromEntries(bans.map(ban => [ban.id, ruleFor(ban)])) }
  return bans.map(ban => ({
    files: ban.files,
    ...(ban.ignores ? { ignores: ban.ignores } : {}),
    plugins: { 'radius-bans': plugin },
    rules: { [`radius-bans/${ban.id}`]: 'error' },
  }))
}
