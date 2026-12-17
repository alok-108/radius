# Radius Native Tabs

Build toolchain: **Swift 6.2 or newer**. `RadiusBrowserBridge` uses Swift 6
language mode and an explicitly owned main-actor teardown lifetime; the older presentation
target remains in Swift 5 mode during migration. The deployment target remains
macOS 13. Packaged/runtime compatibility across supported macOS versions still
requires release validation; a local unit-test pass is not that proof.

The direct native browser bridge is implemented but not enabled in the app.
See `radius/docs/native-browser-bridge.md` for its ownership, typed catalog,
source-only fork lane and explicit integration gates. The renderer snapshot/intent
path described below is still an essential migration dependency.

`RadiusNativeBrowserBinding` now offers an opt-in native owner for the existing
AppKit controls and supported viewports. It requires explicit product and native
decision handlers, projects coherent engine observations on a coalesced worker,
and sends browser commands with the shown revision fences without JSON delivery.
AppKit-owned sidebar preferences stay local. The temporary product-presentation
adapter does not supply browser authority. Two real-engine runs pass 35 checks
each and 114 focused tests pass debug/Release; default app bootstrap, all native
product surfaces and full acceptance remain pending. Reproduction and removal
criteria are in the bridge document.

This package renders the Radius tab sidebar with AppKit while leaving tab,
group, split, BrowserFrame, and WebContents ownership in the existing
Radius/Electron model.
The JavaScript bridge sends immutable state snapshots to Swift and receives
user intents back; Swift never creates a second browser-state authority.

Radius's existing HTML/CSS is a comparison target for native drawing. That
does not mean the application's renderer dependency has been removed. Swift
owns native style values; shared fixtures check selected geometry/behavior,
not complete product or Dia parity.

## Grouped new tabs — runtime verification pending (September 8, 2026)

`RadiusNativeBrowserBinding.createTab(inGroup:from:)` and the existing
`newTabInGroup` intent now request one native foreground creation using the
shown live group identity. Native create chooses placement; Swift does not
create then regroup or repair selection. Ordinary `newTab` uses no group or
opener. Both entry points are unpinned foreground commands.

The opt-in `newTabOptions` callback takes `(destination, shownObservation)`
and returns `RadiusNativeNewTabContent` (URL and muted default). For a group,
`RadiusNativeNewTabDestination.group` contains its shown native record and
product key. Product providers must resolve scoped content or throw; browser
placement/membership are not provider defaults. This replaces the earlier
single-argument callback; all local callers are updated, without a fallback.

Expanded/collapsed group creation and created-page viewport checks are prepared
in the public AppKit fixture but not executed while the display gate is closed.
Empty/product groups, metadata, complete menus and immediate composer/IME
focus still require integration and real verification. No Dia acceptance.

## Native group creation — runtime verification pending (September 8, 2026)

`NativeBrowserGroupCreation` owns source IDs, optional properties and the
shown revision fences. The fork expands complete splits, batches unpinning,
and owns grouping/order/selection. `nil` placement uses Chromium defaults;
explicit placement is an exact after-removal index. Known group IDs survive
partial failures, and neither the client nor window session retries or repairs
state. `NativeBrowserWindowSession.createGroup`, the binding's
`createGroup(containing:properties:at:from:)` and the existing `newGroup` intent
provide opt-in native dispatch without optimistic groups or renderer fallback.

213 focused Swift tests pass debug/Release. The engine/AppKit fixture compiles
against the appended 296-byte API but has **not run** on this increment.
Full menu composition, empty/product groups and native creation/selection/focus
runtime proof remain open; the display safety pause below remains in force.

## Native group properties (September 8, 2026)

