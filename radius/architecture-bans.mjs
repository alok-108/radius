// Architecture bans: rules about how Radius code is written, enforced by ESLint.
//
// Each entry becomes one lint rule, `radius-bans/<id>`, that applies only to
// the entry's files. eslint.config.mjs loads this list through
// scripts/eslint/architecture-bans-plugin.mjs, so a violation shows up in the
// editor and fails `pnpm lint:eslint`. These rules replace tests that used to
// read product source and match its text (TESTING.md, "Never assert on source
// text").
//
// To add a ban, append an object to the group it belongs to:
//
//   id       short kebab-case name of the rule; it must be unique
//   files    globs relative to radius/ that the rule covers
//            (optional `ignores`: globs to leave out). A glob that starts
//            with packages/ is relative to the repository root instead:
//            `pnpm lint:eslint` lints those packages in a second run from
//            the root, because ESLint skips files outside radius/.
//   message  what the reader should do instead, and why; ESLint shows it
//   syntax   an esquery selector for the forbidden code
//            (https://eslint.org/docs/latest/extend/selectors), OR
//   import   a module that must not be imported at run time. `import type` is
//            always allowed. 'react' is that exact module, '@xterm/*' is
//            anything under @xterm/, and '*/chat-sqlite' is any path ending in
//            /chat-sqlite (so ./chat-sqlite and @main/lib/chat/chat-sqlite).
//   example  { file, code }: an existing file the rule covers and the smallest
//            code that breaks the rule
//
// test/dev/architecture-bans.test.mjs lints every example as if it were that
// file, with the real ESLint config, and fails unless the ban's rule reports
// it. A ban whose selector matches nothing, or whose file was renamed, cannot
// pass quietly.
//
// A ban must report nothing on the current source. If it fires on code that is
// correct, the ban is wrong: narrow it or delete it. Do not silence it with an
// eslint-disable comment.

const selectors = (...parts) => parts.join(', ')

