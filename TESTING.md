# Testing Radius

How tests are written, where they run, and how to keep them from breaking for the wrong reason. The rules marked **checked** are enforced by `pnpm check:test-inventory`, which runs in CI as "Test Inventory".

To run tests, see [Choosing tests](./DEVELOPMENT.md#choosing-tests).

## What counts as a test

A test earns its place when all of these hold:

1. **It runs product code.** It imports the code and calls it, or drives the running app.
2. **It asserts something observable**: a return value, a message sent, a file written, what a component renders.
3. **It fails for a bug you can name**, and you have seen it fail.
4. **It survives a refactor that keeps behavior.** Renaming a variable, moving a function or reformatting a file does not break it.
5. **It is deterministic.** No sleeps, no real network, no dependence on the clock or on other tests.

Write no test for what the type checker or a lint rule already guarantees.

## Kinds of test

| Kind | What it does | May use | Runs on |
| --- | --- | --- | --- |
| **Unit** (the default) | Imports product code and calls it | The [Electron stand-in](#seams), fakes passed as arguments | Linux, every pull request |
| **Contract** | Proves both sides of a process boundary agree | One declared schema or type that both sides are generated from or checked against | Linux, every pull request |
| **Component** | Renders UI and asserts on the DOM | Vitest and jsdom | Linux, every pull request |
| **macOS** | Needs the real Electron binary, a native addon or a macOS tool | The pinned fork binary, compiled addons | macOS, every pull request |
| **End to end** | Launches the built app | The built app, the window server | macOS, by hand for now |

Prefer the lowest kind that can catch the bug. A macOS or end-to-end test is for what cannot be checked any lower, and each one is listed in [`radius/test/macos-only.json`](./radius/test/macos-only.json).

The runner follows from the imports: a file that imports `vitest` is a Vitest test; every other test file uses `node:test`.

## Never assert on source text

A test must not read a product source file and match its text. Such a test passes while the behavior is broken and fails when someone renames a variable, and it was the cause of most past mass test breakage here. **Checked**: a new test that does this fails the inventory check. The ones that remain are listed under `sourceText` in [`radius/test/inventory.json`](./radius/test/inventory.json), and that list may only shrink.

| You want to prove | Do this instead |
| --- | --- |
| A function or IPC handler behaves correctly | Import it and call it. If it cannot be imported or called, add a [seam](#seams). |
| A forbidden import or pattern never appears | Add a ban to [`radius/architecture-bans.mjs`](./radius/architecture-bans.mjs). It becomes an ESLint rule, reported in the editor and by `pnpm lint:eslint`. |
| Two files agree on a channel or a payload shape | Declare the shape once and generate or type-check both sides, as `protocol-schema.json` and `defineInternalPage` do. |
| A component has the right markup or style | Render it in a Vitest test and assert on the DOM. |
| Native (Swift, Objective-C++) code behaves correctly | Test it in the native package, or through an end-to-end test of the built app. |
| The Electron fork provides an API | Nothing: [`electron-fork-api-electron.test.ts`](./radius/test/dev/electron-fork-api-electron.test.ts) already asks the pinned binary for every main-process method its typings declare. Tests of the fork's C++ belong in the fork. |

Reading a fixture, a generated file or a build output and checking its contents is fine: that is output, not source.

**A ban is a lint rule, with proof.** Each entry in `architecture-bans.mjs` names the files it covers, an import or a syntax pattern, the message to show, and a small example of the forbidden code. `test/dev/architecture-bans.test.mjs` lints every example and fails if its rule stays silent, so a ban cannot quietly stop matching.

## Seams

A seam is a place where a test can stand in for something outside the code under test. Four rules make product code testable without reading its text.

**1. One stand-in for Electron.** [`radius/test/helpers/electron.ts`](./radius/test/helpers/electron.ts) replaces the `electron` module for the process. `ipcRenderer.invoke` reaches the `ipcMain.handle` handler, and arguments and results cross by structured clone, as they do between real processes. Do not write another fake `ipcMain` or `webContents` in a test file; if the stand-in lacks something, add it there for everyone.

**2. Pass collaborators in.** A function that registers handlers or starts a service takes what it calls as one argument with the real implementations as the default. The app calls it with no argument; a test passes its own. Require the whole object, not a partial one, so a test can never fall through to a real implementation by accident.

```ts
// src/main/features/project-settings/project-settings-ipc.ts
const defaultDeps = { getProjectSettingsSnapshot, openProjectGitFile /* ... */ }
export type ProjectSettingsIpcDeps = typeof defaultDeps

export function registerProjectSettingsHandlers(deps: ProjectSettingsIpcDeps = defaultDeps): void {
  ipcMain.handle(PROJECT_SETTINGS_GET_CHANNEL, (_event, request) => /* uses deps */)
}
```

```ts
// test/settings/project-settings-ipc.behavior.test.ts
import { invoke, resetElectron } from '../helpers/electron.ts'
// Dynamic, so the stand-in is in place before the module loads.
const { registerProjectSettingsHandlers } = await import('../../src/main/features/project-settings/project-settings-ipc.ts')

resetElectron()
registerProjectSettingsHandlers(fakeService)
const response = await invoke(PROJECT_SETTINGS_GET_CHANNEL, { projectPath: '/repo' })
```

**3. Do nothing at import.** A module registers handlers, reads files and starts timers inside a function it exports, never at module scope. Only `src/main/index.ts` wires things together at startup. Logic that needs no Electron lives in a file that does not import it.

**4. Declare each boundary once.** A payload that crosses between main, preload, a page, the native shell or the fork has one declaration that both sides use. The native-shell protocol (`src/shared/native-shell/protocol-schema.json`) and internal page channels (`defineInternalPage`) already work this way; new boundaries follow them.

## Where tests run

Test files are discovered, never listed. A test file is any file in the repository whose name ends in `.test.` and a JavaScript or TypeScript extension, and it runs as soon as it exists: there is no suite list to add it to. Each file belongs to exactly one lane, decided in this order:

| Lane | A file is in it when | Started by | CI job |
| --- | --- | --- | --- |
| `vitest` | It imports `vitest` | `pnpm test:chat-surface` | Chat Surface Tests (Vitest) |
| `e2e` | It is listed under `e2e` in [`radius/test/macos-only.json`](./radius/test/macos-only.json): it needs the built app | `pnpm test:macos-e2e` | None yet; run by hand |
| `macos` | It is listed under `files` there: it launches the Electron fork, loads a native addon or uses a macOS tool | `pnpm test --lane macos` | Radius Tests (macOS) |
| `rampart`, `manual` | It is named by that lane's `include` in [`radius/test/inventory.json`](./radius/test/inventory.json), which also says why no CI job can run it | By hand | None |
| `unit` | Everything else | `pnpm test --lane unit` | Radius Tests (Linux), four shards |

`pnpm test` runs the `unit` lane, plus `macos` on a Mac. Give it a directory name or a path to narrow the run: `pnpm test settings`, `pnpm test test/tabs/tab-order.test.ts`, `pnpm test packages/chat-ui`. A name that matches nothing is an error, not an empty passing run. `pnpm test --changed` runs only the tests the import graph selects for your changes.

The rules for including and excluding a test:

- **To add a test, create the file.** Nothing else. `pnpm check:test-inventory --files` shows the lane it landed in.
- **A test leaves the `unit` lane only by joining a macOS one**, by being listed in `macos-only.json`. **Checked**: a test that skips itself off macOS but is not listed there fails the inventory check, because the Linux job would pass it without running it.
- **Nothing is excluded.** There is no list of tests that run nowhere. A lane without a CI job says so in [`radius/test/inventory.json`](./radius/test/inventory.json), with the reason.
- **A file that runs no test fails CI.** If every test in a file is skipped, the job fails, because a skipped file looks covered and is not. A test that cannot run in a lane moves to the lane that can run it.
- **A test never touches your real data.** The runner gives every test process a throwaway home directory and `RADIUS_HOME`, so code that writes under `~/.radius` writes somewhere that is deleted afterwards. A test still creates its own temporary directory for what it needs.
- **A broken test is fixed or deleted**, not parked. For a known bug that is not yours to fix now, mark the one test `{ todo: '<issue link>' }`: it keeps running, does not fail the job, and reports when the bug is gone.

**Checked** by `pnpm check:test-inventory`: every lane that claims a CI job still has its step in the workflow, and every entry in the two checked-in lists names a file that exists.

Each run prints, per file, what passed and failed and which files ran no test at all (every test skipped), and in CI writes the same to the job summary.

## Which tests a change runs

CI runs every lane on every pull request. The import graph is used two ways without skipping anything in CI: `pnpm test --changed` runs the selected tests locally, and the Linux job reports on every pull request what the graph would have selected and whether any failing test fell outside it. The selection rule:

1. A change to documentation only selects nothing.
2. A change to the lockfile, a `package.json`, a `tsconfig`, a workflow, `test/helpers`, `test/lib`, the test runner scripts or the build configuration selects everything.
3. Otherwise a test is selected when a changed file is one of its inputs: a file it imports, directly or through other imports (path aliases and workspace packages included), or a repository file it names by a literal path.
4. A test whose inputs cannot be read from its code always runs: it starts a process, reads build output, or builds a file path at run time.
5. A changed file that no test names, outside `src`, `test` and `native`, selects everything.

The rule may select too much; it must never select too little. A "SELECTION MISS" line in a CI run is a failing test the rule would have skipped: fix the rule before trusting it further. CI may start skipping by this rule only after a sustained period with no misses.

## Current debt

What is not yet as this document says. Each number comes from `pnpm check:test-inventory`, and each may only go down.

- **67 test files still assert on source text.** They are listed under `sourceText` in [`radius/test/inventory.json`](./radius/test/inventory.json). 62 of them read `radius/src/main/index.ts`, a file of nearly 10,000 lines whose handlers are written inline and cannot be imported; they convert when those handlers move into feature modules that take their collaborators as an argument. The other five run logic cut out of closures inside `use-contentview-runtime.ts`, `tabs-bar.tsx` and the tab tear-out handlers.
- **88 end-to-end files run in no CI job.** They launch the built app. Run them with `pnpm test:macos-e2e`.
- **28 files are run by hand** (the `manual` lane), each for the reason in its header. Five of them are switched on by an environment variable and currently fail when switched on: [#649](https://github.com/sandbox-technologies/radius/issues/649).
- **Two known bugs are tracked as `todo` tests**: [#641](https://github.com/sandbox-technologies/radius/issues/641) and [#642](https://github.com/sandbox-technologies/radius/issues/642).
- **Type errors do not fail CI.** `tsc` reports about 200 across the two projects.
