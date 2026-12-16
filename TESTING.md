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
| **Component** | Renders chat UI and asserts on the DOM | Vitest and jsdom, under `test/chat-surface` | Linux, every pull request |
| **End to end** | Launches real Electron or the built app | Native addons, the window server | macOS only |

Prefer the lowest kind that can catch the bug. An end-to-end test is for a flow that cannot be checked any lower, and each one is listed under `e2e` in [`radius/test/macos-only.json`](./radius/test/macos-only.json).

The runner follows from the imports: a file that imports `vitest` is a Vitest test; every other test file uses `node:test`.

## Never assert on source text

A test must not read a product source file and match its text. Such a test passes while the behavior is broken and fails when someone renames a variable, and it was the cause of most past mass test breakage here. **Checked**: a new test that does this fails the inventory check. The 286 existing ones are listed under `sourceText` in [`radius/test/inventory.json`](./radius/test/inventory.json), and that list may only shrink.

| You want to prove | Do this instead |
| --- | --- |
| A function or IPC handler behaves correctly | Import it and call it. If it cannot be imported or called, add a [seam](#seams). |
| A forbidden API or pattern never appears | Add an ESLint rule. It covers every file, not only the one the test named. |
| Two files agree on a channel or a payload shape | Declare the shape once and generate or type-check both sides, as `protocol-schema.json` and `defineInternalPage` do. |
| A component has the right markup or style | Render it in a Vitest test and assert on the DOM. |
| Native (Swift, Objective-C++) code behaves correctly | Test it in the native package, or through an end-to-end test of the built app. |
| The Electron fork provides an API | Check for the API on the real binary in a macOS test. Tests of the fork's C++ belong in the fork. |

Reading a fixture, a generated file or a build output and checking its contents is fine: that is output, not source.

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

A test file is any file under `radius/test`, `radius/src` or `radius/scripts` whose name ends in `.test.` and a JavaScript or TypeScript extension. **Checked**: every test file is collected by a lane, in the lane that matches its runner, and each lane's CI step still exists in the workflow. A test file that no lane collects passes vacuously, so the check fails until it is added to a suite.

| Lane | Collects | CI job |
| --- | --- | --- |
| `linux` | Suites in [`run-test-suites.mjs`](./radius/scripts/run-test-suites.mjs), minus the files in `macos-only.json` | Radius Tests (Linux), four shards |
| `vitest` | The include list in `test/chat-surface/vitest.config.mjs` | Chat Surface Tests (Vitest) |
| `macos-build` | A short list of files and suites named in the workflow | Build & Unit Tests (macOS) |
| `macos` | Suite files listed under `files` in `macos-only.json` | None yet; [#569](https://github.com/sandbox-technologies/radius/pull/569) adds it |
| `macos-e2e` | Files listed under `e2e` in `macos-only.json` | None; `pnpm test:macos-e2e` by hand |

Lanes are declared in [`radius/test/inventory.json`](./radius/test/inventory.json). The rules for including and excluding a test:

- **To add a test**, put the file where a suite's glob finds it, or add it to a suite script in `radius/package.json`. Run `pnpm check:test-inventory` to confirm a lane picked it up.
- **A test leaves the Linux lane only by joining a macOS one.** List it in `macos-only.json` under `files` when it needs macOS (a native addon, AppKit), or under `e2e` when it launches the app.
- **Nothing else is excluded.** The only test files outside every lane are the ones listed under `uncollected` in `inventory.json`, each group with its reason. That list may only shrink: an entry for a file that is now collected, or gone, fails the check until it is removed.
- **A broken test is fixed or deleted**, not left out of a suite. To skip one for a short time, use `test.skip` with a linked issue in the same line.

`pnpm check:test-inventory` prints the current counts; `--files` lists every test file with its runner and lanes.

## Which tests a change runs

CI runs every lane on every pull request today. `pnpm test:plan` shows what a change-based run would select, so the rule can be compared with full runs before any job depends on it:

1. A change to documentation only selects nothing.
2. A change to the lockfile, a `package.json`, a `tsconfig`, a workflow, `test/helpers`, `test/lib`, the test runner scripts or the build configuration selects everything.
3. Otherwise a test is selected when a changed file is one of its inputs: a file it imports, directly or through other imports (path aliases and workspace packages included), or a repository file it names by a literal path.
4. A test whose inputs cannot be read from its code always runs: it starts a process, reads build output, or builds a file path at run time. Many source-text tests are in this group, which is one more reason to convert them.
5. A changed file that no test names, outside `src`, `test` and `native`, selects everything.

The rule may select too much; it must never select too little. Replayed over the last 150 commits on `main`, it ran everything for 60 and a median of 276 of 1,075 Linux-lane files for the other 90. Of 162 past commits that changed one test together with a few source files, the selection would have run the test in 159; in the other three the test does not import the files that changed with it.

## Current debt

As of this change, 1,546 test files exist and 1,105 run in CI. The rest are named in `inventory.json`:

| Group | Files | Way out |
| --- | --- | --- |
| In no suite, passed when run alone | 259 | Add to a suite, or delete if it fails the bar above |
| In no suite, failed when run alone | 36 | Fix or delete |
| macOS suite files with no CI job | 37 | [#569](https://github.com/sandbox-technologies/radius/pull/569) |
| End-to-end files run by hand | 75 | A macOS job that launches the app |
| Other files outside every lane | 38 | See each group's reason in `inventory.json` |
| Tests that assert on source text | 286 | Convert with a seam, replace with a lint rule, or delete |
