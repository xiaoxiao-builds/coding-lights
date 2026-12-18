# Build and install on macOS

For everyday use on Apple Silicon without modifying login items or host hooks, follow the [source setup](../../README.md#run-from-source-on-macos) and run `./run dev`. It uses isolated temporary settings.

The experimental local install is useful for login startup, managed monitoring, [additional tools](../../docs/CONNECT.md) or a [hardware light](../../docs/HARDWARE.md). Clean source builds use lightweight built-in break reminders and optional user-selected local videos; see [ASSET_LICENSES.md](../../ASSET_LICENSES.md#offline-break-videos) for offline media pack status.

## Quick local build and install

From the repository root, use Node from `.nvmrc`, pnpm from `package.json`, and Rust from `rust-toolchain.toml`. Install Xcode or Command Line Tools first. Quit Claude, cursor-agent, and Grok Build before confirming installation.

```sh
./run bootstrap
./run install-local
```

`./run install-local` runs preflight checks, prompts for the project directory (or directories, separated by `:`) on first install, builds a sealed candidate (the first build may download the pinned Node archive from `config/runtime.json`), displays the exact candidate path, SHA-256 digest, and managed hook changes for confirmation, executes the atomic install transaction, and runs `./run smoke --live`.

Optional flags:

- `--project-search-roots "/absolute/path/to/projects"` — pass roots up front (on upgrades, valid saved roots are preserved; pass this flag to replace saved roots if a previously saved directory was removed).
- `--codex-hooks` — opt in to `~/.codex/hooks.json` (then review and trust it in Codex; upgrades retain that choice).
- `--yes` — skip the interactive confirmation prompt once roots are provided or already saved.

## Two-step build and pinned install (automation & recovery)

To inspect or archive a candidate before installing, use the explicit two-step flow:

```sh
./run bootstrap
./run test
./run build
./run smoke --integration-only
./run release-candidate
```

`./run release-candidate` prints a ready-to-copy `./run install` command alongside the `candidate` and `manifestSha256` JSON fields without modifying any installed app. Then run:

```sh
./run install --candidate "/absolute/path/to/candidate" --manifest-sha256 "<digest>" --project-search-roots "/absolute/path/to/projects"
./run smoke --live
```

The installer manages `~/Applications/Coding Lights.app`, the current user’s login item, and verified host entries:

- **Default managed hooks**: `~/.claude/settings.json` (Claude Code); `~/.cursor/hooks.json` and the managed workspace extension only when Grok Build / Cursor is detected on the machine (or cleaned up if a prior managed entry exists).
- **Opt-in managed hooks / status lines**: `~/.codex/hooks.json` only with `--codex-hooks`; Antigravity hooks/status line and Claude status-line quota only when explicitly enabled in local `runtime.json`.

It stops on ownership conflicts, preserves third-party configuration, and keeps local rollback copies of replaced host settings files inside the corresponding host settings directory (separate from transaction receipts in App Support). Check the floating light, focus and return to a real session separately from the live service check.

## Uninstall

Quit the same tools and run `./run uninstall` from the matching checkout. This removes the managed app, login item and host entries. It preserves settings, imported videos, local credentials and recovery records. If removal was interrupted, rerun the uninstall command before installing again.

## Rollback and recovery

Keep the transaction receipts under `~/Library/Application Support/CodingLights/single-app-transactions/`.

- **Before the service switch**, the installer attempts automatic rollback. If preparation was interrupted, rerun the same install command with the original candidate and digest. Stop if it reports a conflict.
- **After the `switching` marker appears**, an interrupted install requires recovery from the matching sealed version and receipts. Preserve the app, candidate and transaction directory. Ordinary rollback is disabled at this point.

For an isolated rehearsal, `./run isolated` takes a separate test root and pinned inputs. See [the installation tests](../../tests/sealed-install.test.mjs) for fixtures and [the isolated installer](../../scripts/packaging/isolated-install.mjs) for arguments. Its rollback command applies only to the isolated root.
