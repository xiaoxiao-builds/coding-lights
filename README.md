# Coding Lights

**English** · [简体中文](README.zh-CN.md)

> **AI has context. So do you.** Forget your AI agents until they actually need you.

<p>
  <img src="apps/desktop/src-tauri/icons/128x128@2x.png" alt="Coding Lights traffic-light logo" width="88" align="left">
  AI agents can work on a dozen things at once. You should still be able to focus on one. Coding Lights sits quietly on your desktop while your agents run, keeps their background collaboration out of your way, turns yellow when a tool needs your input, approval, or has a reply waiting for review, and takes you back to supported conversations. It looks after your projects—and looks after you.
</p>

<br clear="left">

**[▶ Watch 60s film](https://xiaoxiao-builds.github.io/coding-lights/?lang=en)** · **[Try live demo](https://xiaoxiao-builds.github.io/coding-lights/demo/)** · **[Download macOS DMG](https://github.com/xiaoxiao-builds/coding-lights/releases/latest)**

[![Coding Lights interactive desktop preview showing SignalTower and DashboardPanel](docs/assets/preview-desktop.png)](https://xiaoxiao-builds.github.io/coding-lights/demo/)

*Click the preview above to try the real desktop UI live in your browser, or run `./run demo` locally — no Xcode, Rust, or AI accounts required.*

## When does the light change?

| What happens | What you see |
| --- | --- |
| Agents are working normally | 🟢 Stay in your flow. |
| One asks for input or approval | 🟡 Stays yellow until answered in the original tool. |
| One finishes a reply | 🟡 Stays yellow until reliable local evidence confirms you read that reply. |
| Monitoring degrades or disconnects | 🔴 Honest alert—never hides monitoring gaps behind a stale green light. |

## Try it in 30 seconds

Try the [live browser demo](https://xiaoxiao-builds.github.io/coding-lights/demo/) immediately with zero setup, or run it locally with Node 24 (`.nvmrc`) and pnpm (`packageManager` in `package.json`):

```sh
pnpm install
./run demo
```

- **Interactive browser demo (`./run demo`)**: Launches the real `SignalTower` and `DashboardPanel` against an in-browser state simulation—try all 5 scenarios: AI working, needs you (approval & reply), another reply arriving while you check, monitoring issue alerts, and quota reset.
- **Terminal simulation (`./run demo --cli`)**: Runs the deterministic state-machine walkthrough in your shell.
- **Static bundle (`pnpm demo:build`)**: Outputs a self-contained static demo to `apps/desktop/dist-demo/` (ready for GitHub Pages).

## Supported tools and boundaries (macOS)

| Tool | Lifecycle & alert | Native jump & read receipt |
| --- | --- | --- |
| Claude Code & Terminal / iTerm2 | Official hooks & process | Foreground terminal tab verification when unambiguous |
| Claude Desktop & Codex Desktop / CLI | Official hooks & opt-in enhancers | App receipt required; deep link or focus alone keeps yellow |
| Grok Build & Antigravity | Hooks / watchers & opt-in enhancers | Verified conversation or read receipt required; title match is not enough |
| Any other AI agent ([local connector](docs/CONNECT.md)) | Opt-in lifecycle & host-reported approval/input events (e.g. OpenCode, Windsurf, Cline, Aider) | No native jump or automatic read receipt |

- **Zero-content local privacy**: Relies on structured lifecycle events, project paths, and authorized local session metadata (such as session titles, read timestamps, and in-memory local account-ID hashing for Codex) plus opt-in quota checks—never analyzes prompts, replies, or source code and never writes them to monitoring events, logs, or task history; rolls delegated sub-agents under the primary session, and never blocks your AI tools if monitoring fails ([PRIVACY.md](PRIVACY.md)).
- **Language & optional breaks**: Follows system locale (English or Simplified Chinese; switch via the globe button). **Breaks** (`休息`) offers optional quiet eye/stand-up reminders that yield to pending tasks (scheduled reminders start off by default) and supports your own local eye exercise video. The animated desktop bird and bundled exercise videos require a separate offline media pack, which this source repository does not currently host for download ([ASSET_LICENSES.md](ASSET_LICENSES.md#offline-break-videos)).
- **One-way hardware output**: Stream the aggregate color to an external virtual or DIY indicator via [HARDWARE.md](docs/HARDWARE.md) (no physical device tested yet).

## Platform support

- **Apple Silicon macOS**: Ready-to-run ad-hoc signed DMG on [GitHub Releases](https://github.com/xiaoxiao-builds/coding-lights/releases/latest), plus full source development ([macOS guide](packaging/macos/README.md)).
- **Windows**: Shared core with a partial process adapter and CI fixtures; Antigravity collection, real-machine desktop validation, and installer are still pending ([Windows status](docs/windows/README.md)).
- **Linux**: Not currently supported. See [hosted checks](CONTRIBUTING.md#hosted-checks) for CI runner details.

## Install on macOS (Apple Silicon)

1. Download `Coding-Lights-1.0.0-arm64.dmg` from [GitHub Releases](https://github.com/xiaoxiao-builds/coding-lights/releases/latest), drag **Coding Lights.app** into **Applications**, and open it.
2. **First launch (ad-hoc signed open-source build)**: Because v1.0.0 is ad-hoc signed rather than Apple Developer notarized, macOS may warn that the developer cannot be verified. Open **System Settings → Privacy & Security** and click **Open Anyway**, or run once in Terminal:

```sh
xattr -dr com.apple.quarantine "/Applications/Coding Lights.app"
```

3. Open **Connection Settings** to connect only the tools you use—every file edit is previewed first, existing hooks stay untouched, and quota display, Launch at Login, and toggleable update checks live there. App upgrades auto-refresh Coding Lights’s managed helper on launch without touching host configs. For other AI agents (OpenCode, Windsurf, Cline, Aider, etc.), click **`+ Other AI`** or see [docs/CONNECT.md](docs/CONNECT.md).

## Run from source on macOS

Use Apple Silicon macOS with Xcode or Command Line Tools (Clang 16+, macOS SDK 15+), Node 24 (`.nvmrc`), pnpm (`packageManager` in `package.json`), and Rust via rustup (`rust-toolchain.toml`).

```sh
./run bootstrap
./run dev
```

Development uses isolated temporary settings and installs no host hooks. Closing the panel keeps monitoring active; quit from the menu bar to stop. To build and install `Coding Lights.app` locally, run `./run install-local`, then connect tools and optionally enable launch at login inside the app’s Connection Settings (see [macOS guide](packaging/macos/README.md)).

### Check a signal without installing the app

Test the example connector event mapping and virtual hardware indicator without installing the desktop app or connecting accounts:

```sh
./run cargo run --locked -p coding-lights-connect -- check
./run cargo run --locked -p coding-lights-connect -- hardware demo
```

## Architecture & contributing

Coding Lights runs a pure-Rust core and embedded desktop engine with zero bundled Node.js runtime: **collectors & isolated readers** (`crates/collector` + `crates/os-lite` + `crates/database-reader` + `packages/native-helper`), the **local state core & engine** (`crates/core` + `crates/engine` + `crates/connect`), and the **desktop surface** (`apps/desktop`). Before opening a pull request, run `./run test`, `./run lint`, `./run build`, `./run docs-check`, and `./run smoke` (and `./run public-audit` after staging changes; see [public-source integrity](CONTRIBUTING.md#public-source-integrity)).

- [Architecture & invariants](ARCHITECTURE.md) · [Platform parity skill](skills/coding-lights-platform-parity/SKILL.md) · [Privacy](PRIVACY.md) · [Contributing](CONTRIBUTING.md) · [Support](SUPPORT.md) · [Security](SECURITY.md)

## Licenses

Source code: [Apache 2.0](LICENSE). Optional offline break media: [CC BY 4.0](LICENSES/CC-BY-4.0.txt) (see [ASSET_LICENSES.md](ASSET_LICENSES.md)). Brand assets and trademarks: [brand license](LICENSES/CODING-LIGHTS-BRAND-ASSETS.md), [TRADEMARKS.md](TRADEMARKS.md), [NOTICE](NOTICE), and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
