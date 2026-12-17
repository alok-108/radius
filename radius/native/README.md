# Radius native addons

Radius's macOS native UI modules live under `radius/native/macos-*` and are built with
node-gyp. The native lint path is intentionally small and macOS-focused:

- `pnpm lint:native` checks changed Objective-C/C++ sources with `clang-format`
  and then runs the real native addon build.
- `pnpm lint:native:all` checks every native source file. Use this when
  deliberately working on a formatting baseline.
- `pnpm lint:native:fix` formats changed native sources in place.
- `pnpm native:clangd` writes a local, git-ignored `native/compile_flags.txt`
  for clangd using the installed Electron/node-gyp headers.

The normal lint command gates changed native files instead of all historical
native files so we can add the guard without producing a broad formatting-only
diff. The native build remains the semantic check, especially for
`macos-settings` `.inc.mm` slices that compile through the single
`macos_settings_bridge.mm` translation unit.

`macos-application-icon` resolves individual application-bundle artwork using
`NSWorkspace.iconForFile:` on a worker, returning a bounded 32x32 PNG for chat.
Do not replace it with Electron `app.getFileIcon`: the macOS implementation groups
by content type and can return identical generic icons for every `.app` bundle.
The standard build discovers this addon and packaging includes its `.node` file.
Run `pnpm build:native:addons && pnpm test test/chat/application-icon` to check the IPC path
and real native artwork using temporary red/blue application-bundle fixtures.

## Testing a local Electron lane

Set `RADIUS_ELECTRON_EXEC_PATH` to the exact executable printed by
`make radius-electron-env`. `pnpm build:native:addons` reads that output's build
receipt and uses its `gen/node_headers.tar.gz`, without changing the installed
Electron dependency. A missing local header archive is an error; generate the
lane's `electron:node_headers` target first. Explicit
`RADIUS_ELECTRON_HEADERS_*` overrides still take precedence.

The build stamp includes the header archive checksum, lane/source identity, and
architecture. A changed fork header archive invalidates the cache even when the
Electron version is unchanged. Packaged Electron builds without a local receipt
continue to use the installed package's declared headers.

Each rebuild installs headers into a private temporary directory and passes
`--nodedir` to the parallel addon compilers. They never re-extract a tarball into
the shared node-gyp cache. The directory is removed after successful or failed
compilation.

After rebuilding, run the real ABI check with the same executable:

```sh
env -u ELECTRON_RUN_AS_NODE "$RADIUS_ELECTRON_EXEC_PATH" test/native/electron-abi-smoke.cjs
```

It loads every Radius native bridge and exercises PTY output, Sharp, and SQLite
in a disposable profile. The default expectations are Electron
`44.2.0-sandbox.1.0.16` / ABI `149`; set `RADIUS_EXPECTED_ELECTRON_VERSION` and
`RADIUS_EXPECTED_MODULE_ABI` when testing another candidate. Set
`RADIUS_NATIVE_REPORT` to save the runtime identities and addon hashes as JSON.