The opt-in binding dispatches populated native-group disclosure and submitted
rename commands through `NativeBrowserWindowSession.updateGroup`. The typed
request retains shown model/layout revisions and owned UTF-8 text; the fork
owns title, color and collapsed state. Omitted fields remain unchanged, explicit
empty titles clear, and stale/foreign/replayed requests are fenced. The AppKit
rename sheet retains its opening envelope rather than rebasing submitted text.
`presentGroupRename(_:from:)` exposes native composition without JSON delivery.
Complete menus/keyboard/color-picker composition and group creation runtime/empty
product groups are still required; this is not default native ownership.

205 focused Swift tests pass debug/Release. Run-b of the group-property fixture
passes 165 engine/AppKit checks, including actual disclosure and rename
submit/cancel/concurrent-update rejection plus selected-split preservation.
However, its virtual display did not unregister after process exit. Further GUI
runs are paused pending a fresh login/reboot and verified clean inventory.
The runner now checks lingering terminal leases before launch and display
removal after exit; child success alone cannot pass the lab. See the goal and
capability ledgers for evidence and unchanged Dia/product acceptance gates.

## Motion architecture

The presentation layer follows the architecture observed in Dia rather than
copying Dia source code:

- stable presentation identities survive reorder and regroup operations;
- layout is computed separately from animation;
- active animations are retargeted instead of restarted;
- pointer drags update the dragged view directly and hand velocity to the
  settling spring;
- insertion, movement, removal, and non-animated layout updates are explicit;
- each screen uses Motion's display-linked animation environment;
- Reduce Motion changes transitions to immediate updates.

The state snapshot carries semantic browser state plus one-time migration
inputs for the initial sidebar width and section disclosure. Those preferences
are then owned and persisted by AppKit with `UserDefaults`; section toggles do
not cross the renderer command bridge. AppKit reads Reduce Motion directly
from `NSWorkspace` and observes system accessibility changes. Row and
pinned-tile dimensions, asymmetric insets, spacing, corner radii, and motion
constants are native values checked against the same fixtures as the renderer
layout model.

The native surface currently projects normal and pinned tabs, tab groups,
collapsed groups, split-tab slots, loading/audio state, cached favicons,
sidebar resizing/collapse, context-menu commands, direct drag reordering, and
an AppKit accessibility tree. In the supported single-pane layout it also owns
the browser viewport rectangle and the resting omnibox's central activation
surface. That surface emits a typed `focus-address` intent into the existing
Chromium-backed omnibox session while trailing React toolbar actions remain
interactive during the staged cutover. Commands are revisioned and emitted back
to the existing Radius tab context so Electron's TabStripModel remains
canonical. The protocol carries separate workspace, native tab-strip, and
native layout revisions; only matching revision domains are compared. Every
command receives a versioned acknowledgement. Native drag projections remain
visible until their accepted Electron revision arrives; rejection, failure, or
timeout restores the authoritative layout and shows a native error.

Sidebar width and project-section disclosure are AppKit presentation
preferences. Swift imports their legacy renderer values once, then persists
them with `UserDefaults`; section toggles no longer cross the renderer command
bridge. The width callback remains temporarily to keep the existing DOM
content reservation aligned until AppKit owns the complete content host.

The integrated AppKit editor is the default while the native shell is active.
Set `RADIUS_SWIFT_OMNIBAR=0` to force the standalone Objective-C++ fallback.
Swift owns first-responder text input, IME-safe
update boundaries, selection preview, inline completion, keyword entry,
single-line rich suggestion rows, favicons, answer/entity and tail-search
presentation, action pills, and typed input/resolve callbacks. The standalone
Objective-C++ overlay remains the explicit fallback while the remaining
packaged, accessibility, and unsupported-layout gates are completed.

The AppKit toolbar split control is enabled by default for supported native
browser windows. Set `VITE_RADIUS_NATIVE_SPLIT_CONTROL=0` to force the React
control. Its menu is projected directly inside this Swift package from the
authoritative shell snapshot. Swift owns menu geometry, interaction,
accessibility, and lifetime; selection emits one typed, revision-fenced command
to the Electron-backed split transaction path. Renderer-originated hover-card
and explicit fallback menus continue through the Objective-C++ compatibility
presenter and can no longer select the integrated Swift menu. The
exact-Electron isolated-display smoke is
`pnpm test:native-split-toolbar-virtual-display`; it verifies the native button,
identified Swift menu row, authoritative two-leaf split, and post-commit control
withdrawal.

