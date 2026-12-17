# Browser import fixture harnesses

Two executable **Radius** suites, using independent upstream inputs and explicit
Radius expectations. No upstream checkout, download, real browser profile,
Keychain item, account or app launch is required for the default suites.

From the monorepo root:

```sh
pnpm -C radius test test/profiles/browser-import-corpus-ardia.test.ts test/profiles/browser-import-corpus-yab.test.ts   # Both suites
pnpm -C radius test test/profiles/browser-import-corpus-ardia.test.ts   # Checked-in Ardia corpus
pnpm -C radius test test/profiles/browser-import-corpus-yab.test.ts     # Yab-derived generated cases
pnpm -C radius test:import-fixtures:strict      # Strict regression gate; no TODO exemptions
pnpm -C radius fixtures:import                 # Keep inspectable copies in a new temp directory
pnpm -C radius fixtures:import --out /tmp/my-import-inputs  # Must not already exist
```

Requirements: installed workspace dependencies, Node/pnpm as specified by the
repository, and `sqlite3` on PATH. The binary Safari plist/direct-history case
uses production macOS `/usr/bin/plutil` and `/usr/bin/sqlite3`; it explicitly
skips on non-macOS. Use macOS for the full corpus. Missing SQLite is a failure,
not an empty successful import. Python/OpenSSL are **not** needed to consume the
checked-in fixtures. Both suites also run under `pnpm -C radius test profiles`.

`fixtures:import` prints absolute source paths and writes `fixture-inputs.json`
in its output directory. It copies the Ardia corpus and generates the Yab cases
without launching or importing anything. These are minimal importer inputs,
not necessarily complete profiles that can be launched by the original browser.
The output remains available for manual testing; existing output directories
are refused. Do not point the original browser at the checked-in corpus.

## What is included

`upstream-import/manifest.json` pins repositories, commits, original paths,
sizes and SHA-256 hashes of 152 assets. Vendored files are unmodified Git blobs:

- Ardia `7680d16979b3df05ea568933516e5fe4bfdcd540`: the complete
  `packages/import/fixtures` collection, its generator, reference tests,
  README and reference E2E scripts. Includes synthetic profiles for Arc,
  Chrome, Brave Stable/Beta, Safari, Firefox, Dia, Zen, Opera and Helium.
- Yab `5a9b57a94cdfbc9bb181b8bab26c1f0611ddf245`: eight original reference test
  files. `yab-import-generator.ts` adapts selected scenarios into disposable
  on-disk files consumed by Radius. It is not a copy of Yab's whole UI test suite.
- Apache-2.0 licenses and original NOTICE files are retained for both. No
  engines, GPL Helium patches, extension implementations, logos or icons were
  ported. The small synthetic extension manifests in Ardia's corpus are test
  input only, never installed. All credentials in the corpus are invented.

| Browser | Ardia harness | Yab-derived harness |
| --- | --- | --- |
| Arc | Sidebar order, pinned/open/favorite roles, splits, labels, owner isolation, startup adapter | Issue #1106: 12 favorites + 59 pinned tabs, three-deep folders flattened to one level, split, three Spaces, Default/custom-owner variants, account planning |
| Chrome | SNSS sessions, selected back/forward history, pins/groups/windows, local/account bookmarks through root-aware destination adapter | Same-name folders, duplicate URLs and source IDs across local/account stores; second-profile isolation |
| Brave | Explicit fake-home discovery for Stable/Beta; v5 encrypted sessions with a fixed fixture key; locked/wrong-key behavior and container URL exclusion | Shared Chromium bookmark schema with isolated Brave fixture root; not a Brave channel matrix |
| Safari | Binary direct files, history, Reading List bookmark retention, ZIP/directory exports, named-file separation, explicit unsupported kinds | Independently generated localized export ZIP; opt-in passwords; unrelated ZIP rejection; localized JSON regression |
| Firefox | INI identity, mozlz4 recovery, hidden tabs, active navigation, WAL-only bookmarks, scoped cookies, explicit password non-support | Generated Places with complete visit table: roots, unsupported separators/smart bookmarks, repeated visits, referrers/timestamps |
| Dia | Shared Chromium bookmark read isolation between two profiles | Synthetic `StorableProfileContainers.json` with two account-owned windows through extraction and Radius preflight |

Zen/Opera/Helium, secret databases, malformed binary-cookie records and other
fixtures are **available for future tests**, not a claim that Radius currently
tests or supports every category represented in those files. The root-aware
bookmark destination in the corpus suite is a recording test double, not an
Electron session. Tests assert actual reader output and startup plans, not just
fixture existence.

## Resolved fixture regressions and remaining limits

The three original known-gap assertions are now ordinary tests, with no TODO
exemptions. Both default and strict commands fail on regressions:

1. **Arc:** Ordinary containers and their descendants follow listed children;
   stale parentIDs cannot resurrect `H-ARCHIVED`. Pinned/favorite containers
   still recover omitted children. Ownership traversal uses the same rules.
2. **Safari:** Localized/arbitrary JSON filenames are classified by top-level
   `metadata.data_type`. File/ZIP descriptors provide a bounded, CRC-checked
   metadata inspection step that scans payload bytes without decoding their
   values into strings/objects. Only selected supported payloads are parsed.
   Known deselected files and known card payloads remain unread. Caller-owned
   descriptors must supply `inspectJsonType` to classify unknown JSON names;
   the plain `read` callback is never used to guess an unknown file's kind.
3. **Dia:** Cleartext v1 containers restore account-owned windows, favorites and
   pins without Default/Profile 1 aliasing or URL deduplication. Valid empty
   containers block stale session fallback; unavailable/unsupported containers
   fall back only to the selected account's Chromium session with diagnostics.

Additional negative tests live in `packages/profile-extractor/test/dia-reader.test.ts`,
`packages/profile-extractor/test/arc-presentation.test.ts` and
`radius/test/profiles/safari-import-metadata.test.ts`. The reader receipt contract
is now version 3, so older partial results are not equivalent to these imports.
No new CI workflow is installed. A passing fixture suite still is not proof of
lossless import across every browser version or the packaged UI.

Dia content panes are currently retained as separate tabs with an explicit
layout warning; this does not close the full SQLCipher/sidebar/split audit.

Intentional Radius expectations differ from upstream where appropriate:

- Preserve duplicate local/account bookmark identities, bookmarklets, popup
  window tabs and Firefox hidden tabs; do not inherit upstream filtering or
  merging blindly.
- Refuse container-prefixed Chromium URLs with a warning rather than strip the
  container and open them in the default account.
- Arc nested folders flatten while preserving every descendant and its order.
- Ardia's Firefox Places fixture omits `moz_historyvisits`. Bookmarks must read
  its WAL; history must report unavailable, not fabricate visits. The generated
  Yab-derived fixture supplies a complete visit table for the positive path.
- Export ZIP ordering can differ from directory ordering. Compare file contents
  by identity, while preserving the order of records inside each file.
- Password/card/extension data existing in a fixture is not proof of a working
  Radius destination writer. Unsupported outcomes remain explicit.

## Native import/restart harness (separate layer)

The existing Radius native fixture has a convenience command:

```sh
make radius-electron-env
# Use the exact resolved executable, not ~/electron-current:
RADIUS_ELECTRON_EXEC_PATH=/absolute/resolved/path/to/Electron \
  pnpm -C radius test:import-fixtures:native
```

This requires the Radius Electron fork APIs. It uses temporary user data,
`--use-mock-keychain`, hidden windows, two accounts and three Spaces, then
restarts. It checks native pins/groups/splits, bookmark duplicates, receipt
reuse and cookie/account isolation, and prints an evidence directory with phase
logs/reports. It is **not yet driven by every upstream profile** and does not
certify all-browser authenticated-site or visible-sidebar fidelity.

Ardia's original `e2e.mjs` and `e2e_fixture.py` are retained as reference. They
depend on Ardia's app and automation helpers; do not run them as Radius tests.
The Swift reference tests likewise are source documentation, not runnable here
without their upstream apps/packages. The Ardia/Yab corpus commands run Radius
code, not the upstream Swift suites.

## Safety, reproducibility and maintenance

- Tests only use explicit synthetic roots. They never invoke installed-browser
  discovery, Keychain unlock, AppleScript, or external websites. Firefox's
  external-path INI entry is asserted as metadata only and never opened.
- Ardia readers use a fresh copy per test. Before/after hashes assert the copied
  sources are unchanged; finally the scratch directory is removed. The entire
  checked-in corpus is hash-verified before and after each suite.
- **Do not open the checked-in Firefox SQLite databases with sqlite3.** That
  can checkpoint the WAL fixture. Read a disposable copy via the harness.
- Cookie tests use a fixed timestamp from the fixture, never today's clock.
- The Yab generator writes only under its explicit scratch directory. ZIP
  CRC generation does not call the production ZIP reader's CRC helper.
- Ordinary tests never regenerate the corpus or update expected results.

To reproduce the vendored assets from local Git checkouts containing the exact
pinned commits (no network, no working-tree content is read):

```sh
node radius/scripts/vendor-browser-import-fixtures.mjs /path/to/ardia /path/to/yab
```

This verifies existing files and refuses to overwrite differing content. For a
deliberate update, review new upstream commits/licenses, update the pins and
manifest assertions, replace the controlled vendor tree in a reviewed change,
and review each golden expectation. Never run the upstream generator directly
inside this checked-in corpus: it deletes/rebuilds its fixture directories.
