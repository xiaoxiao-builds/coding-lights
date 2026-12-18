# Windows Support Status

> Windows shares the core daemon, desktop UI, task model, and break scheduler with macOS. Current source provides a partial process adapter and CI fixture suite—there is no Windows installer or full real-machine desktop acceptance yet.

## Current boundaries

- **Implemented in source**: Windows process adapter (`packages/platform/src/windows/`), loopback daemon integration tests, and sanitized diagnostic collector.
- **Pending real-machine verification**: Desktop rendering, tray and window focus, jump-to-task, autostart, installer/uninstaller, Antigravity collection, and end-to-end break-window acceptance.
- **Process scope**: Recognizes candidate Claude, Codex, and Grok Build processes without reading command-line arguments; current system process queries provide process identity and executable path without a working directory, so a bare process never invents a project row. Antigravity collection is not yet implemented on Windows.

## Verification commands (Windows CI profile)

Run inside the supported GitHub-hosted Windows profile (see [hosted checks](../../CONTRIBUTING.md#hosted-checks) and `.github/workflows/windows-foundation.yml`):

```bash
# Dry-run process scan without publishing events
./run pnpm exec node packages/platform/src/windows/runner.mjs --once --dry-run --json

# Synthetic watcher -> local daemon integration loop
./run pnpm --filter @coding-lights/daemon build
./run pnpm exec node packages/platform/scripts/verify-windows-daemon-loop.mjs

# Full fixture smoke check & public-source audit (stage intended edits before public-audit)
./run smoke
./run public-audit
```

## Sanitized diagnostics

Collect a privacy-safe diagnostic bundle (no prompts, transcripts, tokens, process arguments, environment dumps, or local databases; user profile paths redacted):

```bash
./run pnpm exec powershell -ExecutionPolicy Bypass -File scripts/windows-diagnostics.ps1
```
