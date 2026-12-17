# Radius libghostty terminal

This workspace package contains real Ghostty terminal emulation compiled to
WebAssembly, plus a vendored canvas/input adapter derived from Coder's
`ghostty-web`. There is no xterm.js runtime dependency or fallback.

`provenance.json` pins both source revisions and Zig 0.15.2.
`assets/ghostty-vt.build.json` records the source/patch fingerprint and actual
WASM SHA-256. The approximately 608 KB artifact is included in the source tree so normal
application builds do not need Zig or network access to initialize a terminal.

## Rebuild and verify

From the repository root:

```sh
node packages/ghostty-terminal/scripts/build-wasm.mjs --verify
# Supply exactly Zig 0.15.2:
ZIG=/absolute/path/to/zig node packages/ghostty-terminal/scripts/build-wasm.mjs
# Or download the official archive and verify its published SHA-256:
node packages/ghostty-terminal/scripts/build-wasm.mjs --download-zig
```

Builds use an owned `tmp/libghostty-build` cache, not a user's Ghostty checkout.
The first patch exposes Ghostty's Terminal, RenderState and key encoder for WASM.
The small Radius Zig patch adds in-place theme configuration, history-wrap
metadata for search, and zero-initialization of recycled Wasm terminal pages.
Wasm's page allocator cannot rely on native mmap's zero-fill guarantee. Both
initial viewport pages and pages added by resize/reflow are cleared before use,
including in ReleaseSmall. The parser remains Ghostty.
Wasm preheats one page-pool entry instead of the native four, growing on demand
without reducing the scrollback budget. The Canvas adapter skips glyph work for
undecorated blank cells; backgrounds, selection, decorated spaces and graphemes
still render normally.

## Division of responsibility

- Ghostty WASM: VT parsing, screen and cursor state, graphemes, reflow, history,
  terminal modes and key encoding.
- Vendored adapter: Canvas 2D drawing, DOM/IME input, selection, mouse encoding,
  clipboard interaction and fitting.
- Radius: retained views, UI, focus intent, themes, IPC and shared-session leases.
- node-pty: one shell/process/PTY per Radius terminal session.

The shell still advertises `TERM=xterm-256color` for widely available terminfo
compatibility. That name does not select the emulator: Ghostty owns the state.

This is **not** the native Ghostty application's Metal renderer. The native
embedding API creates command-owning surfaces; it does not expose the external
PTY/multiple-view arrangement Radius needs. Using libghostty-vt retains Radius's
shared sessions and existing Electron surface geometry without a private native
embedding fork. Both the upstream WASM wrapper and our extension are pinned,
unstable APIs; updating them requires rebuilding and running the integration tests.

Local adapter changes include in-place theme updates, empty-input and split
UTF-16 handling, line-to-byte history sizing, explicit (not automatic) focus,
separate query replies, retained scroll position, DPI handling, reset rebinding,
listener cleanup, and custom-key-handler polarity. History uses a conservative bounded byte budget rather
than treating a requested line count as bytes; it is not an exact line-count cap.

All views of a session follow the PTY's authoritative grid. Explicitly focusing
or operating a view's controls sets that grid; passive resizing cannot take
control. A smaller non-controlling view clips it instead of parsing
cursor-addressed output against a different number of columns. User input is
bounded-buffered during asynchronous session start and shell integration setup,
then delivered immediately on readiness (no timed input delay). Protocol replies
are never replayed or queued as user input; only the controlling view answers.

Painting is change-driven, with a shared viewport snapshot per paint. Hidden
views continue parsing but suspend paint and cursor timers. Visible, unfocused
views keep a steady outline cursor; blinking and the configured cursor shape
require both textarea and document focus.
Typing restores a visible cursor and restarts the idle blink deadline; PTY output
does not restart it.
Radius queues bulk
output in fair 16 Ki-character/byte slices with a 4 ms shared processing budget;
high/low watermarks pause/resume the PTY. Interactive echo bypasses bulk IPC
batching. These are implementation bounds, not measured latency guarantees.

The page controls provide literal scrollback search (including soft wraps and
graphemes), unread-output navigation, persisted font zoom, a readable text view,
and opt-in bounded output announcements. Search does not interpret regexes.
See `radius/docs/ghostty-performance-plan.md` for current verification status;
these additions have not yet passed a fresh visible development/packaged run.
For the measured startup/memory follow-up, see
`radius/docs/ghostty-startup-investigation-20260928.md`. Closed chat docks no longer
initialize Wasm, and the dedicated terminal page starts engine loading from a
small boot entry in parallel with the main UI bundle.

## Runtime identity and failure behavior

Radius explicitly fetches the bundled asset, checks its SHA-256 and exports,
then exercises real cursor addressing, render-state reads, a device-status
reply, and blank-cell integrity after allocation reuse/resizing before making
the engine available. Visible terminal hosts expose
`data-terminal-engine`, revision, SHA-256, renderer and self-test status.
Missing or corrupt assets show a terminal-unavailable error; there is no fallback.

Vite emits the WASM alongside each consuming page's assets. The existing WebUI
resource copying and ASAR-unpack paths carry it into packaged applications.
No terminal-specific native addon or additional signing entitlement is required.
Ghostty and Coder adapter licenses are in `vendor/` and copied into Radius's
distributed licenses directory.