`pnpm test:native-sidebar-drag-e2e` additionally verifies native tab AX
Press/Delete actions, Return/Space first-responder activation, and a 100 Hz
AppKit drag without moving the physical pointer.
`pnpm test:native-sidebar-multi-window-e2e` verifies distinct shell ownership
across two Electron windows and confirms that the surviving AppKit shell keeps
accepting newer-revision commands after the other shell is removed.

Native-sidebar hover cards are also integrated into this package and are the
default for `presentationTarget: 'native-shell-sidebar'`. Swift owns the child
panel, dynamic preview-row layout, action controls, button/card hover state,
delayed tooltips, accessibility, and teardown. The existing non-React renderer
presenter continues to own show/grace timing and payload preparation, and
Electron remains authoritative for tab state and mutations. Set
`RADIUS_SWIFT_TAB_HOVER_CARD=0` to force the Objective-C++ fallback; horizontal
and other legacy tab callers continue to use that fallback until their own
native migration.

The opt-in `RadiusNativeBrowserBinding` now owns hover scheduling and lifetime
directly through `RadiusNativeHoverController`. It requires explicit
`RadiusNativeHoverServices`:

- `prepare` receives the shown immutable native observation, exact target ID
  and ordered split preview IDs. It must return complete feature rows and real
  bookmark/action state; it must not hide supported actions to work around a
  missing provider. Chat branch labels, file paths and diff counts remain product
  data. Expensive reads/decoding belong off the UI actor. Superseded queries must
  honor cancellation and must not publish into UI on their own.
- `perform` receives a typed bookmark/split/chat/menu action with the exact
  shown context. It must execute through the authoritative feature/native
  service or throw; no successful no-op or renderer fallback is supplied.
  Preserve command fences across any async work. The binding handles
  `setPinned` directly through its native window session; it never delegates
  browser pin state to a product provider. Bookmarking and full chat/split
  service integration remain required.

`NativeBrowserPinning` is an immutable owner-bound request using the shown
model/layout revisions and shared native receipt sequence. The fork expands
the source pane to its complete native split collection, removes group
membership when pinning, and preserves selection and split topology. Default
placement is end-of-pinned/start-of-normal on a state change; an already-matching
state is a no-op. Explicit indices are exact after removing the collection;
cuts through groups or splits fail before mutation. No clamping, client-side
pin model, reorder repair or retry-after-possible-mutation is supplied.

For cross-pin drags, the binding converts the shown AppKit tile index to the
native leaf index, so a split tile cannot be cut. Unpin uses a shown stable
target anchor, or a verified empty-normal-region placeholder. Joining a live
group instead uses the native group command below, including a pinned source.
Browser receipts acknowledge commands;
only coherent observations update visible pin membership/order.

`NativeBrowserGrouping` uses the same shown revisions and receipt sequence for
entry, exit and movement between existing native groups. `GROUP_MOVE` bit 13
appends `move_to_group` at offset 272 (API size 280, scalar request size 40).
Swift resolves the shown product group key through its explicit native-token
mapping and translates the member insertion cut after removing the source.
Normal drops beside group headers resolve the entire group's boundary.

The fork expands one source pane to its complete split collection, unpins the
whole collection on group entry, and verifies exact order, pin/group/split
membership and selection. It rejects unknown/empty destinations, stale fences
and group/split cuts without clamping. Ungrouping uses a nil group; an already
pinned source must use the pin operation to enter the normal strip. Group
creation/rename/collapse, whole-group movement, cross-window transfer and
arbitrary multi-collection batching remain separate integration work.

