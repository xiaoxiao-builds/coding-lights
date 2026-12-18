# Coding Lights

**English** · [简体中文](README.zh-CN.md)

> **AI has context. So do you.** Forget your AI agents until they actually need you.

<p>
  <img src="apps/desktop/src-tauri/icons/128x128@2x.png" alt="Coding Lights traffic-light logo" width="88" align="left">
  AI agents can work on a dozen things at once. You should still be able to focus on one. Coding Lights sits quietly on your desktop while your agents run, keeps their background collaboration out of your way, turns yellow when a tool needs your input, approval, or has a reply waiting for review, and takes you back to supported conversations. It looks after your projects—and looks after you.
</p>

<br clear="left">

**[▶ Watch 60s film](https://xiaoxiao-builds.github.io/coding-lights/?lang=en)** · **[Try live demo](https://xiaoxiao-builds.github.io/coding-lights/demo/)**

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

- **Interactive browser demo (`./run demo`)**: Launches the real `SignalTower` and `DashboardPanel` against an in-browser state simulation—test approval persistence, verified read receipts, stale-receipt race protection (`HTTP 409`), collector-offline red alerts, and quota resets.
- **Terminal simulation (`./run demo --cli`)**: Runs the deterministic state-machine walkthrough in your shell.
- **Static bundle (`pnpm demo:build`)**: Outputs a self-contained static demo to `apps/desktop/dist-demo/` (ready for GitHub Pages).

## Supported tools and boundaries (macOS)

| Tool | Lifecycle & alert | Native jump & read receipt |
| --- | --- | --- |
| Claude Code & Terminal / iTerm2 | Official hooks & process | Foreground terminal tab verification when unambiguous |
| Claude Desktop & Codex Desktop / CLI | Official hooks & opt-in enhancers | App receipt required; deep link or focus alone keeps yellow |
| Grok Build & Antigravity | Hooks / watchers & opt-in enhancers | Verified conversation or read receipt required; title match is not enough |
| OpenCode ([local connector](docs/CONNECT.md#another-tool)) | Opt-in lifecycle events only | No native jump, automatic read receipt, or manual approval alert |

- **Zero-content local privacy**: Relies strictly on structured lifecycle events and paths—never analyzes prompts, replies, or source code and never writes them to monitoring events, logs, or task history; rolls delegated sub-agents under the primary session, and never blocks your AI tools if monitoring fails ([PRIVACY.md](PRIVACY.md)).
- **Language & optional breaks**: Follows system locale (English or Simplified Chinese; switch via the globe button). **Breaks** (`休息`) offers optional quiet eye/stand-up reminders that yield to pending tasks (scheduled reminders start off by default) and supports your own local eye exercise video. The animated desktop bird and bundled exercise videos require a separate offline media pack, which this source repository does not currently host for download ([ASSET_LICENSES.md](ASSET_LICENSES.md#offline-break-videos)).
- **One-way hardware output**: Stream the aggregate color to an external virtual or DIY indicator via [HARDWARE.md](docs/HARDWARE.md) (no physical device tested yet).

## Platform support

- **Apple Silicon macOS**: Primary source-development platform and experimental local app installation ([macOS guide](packaging/macos/README.md)).
- **Windows**: Shared core with a partial process adapter and CI fixtures; Antigravity collection, real-machine desktop validation, and installer are still pending ([Windows status](docs/windows/README.md)).
- **Linux / official installers**: Not currently supported; distributed as source code only. See [hosted checks](CONTRIBUTING.md#hosted-checks) for CI runner details.

## Run from source on macOS

Use Apple Silicon macOS with Xcode or Command Line Tools (Clang 16+, macOS SDK 15+), Node 24 (`.nvmrc`), pnpm (`packageManager` in `package.json`), and Rust via rustup (`rust-toolchain.toml`).

```sh
./run bootstrap
./run dev
```

Development uses isolated temporary settings and installs no host hooks. Closing the panel keeps monitoring active; quit from the menu bar to stop. For a full local app install with login startup and managed hooks, run `./run install-local` (see [macOS guide](packaging/macos/README.md)).

### Check a signal without installing the app

Test the OpenCode event mapping and virtual hardware indicator without installing the desktop app or connecting accounts:

```sh
pnpm --filter @coding-lights/shared build
pnpm --filter @coding-lights/daemon build
node scripts/connect.mjs opencode check
node scripts/connect.mjs hardware demo
```

## Architecture & contributing

Coding Lights separates **collectors** (`packages/platform`, `packages/native-helper`, `adapters/*`), the **local state core** (`packages/daemon` + `packages/shared`), and the **desktop surface** (`apps/desktop`). Before opening a pull request, run `./run test`, `./run lint`, `./run build`, `./run docs-check`, and `./run smoke` (and `./run public-audit` after staging changes; see [public-source integrity](CONTRIBUTING.md#public-source-integrity)).

- [Architecture & invariants](ARCHITECTURE.md) · [Platform parity skill](skills/coding-lights-platform-parity/SKILL.md) · [Privacy](PRIVACY.md) · [Contributing](CONTRIBUTING.md) · [Support](SUPPORT.md) · [Security](SECURITY.md)

## Licenses

Source code: [Apache 2.0](LICENSE). Optional offline break media: [CC BY 4.0](LICENSES/CC-BY-4.0.txt) (see [ASSET_LICENSES.md](ASSET_LICENSES.md)). Brand assets and trademarks: [brand license](LICENSES/CODING-LIGHTS-BRAND-ASSETS.md), [TRADEMARKS.md](TRADEMARKS.md), [NOTICE](NOTICE), and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