The WASM/canvas integration is intended for all existing desktop platforms.
Runtime verification is performed on macOS; Linux and Windows must not be
described as runtime-verified without running their test environments.

The renderer is Canvas 2D, not Ghostty's native GPU/Metal renderer. This package
does not promise every native Ghostty feature (for example its native accessibility,
font shaping, or every graphics-protocol extension). The tested parity surface is
listed in `radius/docs/libghostty-terminal-migration.md`.

## Kitty graphics

`patches/kitty-graphics.patch` enables Ghostty's existing APC parser, image
decoder/store and tracked placement pins. Canvas consumes synchronous snapshots;
there is no second VT parser, filesystem bridge or asynchronous image decode race.
Supported: inline (`t=d`) RGB, RGBA and PNG, zlib compression, chunked transfers,
capability queries, transmit/place/delete, image IDs/numbers, placement IDs,
crop/scale/offsets, z-order, cursor movement, history and alternate screens.
Replies use the existing protocol-response channel, so only the controlling
view answers the PTY. Keep `TERM=xterm-256color`; clients can query Kitty support.

Mouse-aware graphical clients use SGR pixel coordinates (1016), including accurate
canvas offsets and CSS scaling, with wheel/drag/release events preserved. XTWINOPS
14/16/18 reports describe the same CSS-pixel grid used for images and mouse input.
Mode 2048 sends in-band reports when enabled and when the grid or cell dimensions
change, so clients do not retain startup font metrics. Only implemented modes are
advertised by DECRQM; synchronized-output mode 2026 is not advertised.

`ghostty-mouse.test.ts` exercises the production DOM adapter and real WASM at
multiple CSS/device scales, including fractional boundaries and off-canvas drag
release. For a full Radius test, open
`radius/test/terminal/fixtures/terminal-browser-test.html` with terminal-browser
inside a Radius terminal. Start the development app with a localhost debugging
port, then supply that terminal page's scopeId and its key from
`terminal-browser ls --all --json`:

```sh
cd radius
RADIUS_CDP_PORT=12337 RADIUS_TERMINAL_BROWSER_SCOPE=<scopeId> \
  RADIUS_TERMINAL_BROWSER_KEY=<browser-key> \
  node --test test/terminal/terminal-browser-live.test.mjs
```

The opt-in live test checks the loaded WASM hash and uses newly colored markers
from the actual Radius canvas (not stale frames or browser-only screenshots).
It sends 15 small-target clicks, a drag, Unicode text and wheel events through
Radius's real input/PTY path, then inspects terminal-browser's page events. The
one-CSS-pixel tolerance covers rasterization/input rounding at fractional browser
scales. JSON measurements and a Radius terminal screenshot are saved together.
Without the two explicit target variables it skips, leaving other browsers alone.

Local files, temporary files and shared memory are rejected. Unicode placeholder
and relative placements return `ENOTSUP`; animation is not implemented by this
pinned Ghostty engine. Clients must use direct, ordinary placements, with Unicode
placeholder mode disabled.

Wuffs decodes PNG synchronously inside WASM. The build uses `wasm32-wasi` to link
its C library, but does **not** provide a WASI host: the five linked descriptor
imports always return `EBADF`, and all other host imports except logging are
rejected. Images are limited to 32 MiB each, 64 MiB per screen, 4096 stored images
and 1024 placements. APC payloads are capped at 4 MiB per chunk. Decoding and
decompression are bounded before large pixel allocations. The reactor reserves
a 1 MiB stack; ordinary terminals retain the existing memory-reuse checks.
The Wuffs MIT notice ships in `radius/resources/licenses/wuffs.txt`.

Run `pnpm test terminal` from `radius/` for real-WASM regressions. The
`ghostty-graphics-electron.test.mjs` suite additionally checks actual pixels when
`RADIUS_ELECTRON_EXEC_PATH` and a leased `CODEX_VIRTUAL_DISPLAY_ID` are provided.
It covers query routing, PNG presentation, text redraws, deletion, alternate
screens, scrollback, reset, resize and negative-z backgrounds. No new terminal
animation or input delay is introduced.

## Keyboard protocols

`patches/keyboard-protocol.patch` answers Kitty keyboard queries and synchronizes
Ghostty's encoder from the active terminal state before each DOM key event.
Kitty push/pop, alternate-screen state, modifyOtherKeys and DEC keyboard modes
therefore use the same state as the parser. Key press, repeat and release events
carry physical key identity, text, unshifted codepoint and consumed modifiers;
printable and special keys do not bypass Ghostty's encoder.

The adapter's `macOptionIsMeta` option defaults to false. Radius enables it so
macOS Option combinations such as Option+period reach terminal applications as
Alt shortcuts instead of entering `≥`. The adapter uses the browser layout map
when available and otherwise falls back to DOM text or physical U.S. keys;
shifted Option combinations on other layouts need platform verification.
Ordinary Unicode, AltGraph and IME composition remain text input. macOS Command+V
and other platforms' Control+Shift+V use browser paste; Control+V reaches the
terminal application, including Codex's image-paste handler.

Run the regression suite against the actual shipped WASM with:

```sh
cd radius
pnpm exec tsx --tsconfig tsconfig.test.json --test test/terminal/ghostty-keyboard.test.ts
```