The drag reducer keeps its neutral transition while the ghost overlaps its
source group, but a coalesced pointer event that fully clears that band may
enter another admitted group immediately. Existing entry/exit hysteresis is
retained, not claimed as measured Dia behavior. No native membership changes
during preview; the accepted mouse-up command is revision-fenced.

The existing AppKit card is reused. Cold/warm/grace/split dwell values currently
port Radius's renderer contract (500/0/140/650 ms, 350 ms warm persistence);
these are **not verified Dia parameters**. The native owner cancels stale data,
split dwell and card lifetime on drag, commands, scroll, root-size change,
window resignation, fullscreen and teardown. Row-to-card handoff is local;
receipts never replace native browser state. Each card owns its tooltip, long
split previews scroll within the host window, and replacement updates event
ownership. Slow cancellation cannot create an unbounded query backlog: at most
two preparations run, with one latest pending target. Shutdown drains outstanding
providers and actions after cancelling presentation. No favicon fetch or browser
materialization is needed for this card's
existing text/symbol presentation.

This does not enable default native application composition. Keep the legacy
presenter until native product providers, packaged behavior, all horizontal/
pinned/group cases, keyboard/VoiceOver, and the paired Dia gates pass. The linked
probe uses explicitly scoped fresh-fixture metadata, not a production provider.
The goal/capability ledgers record current test artifacts and remaining work.

The native-sidebar profile switcher is integrated as an AppKit `NSMenu` in
`RadiusNativeProfileMenu.swift`. It anchors directly to the Swift-owned profile
button, while main supplies the ordered profile snapshot and directly applies
the selected semantic command. The renderer compatibility service only asks
main to open the menu. Set
`RADIUS_SWIFT_PROFILE_MENU=0` to force the Objective-C++ fallback. Horizontal
and sidebar-overlay callers continue to use the legacy screen-point target.

Native-sidebar tab search is integrated as an AppKit `NSMenu` in
`RadiusNativeTabSearchMenu.swift` and is the default for
`presentationTarget: 'native-shell-tab-search-control'`. It anchors directly
to the Swift-owned search button and owns filtering, native row geometry,
keyboard traversal, hover selection, accessibility, and prompt lifetime. The
renderer service supplies an immutable open-tab/recently-closed snapshot and
applies the returned semantic result; Electron remains authoritative for
committed tab state. Set `RADIUS_SWIFT_TAB_SEARCH=0` to force the Objective-C++
fallback for comparison.

Native-sidebar tab and group context menus are integrated in
`RadiusNativeContextMenu.swift`. Main supplies one presenter-independent menu
model, and Swift anchors it directly to the current tab row, split segment, or
group header. AppKit owns menu interaction and returns only a semantic action
and stable target IDs. Rename Tab and double-clicking a tab edit its title in
place using `RadiusNativeInlineTabTitle`, including split members and pinned
tiles. Return or clicking away commits; Escape, removal and teardown cancel.
The lazily created AppKit field editor preserves drafts across page updates,
does not change row geometry, and sends the existing title-override command
for the original tab using the current revision. Rename Group still uses
`RadiusNativeRenameSheetSession`. The menu result marks that action as handled
natively so renderer prompts do not reopen. Other actions already represented
by `RadiusNativeTabCommand` or `RadiusNativeGroupCommand` are emitted directly
from Swift through the same revision-fenced command path. Set
`RADIUS_SWIFT_TAB_CONTEXT_MENU=0` to force the Electron `Menu` fallback;
horizontal, background, section, and overlay callers continue to use that
fallback.

USB, Bluetooth, Serial, HID, and client-certificate chooser presentation is
integrated in `RadiusNativeChooserDialog.swift`. The renderer-window chooser
service owns prompt observation and one cross-pane queue, while Swift owns the
340-by-286-point AppKit card, direct browser-card placement, selection, live
device-list updates, cancellation, accessibility, and focus restoration.
Electron remains authoritative for the request and selected result. Set
`RADIUS_SWIFT_CHOOSER_DIALOG=0` to force the standalone Objective-C++ fallback;
set `RADIUS_NATIVE_CHOOSER_FALLBACK=0` to forbid fallback while validating the
integrated path.

