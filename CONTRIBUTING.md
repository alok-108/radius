# Contributing to Radius Browser

Thanks for contributing to Radius Browser!

## Finding Something to Work On

If you're looking for a place to start, browse open issues by label:

- **[`good first issue`](https://github.com/sandbox-technologies/radius/issues?q=is%3Aissue+is%3Aopen+-label%3Amaintainer-only+label%3A%22good+first+issue%22)** — scoped, self-contained tasks suited for a first PR.
- **[`help wanted`](https://github.com/sandbox-technologies/radius/issues?q=is%3Aissue+is%3Aopen+-label%3Amaintainer-only+label%3A%22help+wanted%22)** — well-defined bugs and improvements ready to pick up.
- **[`bug`](https://github.com/sandbox-technologies/radius/issues?q=is%3Aissue+is%3Aopen+-label%3Amaintainer-only+label%3Abug)** — confirmed bugs with reproduction steps.

### Claiming an Issue

**`maintainer-only` issues are reserved for the core team.** Only @mklikushin and @QuentinRomeroLauro can claim or implement these issues, even when they have no assignee. This includes labeled work on the native browser, preload bridge and other shared infrastructure. Reproduction steps and observations are welcome on the issue. Please choose a different issue for a pull request.

For community work, comment `/assign` on an eligible issue and wait for the bot to confirm your assignment.

- **One person per issue.** If an issue is already assigned, pick another one or ask on the thread.
- **Up to 2 open claims at a time.** Finish or release one before claiming another.
- **Link your pull request.** Put `Fixes #123` in the PR description. A claim with no linked pull request gets a reminder after 14 days and is released 3 days later if there's no reply.
- **Changed your mind?** Comment `/unassign` to release the issue.
- Issues labeled `needs-discussion` can't be claimed yet. Discuss the approach on the thread first.

## Pull Requests

- **Bug fixes are welcome on community issues.** Crashes, regressions, macOS layout issues, broken shortcuts, browser-importer fixes, and performance improvements with a clear repro are the fastest to merge.
- **Discuss new features first.** Open a thread in **GitHub Discussions** before starting a large feature, UI redesign, or new agent harness.
- **Keep changes focused.** One clear fix or improvement per pull request makes review much faster.

## AI-Assisted Pull Requests

Using coding agents is welcome, as long as you:

1. Review and understand every change you submit.
2. Run the build and relevant tests locally on macOS and note what you verified in the PR description.

## Local Setup

See [DEVELOPMENT.md](./DEVELOPMENT.md) for prerequisites (macOS, Xcode Command Line Tools, Node.js 22+, pnpm 10.24+).

```bash
git clone https://github.com/sandbox-technologies/radius.git
cd radius
pnpm install
pnpm dev
```

## Before Opening a PR

1. Run lint and the tests covering the area you changed:
   ```bash
   cd radius
   pnpm lint:eslint
   pnpm test
   ```
2. Verify the app bundles cleanly:
   ```bash
   cd radius
   pnpm build:app
   ```
3. If you touched Objective-C++ or Swift files under `radius/native/`, run `pnpm lint:native` (requires `clang-format`).

## Issues & Security

- **Bug reports:** Open a [Bug Report](https://github.com/sandbox-technologies/radius/issues/new?template=bug_report.yml) with your macOS version, Radius version, and reproduction steps.
- **Feature ideas:** Start a thread in **GitHub Discussions**.
- **Security vulnerabilities:** Report privately per [SECURITY.md](./SECURITY.md).