export default [
  // Main process: SQLite and other slow work stay off the main thread.
  {
    id: 'recently-closed-no-sync-electron-ledger',
    files: ['src/main/features/{tabs/recently-closed-store,native-browser/native-browser-tabs}.ts'],
    syntax: 'Identifier[name=/^(get|set|record|remove|clear)BrowserRecentlyClosed/]',
    message: 'Do not call the synchronous Electron recently-closed ledger from the main thread; go through the undo ledger storage worker (undoLedgerStorage in recently-closed-storage-runtime).',
    example: {
      file: 'src/main/features/tabs/recently-closed-store.ts',
      code: 'export const closedTabs = (session) => session.getBrowserRecentlyClosedTabs()\n',
    },
  },
  {
    id: 'recently-closed-no-disk-backend-on-main',
    files: ['src/main/features/{tabs/recently-closed-store,native-browser/native-browser-tabs}.ts'],
    import: '*/recently-closed-storage-service',
    message: 'The recently-closed disk backend runs in the storage worker; main-thread adapters reach it through recently-closed-storage-runtime.',
    example: {
      file: 'src/main/features/native-browser/native-browser-tabs.ts',
      code: "import { createUndoLedgerStorage } from '@main/features/tabs/recently-closed-storage-service'\nexport default createUndoLedgerStorage\n",
    },
  },
  {
    id: 'chat-history-ipc-no-sqlite',
    files: ['src/main/lib/chat/chat-history-ipc.ts'],
    import: '*/chat-sqlite',
    message: 'Chat history IPC runs on the main thread; it must reach SQLite only through the ChatStorage it is given.',
    example: {
      file: 'src/main/lib/chat/chat-history-ipc.ts',
      code: "import { openAgentChatDatabase } from './chat-sqlite'\nexport default openAgentChatDatabase\n",
    },
  },
  {
    id: 'chat-history-ipc-no-history-store',
    files: ['src/main/lib/chat/chat-history-ipc.ts'],
    import: '*/chat-history-store',
    message: 'Chat history IPC runs on the main thread; it must reach SQLite only through the ChatStorage it is given.',
    example: {
      file: 'src/main/lib/chat/chat-history-ipc.ts',
      code: "import { SqliteChatHistoryStore } from './chat-history-store'\nexport default SqliteChatHistoryStore\n",
    },
  },
  {
    id: 'chat-turn-service-no-sync-viewport-projection',
    files: ['src/main/lib/chat/chat-turn-service.ts'],
    syntax: "Identifier[name='projectChatTurnForViewport']",
    message: 'Do not reduce a whole turn synchronously on the main thread; apply bounded batches with yields (ChatTurnViewportProjector.applyBatch / hydration.precomputeViewportProjection).',
    example: {
      file: 'src/main/lib/chat/chat-turn-service.ts',
      code: 'export const projected = projectChatTurnForViewport(events)\n',
    },
  },
  {
    id: 'import-discovery-background-no-sync-scanner',
    files: ['src/main/features/profiles/import/browser-import-discovery-background.ts'],
    import: '*/browser-import-discovery',
    message: 'Discovery must run in the worker. Importing the synchronous scanner here would let it run on the main process event loop.',
    example: {
      file: 'src/main/features/profiles/import/browser-import-discovery-background.ts',
      code: "import { discoverBrowserImports } from './browser-import-discovery.ts'\nexport default discoverBrowserImports\n",
    },
  },
  {
    id: 'no-better-sqlite3',
    files: ['src/**/*.{ts,tsx}'],
    import: 'better-sqlite3',
    message: "Radius persistence uses Electron's node:sqlite; better-sqlite3 is not packaged.",
    example: {
      file: 'src/main/lib/persistence/sqlite-database.ts',
      code: "import Database from 'better-sqlite3'\nexport default Database\n",
    },
  },

  // Main process: agent runners and the terminal.
  {
    id: 'codex-runner-no-legacy-emit-event',
    files: ['src/main/lib/codex/codex-bridge-runner.ts'],
    syntax: "MemberExpression[property.name='emitEvent']",
    message: 'The Codex runner emits canonical Radius events (emitCanonicalEvents); the legacy sink.emitEvent path bypasses the normalizer.',
    example: {
      file: 'src/main/lib/codex/codex-bridge-runner.ts',
      code: 'export const emit = (sink, event) => sink.emitEvent(event)\n',
    },
  },
  {
    id: 'cursor-runner-no-electron',
    files: ['src/main/lib/cursor/cursor-agent-runner.ts'],
    import: 'electron',
    message: 'The Cursor runner is loaded by the external harness worker process, which has no Electron. Take what it needs from the environment (for example RADIUS_USER_DATA_PATH).',
    example: {
      file: 'src/main/lib/cursor/cursor-agent-runner.ts',
      code: "import { app } from 'electron'\nexport default app\n",
    },
  },
  {
    id: 'terminal-no-child-process',
    files: ['src/main/lib/terminal/terminal-{service,session}.ts'],
    import: 'node:child_process',
    message: 'Terminals are real pseudo-terminals from node-pty; piped child_process output breaks interactive programs.',
    example: {
      file: 'src/main/lib/terminal/terminal-session.ts',
      code: "import { spawn } from 'child_process'\nexport default spawn\n",
    },
  },

  // Main process: settings, dialogs and sync.
  {
    id: 'settings-no-native-password-library',
    files: ['src/main/features/settings/**/*.ts'],
    syntax: "Identifier[name='openNativeLibrarySessionEntry']",
    message: 'Passwords is not available in Settings: settings code must not open the unfinished native password library. Saved-data actions go through handleSavedDataAction behind isSettingsActionAvailable.',
    example: {
      file: 'src/main/features/settings/settings-router.ts',
      code: 'export const open = (engine) => openNativeLibrarySessionEntry(engine)\n',
    },
  },
  {
    id: 'sync-settings-no-console',
    files: ['src/main/features/sync/sync-settings.ts'],
    syntax: "MemberExpression[object.name='console']",
    message: 'Sync settings actions handle the recovery key. Never log from this file.',
    example: {
      file: 'src/main/features/sync/sync-settings.ts',
      code: "console.log('recovery')\n",
    },
  },
  {
    id: 'sync-settings-no-clipboard',
    files: ['src/main/features/sync/sync-settings.ts'],
    syntax: "Identifier[name='clipboard']",
    message: 'The sync recovery key is saved to a private file only. Never put it on the clipboard.',
    example: {
      file: 'src/main/features/sync/sync-settings.ts',
      code: "clipboard.writeText('recovery')\n",
    },
  },
  {
    id: 'dialog-playground-no-side-effects',
    files: ['src/main/features/dialogs/dialog-playground.ts'],
    syntax: selectors(
      'Identifier[name=/^(safeStorage|keytar|markWarningDecision|downloadService)$/]',
      "MemberExpression[property.name='openExternal']",
    ),
    message: 'The dialog playground only previews dialogs. It must not read credentials, decide downloads or open external URLs.',
    example: {
      file: 'src/main/features/dialogs/dialog-playground.ts',
      code: "shell.openExternal('https://example.test')\n",
    },
  },
  {
    id: 'extension-install-dialog-no-html-window',
    files: ['src/main/features/browser-extensions/install-dialog.ts'],
    syntax: selectors(
      "NewExpression[callee.name='BrowserWindow']",
      'CallExpression[callee.property.name=/^(executeJavaScript|loadURL|loadFile)$/]',
    ),
    message: 'The extension install prompt is the native overlay or an Electron message box, never an HTML window: a transparent window loses to active <contentview> tabs.',
    example: {
      file: 'src/main/features/browser-extensions/install-dialog.ts',
      code: "export const load = (dialogWindow) => dialogWindow.loadURL('about:blank')\n",
    },
  },

  // Main process: browser harness (what an agent may do to the browser).
  {
    id: 'agent-tabs-no-focus-command',
    files: ['src/main/features/browser-harness/agent-tabs/**/*.ts'],
    syntax: selectors(
      'Property[key.name=/^(kind|type)$/] > Literal[value=/^(focus|activate)$/]',
      'BinaryExpression[left.property.name=/^(kind|type)$/] > Literal[value=/^(focus|activate)$/]',
      'SwitchStatement[discriminant.property.name=/^(kind|type)$/] > SwitchCase > Literal[value=/^(focus|activate)$/]',
    ),
    message: 'Agents cannot bring a tab or window to the foreground: agent-tabs code must not issue or handle a focus or activate command.',
    example: {
      file: 'src/main/features/browser-harness/agent-tabs/agent-tabs-controller.ts',
      code: "export const command = { kind: 'focus' }\n",
    },
  },
  {
    id: 'harness-operations-no-webcontents-input',
    files: ['src/main/features/browser-harness/operations/**/*.ts'],
    syntax: selectors(
      'MemberExpression[property.name=/^(sendInputEvent|executeJavaScript)$/]',
      "MemberExpression[property.name='insertText'][object.name=/^(wc|webContents)$/]",
      "MemberExpression[property.name='insertText'][object.property.name='webContents']",
    ),
    message: 'Browser harness operations drive pages through the CDP page session (getBrowserPageSession(wc)), not WebContents.sendInputEvent/executeJavaScript/insertText.',
    example: {
      file: 'src/main/features/browser-harness/operations/input-dispatch.ts',
      code: "export const type = (webContents) => webContents.insertText('text')\n",
    },
  },
  {
    id: 'harness-operations-clipboard-text-only',
    files: ['src/main/features/browser-harness/operations/**/*.ts'],
    syntax: 'CallExpression[callee.property.name=/^(readHTML|readRTF|readImage)$/]',
    message: 'Browser harness clipboard operations read text through the clipboard adapter only; do not read HTML, RTF or image clipboard contents.',
    example: {
      file: 'src/main/features/browser-harness/operations/clipboard.ts',
      code: 'export const html = (clipboard) => clipboard.readHTML()\n',
    },
  },
  {
    id: 'browser-run-sandbox-no-node-fetch',
    files: ['src/main/features/browser-harness/user-runtime/sandbox/web-primitives.ts'],
    syntax: "Identifier[name='fetch']",
    message: "The browser_run sandbox must not expose Node's fetch; the per-tab runtime installs the page-scoped fetch (createBrowserRunPageFetch).",
    example: {
      file: 'src/main/features/browser-harness/user-runtime/sandbox/web-primitives.ts',
      code: 'export const primitives = { request: globalThis.fetch }\n',
    },
  },
  {
    id: 'agent-browser-session-no-turn-keyed-state',
    files: ['src/main/features/browser-harness/session/agent-browser-session.ts'],
    syntax: selectors(
      "CallExpression[callee.property.name=/^(get|set|has|delete)$/][arguments.0.name='turnId']",
      "CallExpression[callee.property.name=/^(get|set|has|delete)$/][arguments.0.property.name='turnId']",
      "MemberExpression[computed=true][property.name='turnId']",
      "MemberExpression[computed=true][property.property.name='turnId']",
    ),
    message: "Agent browser session identity is durable across turns: keep it on the session's activePage and do not key session state by turn id.",
    example: {
      file: 'src/main/features/browser-harness/session/agent-browser-session.ts',
      code: 'export const pageFor = (pages, turnId) => pages.get(turnId)\n',
    },
  },

  // Preload.
  {
    id: 'page-preload-no-text-selection',
    files: ['src/preload/contentview-keybindings.ts'],
    syntax: selectors('Identifier[name=/TextSelection/]', 'Literal[value=/text.selection/i]'),
    message: 'The page preload runs in every website; chat text selection belongs to the shared chat shell (ChatTextSelectionToolbar), not here.',
    example: {
      file: 'src/preload/contentview-keybindings.ts',
      code: 'export function reportChatTextSelection() {}\n',
    },
  },
  {
    id: 'preload-no-native-browser-tabs-ipc',
    files: ['src/preload/lib/browser-shell.ts'],
    syntax: selectors('Identifier[name=/^NATIVE_BROWSER_TABS_/]', 'Literal[value=/^browser-shell:native-browser-tabs:/]'),
    message: 'browserShell.nativeBrowser current-window tab operations run in the page world through window.webContents (runNativeBrowserCurrentWindowOperation); do not route them over a NATIVE_BROWSER_TABS_ IPC channel.',
    example: {
      file: 'src/preload/lib/browser-shell.ts',
      code: 'export const move = (ipcRenderer) => ipcRenderer.invoke(NATIVE_BROWSER_TABS_MOVE_CHANNEL)\n',
    },
  },
  {
    id: 'download-warning-presenter-no-side-effects',
    files: ['src/main/features/downloads/downloads.ts'],
    syntax: "FunctionDeclaration[id.name='presentDownloadWarning'] Identifier[name=/^(markWarningDecision|downloadService)$/]",
    message: 'presentDownloadWarning only shows the dialog and returns the choice; the dialog playground calls it for previews. Record the decision (downloadService.markWarningDecision) in the caller.',
    example: {
      file: 'src/main/features/downloads/downloads.ts',
      code: "export async function presentDownloadWarning(window, request) {\n  downloadService.markWarningDecision(request.downloadId, 'keep')\n}\n",
    },
  },

  // Renderer: startup and observability.
  {
    id: 'window-session-closed-import-graph',
    files: ['src/{renderer/browser-runtime/{window-session,native-window-session},shared/browser-runtime/window-session-client}.ts'],
    syntax: ":matches(ImportDeclaration[importKind!='type'], ExportNamedDeclaration[source][exportKind!='type'], ExportAllDeclaration[exportKind!='type'], ImportExpression)[source.value!=/^(\\.\\/native-window-session|@inspector\\/browser-runtime\\/client|@shared\\/browser-runtime\\/window-session-client)(\\.ts)?$/]",
    message: 'The window session starts before the UI loads, so its module graph is closed: at run time these files may import only ./native-window-session, @inspector/browser-runtime/client and @shared/browser-runtime/window-session-client. Use `import type` for types. To add a module to the graph, add it to this ban (files and allowed imports).',
    example: {
      file: 'src/renderer/browser-runtime/window-session.ts',
      code: "import { tabManager } from '@renderer/features/tabs/runtime/tab-manager'\nexport default tabManager\n",
    },
  },
  {
    // window-session-closed-import-graph trusts @inspector/browser-runtime/client,
    // so the package core it reaches must stay closed too.
    id: 'browser-runtime-core-closed-graph',
    files: ['packages/browser-runtime/src/{index,client,contracts,session,capabilities}.ts'],
    syntax: ":matches(ImportDeclaration[importKind!='type'], ExportNamedDeclaration[source][exportKind!='type'], ExportAllDeclaration[exportKind!='type'], ImportExpression)[source.value!=/^\\.\\/(index|client|contracts|session|capabilities)(\\.ts)?$/]",
    message: 'The browser-runtime core is dependency-free and part of the window session\'s pre-UI import graph: at run time it may import only its sibling core files (index, client, contracts, session, capabilities). Electron and React belong in ./electron-driver and ./react. Use `import type` for types.',
    example: {
      file: 'packages/browser-runtime/src/client.ts',
      code: "import { useSyncExternalStore } from 'react'\nexport default useSyncExternalStore\n",
    },
  },
  {
    id: 'internal-page-imports-sentry-first',
    files: ['src/renderer/internal-pages/*/main.tsx'],
    syntax: "Program > :first-child:not(ImportDeclaration[source.value='@renderer/lib/observability/sentry-runtime'])",
    message: 'An internal page entrypoint must import @renderer/lib/observability/sentry-runtime first so Sentry is installed before any other module runs.',
    example: {
      file: 'src/renderer/internal-pages/files/main.tsx',
      code: "import React from 'react'\nimport { initSentryRenderer } from '@renderer/lib/observability/sentry-runtime'\nexport default [React, initSentryRenderer]\n",
    },
  },
  {
    id: 'renderer-entry-no-static-imports',
    files: ['src/renderer/main.tsx'],
    syntax: "ImportDeclaration[importKind!='type']",
    message: 'The host renderer entrypoint logs a startup breadcrumb before loading the app graph: use dynamic import() here, not static imports.',
    example: {
      file: 'src/renderer/main.tsx',
      code: "import React from 'react'\nexport default React\n",
    },
  },
  {
    id: 'renderer-no-event-loop-block-integration',
    files: ['src/renderer/**/*.{ts,tsx}'],
    syntax: "Identifier[name='eventLoopBlockIntegration']",
    message: 'Do not enable the renderer event-loop-block heartbeat: background renderers are timer-throttled and it reports false ApplicationNotResponding events (RADIUS-AA).',
    example: {
      file: 'src/renderer/lib/observability/sentry-runtime.ts',
      code: 'export const integrations = [Sentry.eventLoopBlockIntegration()]\n',
    },
  },

  // Renderer: chat.
  {
    id: 'chat-page-streaming-ignores-visibility',
    files: ['src/renderer/internal-pages/chat/{use-chat-history.ts,use-chat-transcript.tsx}'],
    syntax: selectors(
      "ConditionalExpression[test.name='isInternalChatPageVisible'][consequent.name='isStreaming']",
      "ConditionalExpression[test.argument.name='isInternalChatPageVisible'][alternate.name='isStreaming']",
      ":matches(VariableDeclarator, Property, JSXExpressionContainer) > LogicalExpression[operator='&&'][left.name='isInternalChatPageVisible'][right.name='isStreaming']",
      ":matches(VariableDeclarator, Property, JSXExpressionContainer) > LogicalExpression[operator='&&'][left.name='isStreaming'][right.name='isInternalChatPageVisible']",
    ),
    message: 'Give the transcript the real streaming state while the tab is hidden; forcing it off collapses the live Working block and re-animates it on tab return.',
    example: {
      file: 'src/renderer/internal-pages/chat/use-chat-history.ts',
      code: 'export const transcriptIsStreaming = (isInternalChatPageVisible, isStreaming) => isInternalChatPageVisible ? isStreaming : false\n',
    },
  },
  {
    id: 'chat-transport-no-throttled-interval',
    files: ['src/renderer/features/chat/transport/browser-shell-chat-transport.ts'],
    syntax: selectors("CallExpression[callee.name='setInterval']", "CallExpression[callee.property.name='setInterval']"),
    message: 'Use setUnthrottledInterval: a hidden window throttles setInterval and starves the journal resume poll and the browser-control lease.',
    example: {
      file: 'src/renderer/features/chat/transport/browser-shell-chat-transport.ts',
      code: 'export const timer = window.setInterval(() => {}, 1000)\n',
    },
  },
  {
    id: 'chat-command-bridge-no-active-tab',
    files: ['src/renderer/features/tabs/hooks/chat-command-bridge.ts'],
    syntax: "Identifier[name='getActiveTab']",
    message: "A chat command bridge resolves its own tab (getTab), never the window's active tab; backgrounded chat pages must keep working.",
    example: {
      file: 'src/renderer/features/tabs/hooks/chat-command-bridge.ts',
      code: 'export const tabFor = (deps) => deps.getActiveTab()\n',
    },
  },
  {
    id: 'chat-shell-service-read-only',
    files: ['src/renderer/features/chat/host/renderer-chat-shell-service.ts'],
    import: '*/renderer-chat-conversation-service',
    message: 'The native-shell chat projection is read-only: it reads rendererChatHostStore and must not reach the service that mutates conversations.',
    example: {
      file: 'src/renderer/features/chat/host/renderer-chat-shell-service.ts',
      code: "import { rendererChatConversationService } from './renderer-chat-conversation-service'\nexport default rendererChatConversationService\n",
    },
  },
  {
    id: 'chat-model-controls-no-cursor-branch',
    files: ['src/renderer/internal-pages/chat/use-chat-model-controls.ts'],
    syntax: "Identifier[name='CURSOR_AGENT_PROVIDER_ID']",
    message: 'Composer controls come from the model catalog. Do not branch on the Cursor provider id here.',
    example: {
      file: 'src/renderer/internal-pages/chat/use-chat-model-controls.ts',
      code: 'export const isCursor = (runtime) => runtime.providerId === CURSOR_AGENT_PROVIDER_ID\n',
    },
  },
  {
    id: 'suggestion-menu-no-keydown-listener',
    files: ['src/renderer/features/chat/input/browser-shell-suggestion-menu.tsx'],
    syntax: "CallExpression[callee.property.name='addEventListener'][arguments.0.value='keydown']",
    message: 'Suggestion menu keys go through the TipTap suggestion onKeyDown callback. A document-level keydown listener double-handles Enter and Tab.',
    example: {
      file: 'src/renderer/features/chat/input/browser-shell-suggestion-menu.tsx',
      code: "document.addEventListener('keydown', () => {})\n",
    },
  },

  // Renderer: services, tabs and browser chrome.
  {
    id: 'renderer-services-no-react',
    files: ['src/renderer/features/**/renderer-*-service.ts'],
    import: 'react',
    message: 'Renderer services own state outside React; a component or hook subscribes to them, never the reverse.',
    example: {
      file: 'src/renderer/features/chat/host/renderer-chat-conversation-service.ts',
      code: "import React from 'react'\nexport default React\n",
    },
  },
  {
    id: 'workspace-services-no-recent-projects-store',
    files: ['src/renderer/features/tabs/runtime/{project-workspace-service,renderer-newtab-attachment-service}.ts'],
    syntax: "Identifier[name='recentProjectsStore']",
    message: 'Workspace services open tabs through the workspace-tab path; recording recent projects belongs to the host command service.',
    example: {
      file: 'src/renderer/features/tabs/runtime/project-workspace-service.ts',
      code: 'export const record = (project) => recentProjectsStore.recordProjectOpen(project)\n',
    },
  },
  {
    id: 'content-viewport-no-direct-bind',
    files: ['src/renderer/features/contentview/components/content-viewport.tsx'],
    syntax: 'CallExpression[callee.property.name=/^(bindWebContents|unbindWebContents)$/]',
    message: 'A viewport component must not bind or unbind a ContentView itself; rendererContentViewHostService owns that lifetime across remounts.',
    example: {
      file: 'src/renderer/features/contentview/components/content-viewport.tsx',
      code: 'export const unbind = (element) => element.unbindWebContents()\n',
    },
  },
  {
    id: 'cell-top-bar-no-chat-host-context',
    files: ['src/renderer/features/shell/components/browser-cell-top-bar.tsx'],
    syntax: "CallExpression[callee.name='useBrowserShellChatHost']",
    message: 'The cell top bar must read chat state through useChatHostState so it does not re-render on every chat host change.',
    example: {
      file: 'src/renderer/features/shell/components/browser-cell-top-bar.tsx',
      code: 'export const useHost = () => useBrowserShellChatHost()\n',
    },
  },
  {
    id: 'address-bar-no-portal',
    files: ['src/renderer/features/navigation/components/address-bar.tsx'],
    syntax: "Identifier[name='createPortal']",
    message: 'Address bar editing and suggestions are native. Do not portal a DOM suggestions dropdown from the collapsed address bar.',
    example: {
      file: 'src/renderer/features/navigation/components/address-bar.tsx',
      code: 'export const dropdown = (ReactDOM, node) => ReactDOM.createPortal(node, document.body)\n',
    },
  },
  {
    id: 'renderer-no-retired-terminal-toggle',
    files: ['src/renderer/**/*.{ts,tsx}'],
    syntax: "Literal[value='terminal.toggle']",
    message: 'The terminal.toggle shortcut was retired (migrated to terminal.split-down). Do not bind or run it in the renderer; the chrome terminal button is the only toggle entry point.',
    example: {
      file: 'src/renderer/features/shell/components/browser-cell-top-bar.tsx',
      code: "useBrowserShortcut('terminal.toggle', () => {})\n",
    },
  },
  {
    id: 'renderer-no-removed-address-bar-channels',
    files: ['src/renderer/**/*.{ts,tsx}'],
    syntax: 'Literal[value=/^browser-shell:(focus|cancel)-active-address-bar$/]',
    message: 'These IPC channels were removed; address bar focus goes through rendererOmniboxFocusedSessionService.',
    example: {
      file: 'src/renderer/features/tabs/context/tabs-context.tsx',
      code: "export const channel = 'browser-shell:focus-active-address-bar'\n",
    },
  },
  {
    id: 'renderer-no-update-target-url',
    files: ['src/renderer/**/*.{ts,tsx}'],
    syntax: "Literal[value='update-target-url']",
    message: 'The link target preview is drawn by the native Electron host; do not handle update-target-url in the renderer.',
    example: {
      file: 'src/renderer/features/shell/components/browser-cell-content.tsx',
      code: "export const listen = (webContents) => webContents.on('update-target-url', () => {})\n",
    },
  },
  {
    id: 'file-viewer-panel-no-document-fonts',
    files: ['src/renderer/features/file-viewer/components/file-viewer-panel.tsx'],
    syntax: selectors(
      "MemberExpression[property.name='fonts'][object.name='document']",
      "MemberExpression[property.name='fonts'][object.property.name='document']",
    ),
    message: 'File viewer tab icons are SVG data URIs from @inspector/brand-icons/file-icons; do not wait on document.fonts to draw them.',
    example: {
      file: 'src/renderer/features/file-viewer/components/file-viewer-panel.tsx',
      code: 'export const ready = document.fonts.ready\n',
    },
  },

  // Renderer: project-git diff panel.
  {
    id: 'diff-panel-no-scroll-workarounds',
    files: ['src/renderer/features/project-git/diff/components/project-git-diff-panel.tsx'],
    syntax: 'Identifier[name=/^(requestAnimationFrame|scrollIntoView|overflowAnchor)$/]',
    message: 'The diff panel positions scroll by exact arithmetic through VirtualList (scrollToIndex/scrollToTop); do not add frame timers, scrollIntoView or overflow-anchor workarounds here.',
    example: {
      file: 'src/renderer/features/project-git/diff/components/project-git-diff-panel.tsx',
      code: 'requestAnimationFrame(() => {})\n',
    },
  },
  {
    id: 'diff-panel-stable-row-callbacks',
    files: ['src/renderer/features/project-git/diff/components/project-git-diff-panel.tsx'],
    syntax: 'JSXAttribute[name.name=/^(onRequestLoad|onToggleCollapsed)$/] > JSXExpressionContainer > :matches(ArrowFunctionExpression, FunctionExpression)',
    message: 'DiffFileSection is memoized: pass the stable requestFileLoad/toggleFileCollapsed callbacks, not a new inline function per render.',
    example: {
      file: 'src/renderer/features/project-git/diff/components/project-git-diff-panel.tsx',
      code: 'export const row = <DiffFileSection onRequestLoad={() => {}} />\n',
    },
  },

  // Renderer: terminal (Ghostty).
  {
    id: 'terminal-no-xterm',
    files: ['src/renderer/features/terminal/**/*.{ts,tsx}'],
    import: '@xterm/*',
    message: 'The terminal renders through @inspector/ghostty-terminal; do not import xterm.',
    example: {
      file: 'src/renderer/features/terminal/terminal-view-retention.ts',
      code: "import { Terminal } from '@xterm/xterm'\nexport default Terminal\n",
    },
  },
  {
    id: 'terminal-no-fit',
    files: ['src/renderer/features/terminal/**/*.{ts,tsx}'],
    syntax: "CallExpression[callee.property.name='fit']",
    message: 'Use proposeDimensions() minus TERMINAL_BOTTOM_GUTTER_ROWS; fit() can clip the prompt at the dock edge.',
    example: {
      file: 'src/renderer/features/terminal/use-terminal-views.ts',
      code: 'export const resize = (view) => view.fitAddon.fit()\n',
    },
  },
  {
    id: 'terminal-views-no-dispose',
    files: ['src/renderer/features/terminal/use-terminal-views.ts'],
    syntax: selectors(
      "CallExpression[callee.property.name='dispose'][callee.object.name='terminal']",
      "CallExpression[callee.property.name='dispose'][callee.object.property.name='terminal']",
    ),
    message: 'Unmount detaches the retained host; only terminal-view-retention disposes a Ghostty view, when its lease is released.',
    example: {
      file: 'src/renderer/features/terminal/use-terminal-views.ts',
      code: 'export const unmount = (view) => view.terminal.dispose()\n',
    },
  },
]
