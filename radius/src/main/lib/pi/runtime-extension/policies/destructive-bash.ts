// Plan mode bash gate: a bash command is allowed only when every chained/piped
// segment matches a `SAFE_PATTERNS` entry AND none of the `DESTRUCTIVE_PATTERNS`
// or mutating command flags, without unquoted redirections or command substitutions.

const DESTRUCTIVE_PATTERNS: RegExp[] = [
  /\brm\b/i,
  /\brmdir\b/i,
  /\bmv\b/i,
  /\bcp\b/i,
  /\bmkdir\b/i,
  /\btouch\b/i,
  /\bchmod\b/i,
  /\bchown\b/i,
  /\bchgrp\b/i,
  /\bln\b/i,
  /\btee\b/i,
  /\btruncate\b/i,
  /\bdd\b/i,
  /\bshred\b/i,
  /\bnpm\s+(install|uninstall|update|ci|link|publish)/i,
  /\byarn\s+(add|remove|install|publish)/i,
  /\bpnpm\s+(add|remove|install|publish)/i,
  /\bpip\s+(install|uninstall)/i,
  /\bapt(-get)?\s+(install|remove|purge|update|upgrade)/i,
  /\bbrew\s+(install|uninstall|upgrade)/i,
  /\bgit\s+(add|commit|push|pull|merge|rebase|reset|checkout|branch\s+(?:-[dDmMcC]|--(?:delete|move|copy|edit-description|set-upstream-to|unset-upstream))|remote\s+(?:add|remove|rm|rename|set-url|prune|set-head|set-branches)|stash|cherry-pick|revert|tag|init|clone)/i,
  /\bfind\b.*\s-(?:delete|exec|execdir|ok|okdir|fprint0?|fprintf|fls)\b/i,
  /\bcurl\b.*(?:^|\s)(?:-X\s*(?!GET\b|HEAD\b)|--request(?:=|\s+)(?!GET\b|HEAD\b)|-[dFT]|--data|--form|--upload-file|--json|-o(?:\s|\S|$)|--output(?:\s|=|$)|-O(?:\s|$))/i,
  /\bsed\b.*(?:^|\s)(?:-[a-z]*i[a-z]*|--in-place(?:=\S*)?)(?=\s|$)/i,
  /\bsort\b.*(?:^|\s)(?:-[a-z]*o\S*|--output(?:=\S*)?)(?=\s|$)/i,
  /\bawk\b.*(?:\bsystem\s*\(|>>?\s*\\?["'])/i,
  /\bsudo\b/i,
  /\bsu\b/i,
  /\bkill\b/i,
  /\bpkill\b/i,
  /\bkillall\b/i,
  /\breboot\b/i,
  /\bshutdown\b/i,
  /\bsystemctl\s+(start|stop|restart|enable|disable)/i,
  /\bservice\s+\S+\s+(start|stop|restart)/i,
  /\b(vim?|nano|emacs|code|subl)\b/i,
]

const SAFE_PATTERNS: RegExp[] = [
  /^\s*cat\b/,
  /^\s*head\b/,
  /^\s*tail\b/,
  /^\s*less\b/,
  /^\s*more\b/,
  /^\s*grep\b/,
  /^\s*find\b/,
  /^\s*ls\b/,
  /^\s*pwd\b/,
  /^\s*echo\b/,
  /^\s*printf\b/,
  /^\s*wc\b/,
  /^\s*sort\b/,
  /^\s*uniq\b/,
  /^\s*diff\b/,
  /^\s*file\b/,
  /^\s*stat\b/,
  /^\s*du\b/,
  /^\s*df\b/,
  /^\s*tree\b/,
  /^\s*which\b/,
  /^\s*whereis\b/,
  /^\s*type\b/,
  /^\s*env\s*$/,
  /^\s*printenv\b/,
  /^\s*uname\b/,
  /^\s*whoami\b/,
  /^\s*id\b/,
  /^\s*date\b/,
  /^\s*cal\b/,
  /^\s*uptime\b/,
  /^\s*ps\b/,
  /^\s*top\b/,
  /^\s*htop\b/,
  /^\s*free\b/,
  /^\s*git\s+(status|log|diff|show|branch|remote|config\s+--get)/i,
  /^\s*git\s+ls-/i,
  /^\s*npm\s+(list|ls|view|info|search|outdated|audit)/i,
  /^\s*yarn\s+(list|info|why|audit)/i,
  /^\s*node\s+--version/i,
  /^\s*python\s+--version/i,
  /^\s*curl\s/i,
  /^\s*wget\s+-O\s*-/i,
  /^\s*jq\b/,
  /^\s*sed\s+-n/i,
  /^\s*awk\b/,
  /^\s*rg\b/,
  /^\s*fd\b/,
  /^\s*bat\b/,
  /^\s*eza\b/,
]

function isSeparatorBoundary(ch: string | undefined): boolean {
  return ch === undefined || /\s|[;|&]/.test(ch)
}

/**
 * Splits a shell command into top-level pipeline/chained segments while
 * rejecting unclosed quotes, command/process substitutions, backgrounding,
 * and file redirections. Safe FD duplications such as `2>&1` are preserved.
 */
function splitSafeShellSegments(command: string): string[] | null {
  const segments: string[] = []
  let start = 0
  let quote: "'" | '"' | null = null
  let escaped = false

  const pushSegment = (end: number): boolean => {
    const segment = command.slice(start, end).trim()
    if (!segment) return false
    segments.push(segment)
    return true
  }

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    const next = command[i + 1]

    if (quote === "'") {
      if (ch === "'") quote = null
      continue
    }

    if (escaped) {
      escaped = false
      continue
    }

    if (ch === '\\') {
      escaped = true
      continue
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null
      } else if (ch === '`' || (ch === '$' && next === '(')) {
        return null
      }
      continue
    }

    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }

    if (ch === '`' || (ch === '$' && next === '(') || (ch === '<' && next === '(')) {
      return null
    }

    if (ch === '>') {
      // Allow `>&2` / `2>&1` FD duplication, but reject `>(...)`, `>`, `>>`, `>|`, `>&file`.
      if (next === '&') {
        const rest = command.slice(i + 2)
        const fdMatch = /^\d+/.exec(rest)
        if (fdMatch && isSeparatorBoundary(rest[fdMatch[0].length])) {
          i += 1 + fdMatch[0].length
          continue
        }
      }
      return null
    }

    if (ch === '&') {
      if (next === '&') {
        if (!pushSegment(i)) return null
        i += 1
        start = i + 1
        continue
      }
      // Standalone `&` (background) or `&>` redirection.
      return null
    }

    if (ch === '|') {
      if (!pushSegment(i)) return null
      if (next === '|') i += 1
      start = i + 1
      continue
    }

    if (ch === ';' || ch === '\n') {
      if (!pushSegment(i)) return null
      start = i + 1
    }
  }

  if (quote !== null || escaped) return null
  if (!pushSegment(command.length)) return null
  return segments
}

export function isSafePlanCommand(command: string): boolean {
  const segments = splitSafeShellSegments(command)
  if (!segments) return false
  return segments.every((segment) => {
    const isDestructive = DESTRUCTIVE_PATTERNS.some((pattern) => pattern.test(segment))
    const isSafe = SAFE_PATTERNS.some((pattern) => pattern.test(segment))
    return !isDestructive && isSafe
  })
}
