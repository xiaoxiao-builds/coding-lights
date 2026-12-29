# Windows Support Status

> Windows shares the pure-Rust core (`crates/core`, `crates/engine`), desktop UI, task model, and break scheduler with macOS. Current source provides a partial native Windows process collector (`crates/os-lite`, `crates/collector`) and CI fixture suite—there is no Windows installer or full real-machine desktop acceptance yet (a Windows desktop build will also require the Microsoft Edge WebView2 system runtime).

## Current boundaries

- **Implemented in source**: Pure-Rust Windows process classification and collector (`crates/os-lite`, `crates/collector`), pure-Rust protocol oracle and loopback HTTP/1 integration tests, and sanitized PowerShell diagnostic collector.
- **Pending real-machine verification**: Desktop rendering, tray and window focus, jump-to-task, autostart, installer/uninstaller, Antigravity collection, safe Windows SQLite snapshot verification, and end-to-end break-window acceptance.
- **Process scope**: Recognizes candidate Claude, Codex, and Grok Build processes without reading command-line arguments; current system process queries provide process identity and executable path without a working directory, so a bare process never invents a project row. Antigravity collection is not yet implemented on Windows.

## Verification commands (Windows CI profile)

Run inside the supported GitHub-hosted Windows profile (see [hosted checks](../../CONTRIBUTING.md#hosted-checks) and `.github/workflows/windows-foundation.yml`):

```bash
# Pure-Rust core, Windows collector, loopback HTTP, and connect CLI tests
./run test

# Full fixture smoke check & public-source audit (stage intended edits before public-audit)
./run smoke
./run public-audit
```

## Sanitized diagnostics

Collect a privacy-safe diagnostic bundle (no prompts, transcripts, tokens, process arguments, environment dumps, or local databases; user profile paths redacted):

```bash
./run pnpm exec powershell -ExecutionPolicy Bypass -File scripts/windows-diagnostics.ps1
```
