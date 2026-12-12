<div align="center">

<a href="https://radiusbrowser.com">
<img src="./.github/assets/readme-hero.png" width="880" alt="Radius, the super-app for work. Your apps, projects, and AI agents, all in one app." />
</a>

### Radius

<p>
  <strong><a href="https://radiusbrowser.com/download/latest/darwin/arm64">Download Radius</a></strong> &nbsp;&middot;&nbsp; <strong><a href="https://radiusbrowser.com/docs">Read the docs &rarr;</a></strong>
</p>

<p>
  <a href="https://github.com/sandbox-technologies/radius/stargazers"><img src="https://img.shields.io/github/stars/sandbox-technologies/radius?style=flat&logo=github" alt="GitHub stars" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat" alt="MIT License" /></a>
  <a href="https://radiusbrowser.com/download/latest/darwin/arm64"><img src="https://img.shields.io/badge/macOS-Apple%20Silicon%20%7C%20Intel-0071E3?style=flat&logo=apple&logoColor=white" alt="Download for macOS" /></a>
</p>

<p>
  <a href="https://discord.gg/tJ5JAryCWK"><img src="https://img.shields.io/badge/Discord-5865F2?style=flat&logo=discord&logoColor=white" alt="Discord" /></a>
  <a href="https://x.com/radius_browser"><img src="https://img.shields.io/badge/X-000000?style=flat&logo=x&logoColor=white" alt="X" /></a>
  <a href="https://www.ycombinator.com/companies/radiusbrowser"><img src="./.github/assets/badge-yc.svg" alt="Backed by Y Combinator" /></a>
</p>

</div>

Introducing Radius: the super-app for work

- One app to do anything, across everything
- Organize projects/repos in Arc-style spaces
- Run Claude Code, Codex, Antigravity, and Cursor agents in parallel
- Chromium built-in browser
- Fully open-source

## Installation

### curl (macOS):

```bash
curl -fsSL https://radiusbrowser.com/install.sh | sh
```

### Homebrew (macOS):

```bash
brew install --cask sandbox-technologies/tap/radius
```

### Direct download (macOS):

Download for [Apple Silicon](https://radiusbrowser.com/download/latest/darwin/arm64) or [Intel](https://radiusbrowser.com/download/latest/darwin/x64).

## Shortcuts

<div align="center">

| Shortcut | Action |
| --- | --- |
| `Cmd+T` | New tab |
| `Cmd+N` | New tab in active group |
| `Cmd+Opt+N` | New Git worktree for current project |
| `Cmd+W` | Close tab |
| `Cmd+Shift+T` | Reopen closed tab |
| `Cmd+D` | Split tab right |
| `Cmd+Shift+D` | Split tab down |
| `Cmd+\` | Split tab menu |
| `Ctrl+Opt+Left` / `Right` | Focus previous / next split pane |
| `Cmd+J` | Split terminal down |
| `Cmd+Shift+E` | Chat with current page |
| `Cmd+E` | Focus chat input (or site settings on web tabs) |
| `Cmd+O` | Open project folder |
| `Cmd+S` | Toggle sidebar |
| `Cmd+L` | Focus address bar |
| `Cmd+Shift+P` | Open Actions palette |
| `Cmd+Shift+A` | Search tabs |
| `Cmd+Shift+[` / `]` | Previous / next tab |
| `Cmd+1` – `Cmd+9` | Switch to tab 1–8 / last tab |
| `Cmd+Opt+Left` / `Right` | Previous / next Space |
| `Ctrl+1` – `Ctrl+9` | Switch to Space 1–9 |
| `Cmd+[` / `]` | Back / forward |
| `Cmd+R` / `Cmd+Shift+R` | Reload / force reload |
| `Cmd+F` | Find in page |
| `Cmd+Opt+I` | Toggle Developer Tools |
| `Cmd+,` | Settings |
| `Cmd+Shift+/` | All keyboard shortcuts |

</div>

All shortcuts can be customized in **Settings → Shortcuts** or `config.toml`.

## Build from Source

Requires **macOS** (Apple Silicon recommended), **Xcode Command Line Tools** (`xcode-select --install`), **Node.js 22+**, and **pnpm 10.24+**.

```bash
git clone https://github.com/sandbox-technologies/radius.git
cd radius
pnpm install
pnpm dev
```

See [DEVELOPMENT.md](./DEVELOPMENT.md) for packaging, tests, and native macOS addon commands.

## Repository Layout

```text
radius/
├── radius/                      Desktop app (Electron main, preload, renderer, native macOS addons)
├── packages/
│   ├── chat-core/               Agent event stream and turn state machine
│   ├── chat-ui/                 Transcript, composer, and tool rendering components
│   ├── chat-agents/             Agent protocol helpers
│   ├── ghostty-terminal/        Ghostty WASM terminal engine
│   ├── radius-cli/              @sandbox-technologies/radius-cli
│   ├── profile-extractor/       Chrome, Arc, Dia, and Firefox profile importer
│   ├── contracts/               Shared IPC and runtime schemas
│   └── brand/, ui/, ...         Design tokens, icons, logger, observability
└── docs/                        CLI and project-settings documentation
```

## Telemetry

Official releases collect basic usage metrics and crash reports so we can catch regressions and understand how Radius is used. We don't collect visited URLs, page contents, search queries, files, or credentials.

Source builds have telemetry and update checks off by default. To disable both in any build, set `RADIUS_TELEMETRY_DISABLED=1`.

## Roadmap

| Platform | Status |
| --- | :---: |
| macOS | ✅ |
| Windows | ⏳ |
| Linux | ⏳ |

## Contributing

Bug fixes and focused improvements are welcome — see [CONTRIBUTING.md](./CONTRIBUTING.md) before opening a pull request.

Issues labeled **`maintainer-only`** are reserved for the core team, @mklikushin and @QuentinRomeroLauro. For an open community issue, follow [Claiming an Issue](./CONTRIBUTING.md#claiming-an-issue) and comment `/assign`.

- **Docs:** [radiusbrowser.com/docs](https://radiusbrowser.com/docs)
- **Community:** [Discord](https://discord.gg/tJ5JAryCWK) · [X (@radius_browser)](https://x.com/radius_browser) · [GitHub Discussions](https://github.com/sandbox-technologies/radius/discussions)
- **Security:** [SECURITY.md](./SECURITY.md)

## License

Source code is licensed under the [MIT License](./LICENSE). Third-party notices are listed in [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) and [`radius/resources/licenses/`](./radius/resources/licenses/). See [TRADEMARK.md](./TRADEMARK.md) for Radius name and logo usage.
