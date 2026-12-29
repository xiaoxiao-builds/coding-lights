# Build and install on macOS

For everyday development on Apple Silicon without touching your real home settings or host hooks, follow the [source setup](../../README.md#run-from-source-on-macos) and run `./run dev`. It isolates App Support state and Setup writes inside a temporary `dev-home` directory (never modifying your real host hook configs), while read-only collectors continue observing local sessions.

For regular desktop use—including launch at login, per-tool hooks, [additional tools](../../docs/CONNECT.md), or a [hardware light](../../docs/HARDWARE.md)—install `Coding Lights.app` via the DMG or `./run install-local`, then manage all tool connections, optional quota displays, and launch at login directly inside the app’s **Connection Settings** (App Setup) window. Clean source builds use lightweight built-in break reminders and optional user-selected local videos; see [ASSET_LICENSES.md](../../ASSET_LICENSES.md#offline-break-videos) for offline media pack status.

## Lightweight disk image for maintainers

For an authorized build on Apple Silicon, start with a clean checkout and run `./run bootstrap`, `./run build` and `./run public-audit`. Then `./run release-dmg` creates an ad hoc signed app and a verified read-only disk image. It skips the optional media pack even if installed. The vector bird and local video selection remain available. The app has no Developer ID signature or notarization.

The default output is `tmp/release-dmg`. Use `--out-dir <directory>` to choose a new or empty directory. Keep the DMG, its SHA-256 file, `THIRD-PARTY-NOTICES.txt` and `binary-inventory.json` together. The inventory hashes the final signed files. The GitHub workflow uploads these four files as build artifacts without publishing a release.

The packaged app ships zero Node.js runtime—only the Tauri desktop binary (with the embedded pure-Rust engine), static frontend assets, and three narrow native Rust binaries (`coding-lights-native-helper`, `database-reader`, and `connect`). The [binary license check](../../scripts/packaging/binary-license-gate.mjs) runs offline against the committed locks (`pnpm-lock.yaml` and `Cargo.lock`) and locally installed packages. Review dependency, font, artwork and license changes before updating their evidence. For MPL changes, verify that the linked sources still reproduce the covered files. A mismatch stops packaging before the app is signed.

## Local build and app replacement

From the repository root, use Node from `.nvmrc`, pnpm from `package.json`, and Rust from `rust-toolchain.toml`. Install Xcode or Command Line Tools first.

```sh
./run bootstrap
./run install-local
```

`./run install-local` runs preflight checks, builds and verifies the official zero-Node `Coding Lights.app` bundle, asks for confirmation (pass `--yes` to skip the prompt), gracefully stops any running `/Applications/Coding Lights.app`, atomically replaces the app bundle, relaunches it through LaunchServices, and runs `./run smoke --live`.

`./run install-local` **only replaces the app bundle**—it never modifies host hook files, `runtime.json`, `connections.json`, or Login Items. On next launch of the upgraded app, Coding Lights automatically and atomically refreshes its own managed `native-hook-bin/coding-lights-native-helper` copy inside App Support whenever `connections.json` already has authorized built-in tools, eliminating manual **Repair** clicks after upgrades while leaving `~/.claude`, `~/.codex`, `~/.cursor`, and `~/.gemini` untouched. All tool connections, optional quota toggles, macOS Login Item registration (`SMAppService`), and the lightweight GitHub Releases update-check toggle live inside the app’s **Connection Settings** window, which previews every file change, preserves third-party hooks, and keeps atomic rollback receipts under `~/Library/Application Support/CodingLights/connection-transactions/`.

### Homebrew Cask template (optional, not yet published)

An optional Cask template is kept at [`packaging/homebrew/coding-lights.rb`](../homebrew/coding-lights.rb) for future Homebrew distribution alongside GitHub Releases. v1.0.0 distributes directly via GitHub Releases DMG.

### Live verification

After installing `/Applications/Coding Lights.app` via DMG or `./run install-local`, run:

```sh
./run smoke --live
```

This verifies the installed bundle’s code signature, permissions, and helper binding, checks that a single `com.coding-lights.desktop` instance is running, and—once at least one tool is connected in App Setup—verifies the embedded loopback server (`/health` and `/projects`) and runs the fixed helper check against the automatically synchronized managed helper. Check the floating light, focus, and return to a real session separately from the live service check.

## Uninstall

Open Coding Lights → **Connection Settings** (from the menu bar icon or expanded panel) and run **Clean up before uninstalling** (`卸载前清理连接`). After confirmation, Coding Lights stops monitoring, unregisters its macOS Login Item, removes only verified Coding Lights entries from connected host config files, and withdraws the shared helper when no references remain—while preserving your settings, imported videos, and recovery receipts. If any host file cannot be cleaned automatically, Connection Settings reports the partial failure so you can inspect it first; once cleanup succeeds, drag `Coding Lights.app` to the Trash.