The cross-language wire vocabulary is generated from
`src/shared/native-shell/protocol-schema.json`. After changing that manifest,
regenerate and verify the checked-in TypeScript, Swift, and fixture outputs:

```sh
pnpm generate:native-shell-protocol
pnpm check:native-shell-protocol
```

## Direct native window owner (not product-enabled)

`RadiusBrowserWindow.NativeBrowserWindowSession` owns a window-scoped native
bridge handle, coherent catalog/active-navigation observations, exclusive
viewport/decision leases and command shutdown. It depends on
`RadiusBrowserBridge`, not renderer services. Both modules use Swift 6 complete
concurrency in linked verification. Commands are fenced to the observation
shown to the user; receipts do not become an alternate tab or history model.

Geometry delivery returns `NativeBrowserWindowPresentationOutcome`. A fresh
stale receipt with no mutation, retained viewport ownership and an advancing
model/layout revision in the same native window is marked `superseded`. The
session coalesces a fresh observation; AppKit must project and lay out that
observation before preparing new geometry. The rejected geometry is never
restamped or replayed. Other failures—including viewport-only conflicts, lost
leases, ambiguous/older receipts and possible mutations—remain errors. This
presentation-only policy never suppresses stale tab/navigation/focus commands.

Default production composition still supplies renderer-built shell state and
intent delivery. The opt-in `RadiusNativeBrowserBinding` now binds actual
AppKit controls, layout and supported viewports to this native owner; complete
application/window bootstrap, product services and native prompt composition
remain required. Engine-authoritative slot/split topology is
available in the coherent typed window observation; its IDs and optional weights
must be used rather than reconstructing layout from membership tokens.
Do not silently enable this partial owner in the
product or infer an approved HTML-shell exception. See
`radius/docs/native-browser-bridge.md` for exact proof boundaries and remaining
adapter-removal gates.

## Local verification

From this directory:

```sh
swift test
```

From `radius/`:

```sh
pnpm build:native:addons
pnpm check:native-shell-protocol && pnpm test native-shell
RADIUS_ELECTRON_EXEC_PATH=/absolute/path/to/Electron pnpm test:native-downloads-popover-virtual-display
RADIUS_ELECTRON_EXEC_PATH=/absolute/path/to/Electron pnpm test:native-password-save-prompt-virtual-display
RADIUS_ELECTRON_EXEC_PATH=/absolute/path/to/Electron pnpm test:native-chooser-dialog-virtual-display
pnpm test:tab-hover-card-virtual-display:visual
pnpm test:profile-menu-virtual-display
pnpm test:tab-search-virtual-display
pnpm test:tab-context-menu-virtual-display
```

From the repository root, resolve and launch the exact shared Electron lane:

```sh
make radius-electron-env \
  LOCAL_ELECTRON_OUT_ROOT=/Users/dev/inspector/electron-dev/src/out \
  ELECTRON_BUILD=TestingSisoLocal

VITE_RADIUS_NATIVE_SHELL=1 \
RADIUS_SWIFT_TAB_HOVER_CARD=1 \
RADIUS_SWIFT_TAB_SEARCH=1 \
RADIUS_SWIFT_TAB_CONTEXT_MENU=1 \
RADIUS_AUTH_BYPASS=1 \
BROWSER_SHELL_SKIP_STARTUP_NUX=1 \
BROWSER_SHELL_USER_DATA_DIR=/tmp/radius-native-shell-test \
SLOT=9 \
make dev-local-electron \
  LOCAL_ELECTRON_OUT_ROOT=/Users/dev/inspector/electron-dev/src/out \
  ELECTRON_BUILD=TestingSisoLocal
```
