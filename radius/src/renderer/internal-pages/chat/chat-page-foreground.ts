import type { ChatPageVisibilityStatePayload } from '@shared/internal-pages/contracts/chat'

export function isChatPageForegroundForTranscript(
  visibilityState: ChatPageVisibilityStatePayload | null,
  documentVisible: boolean,
): boolean {
  // The document's own lifecycle signal is the renderer's truth about whether
  // it can paint: it flips the moment Chromium shows or hides this widget. The
  // host payload only arrives after the shell's activation commit, so it can
  // trail the first frames after a tab return by tens of milliseconds. Treat
  // either signal as foreground so transcript work never waits on the shell.
  // (A restored or freshly reloaded ContentView can also become paint-visible
  // before the host replays its payload; the same rule covers that.)
  if (documentVisible) return true
  if (!visibilityState) return false

  // `pageVisible` is native/compositor state and can lag a tab activation while
  // the ContentView rebinds. Treat the active chat tab as foreground for
  // transcript work so users never see hidden-tab agent placeholders flash in.
  return visibilityState.pageVisible || visibilityState.active
}
