# Privacy

Coding Lights is a local, single-user desktop tool. This policy covers the unmodified source tree; third-party builds or forks are governed by their distributors.

## Core commitments

- **No cloud, telemetry, or accounts**: The core app has no Coding Lights server, analytics, ad SDK, or remote-control endpoint, and bundles its UI fonts locally.
- **No content stored**: Prompts, replies, transcript bodies, source code, attachments, tool arguments/results, cookies, and payment data are never analyzed by Coding Lights and never sent to or stored in daemon events, logs, or task history.
- **No AI credential persistence or behavioral history**: Active task state, liveness, and quota live only in bounded process memory. Coding Lights never proactively extracts, logs, or persists third-party AI account credentials, coding duration, focus counts, or reminder history, and configures no background file logs. Its own per-install loopback access token is stored locally with `0600` permissions. During atomic host-hook installation, update, or removal, the rollback custody mechanism preserves full copies of replaced host settings files locally inside the corresponding host settings directory (such as `.coding-lights-settings-.../staged.json`, separate from transaction receipts in App Support) so interrupted updates remain recoverable; those local copies may retain any sensitive values already present in the user's original host configuration, and recovery records remain after uninstall.

## What the app processes locally

For supported tools (Claude Code / Desktop, Codex Desktop / CLI, Grok Build, Antigravity, and user-approved local connectors), Coding Lights processes only minimum structured metadata:

- lifecycle state, timestamps, tool identity, and platform;
- structured working-directory / workspace paths and opaque task or session IDs;
- for delegated sub-agents, the reported model identifier, process identity, and parent conversation ID (never by reading command-line arguments);
- minimum routing metadata needed to jump to or confirm a local session.

Hook payloads are decoded within strict size bounds and discarded after extracting allowlisted fields. Event ingress rejects unknown or unauthorized fields without echoing inputs.

## Local isolation and storage

- **Loopback-only daemon**: Binds strictly to loopback with a per-install bearer token and origin checks. (Loopback auth does not defend against a malicious program already running under the same OS user.)
- **Separated app directories**: Installed macOS builds (`./run install`) store settings, access token, and managed break media under `~/Library/Application Support/CodingLights`. `./run dev` uses isolated temporary state; uninstalled source launches default to `CodingLightsSource`. Pre-existing databases or logs from earlier setups are never read, migrated, or deleted.
- **Language & break settings**: UI language stores only `system`, `zh`, or `en` in `ui-language.json`. Break schedules, toggles, mute state, and managed replacement video filenames live in a dedicated `break-settings.json` (separate from adapter permissions in `runtime.json`, while remaining compatible with existing `break` entries). Both scheduled eye and exercise reminders start off by default. User-selected break videos are copied atomically into local App Support without storing the original path or uploading anything.
- **Local connectors & hardware pipe**: Approved connectors ([OpenCode](docs/CONNECT.md#opencode) or custom tools) store mappings under `connectors/` and hash session/completion IDs locally before forwarding. [Hardware output](docs/HARDWARE.md) runs only on demand and pipes only protocol version, simulation flag, aggregate light color, and expiry time—never credentials, paths, or conversation IDs.

## Opt-in reads, OS permissions, and network connections

Every capability below is **disabled by default** and requires explicit opt-in or OS approval:

- **Per-host local read enhancers (all off by default; jump resolution never queries session databases)**:
  - **Claude**: Opt-in conversation metadata reads only allowlisted name, relationship, focus-time, and turn-time fields from bounded structured session metadata.
  - **Codex**: Opt-in `codex.sessionAccessEnabled` reads bounded main-process log slices for PID-bound read receipts and active foreground thread-route verification, plus short-lived copy-on-write SQLite snapshots for cold-boot unread recovery; title lookup additionally requires conversation metadata permission.
  - **Grok Build**: Opt-in conversation metadata reads allowlisted fields from short-lived copy-on-write SQLite snapshots on supported macOS filesystems (falling back to opaque IDs if snapshot safety cannot be verified).
  - **Antigravity**: Opt-in Hook access reads a bounded read-only conversation snapshot for unread, exact view evidence, cold recovery, and turn settlement; selecting the title column requires the separate Antigravity title permission.
- **Local Codex auth file (`~/.codex/auth.json` or `CODEX_AUTH_FILE`)**:
  - When `codex.sessionAccessEnabled` is on (even while quota network access is off), cold-boot unread recovery reads the local auth file in memory strictly to locally `SHA-256` hash the signed-in account/user ID claims so unread state is scoped to the active account; tokens and claims are never logged, stored, forwarded, or sent over the network.
  - When `codex.quotaNetworkAccessEnabled` is on (even while session access is off), the Codex quota enhancer reads the local auth file and sends the local Codex access token and, if present, account identifier over HTTPS to the fixed upstream usage endpoint `https://chatgpt.com/backend-api/wham/usage`. This endpoint is undocumented, may change or stop working without notice, and is subject to the upstream provider's terms; evaluate those terms before enabling it. Credentials stay out of daemon events, logs, and Coding Lights persistence.
  - Turning both switches off stops all reads of `~/.codex/auth.json`.
- **CLI status-line quota probes**: Opt-in Claude Code and Antigravity quota enhancers report only usage percentages and reset times locally. When `antigravity.cliStatusLineQuotaAccessEnabled` is enabled on macOS, the detachable probe invokes the local `agy` CLI with no arguments inside a short-lived local `/usr/bin/script` pseudo-terminal to refresh its managed status-line quota output (excluding account and session content).
- **macOS Accessibility & Automation**: Clicking to jump into Antigravity, Grok Build, Codex, or Terminal/iTerm2 may request OS Accessibility or Automation permissions to activate the matching local tab/link (verifying loopback origin or exact session ID without reading conversation text). While a reply is pending and the user already granted the corresponding OS and adapter permissions, Coding Lights may also check the focused foreground window/tab (Codex route, Grok Build selected tab ID, or Terminal/iTerm2 TTY) to confirm direct viewing without changing focus or retaining browsing history. Users can revoke OS permissions anytime in macOS System Settings.

Supported AI tools independently connect to their own cloud services outside Coding Lights' control.

## Public issues and removal

- **Issue hygiene**: Never post tokens, cookies, credentials, raw tool configs/databases, transcripts, source code, private paths, or unredacted diagnostics in public issues or pull requests. Use minimal synthetic reproductions; report security bugs via [SECURITY.md](SECURITY.md).
- **Removal**: Quitting `./run dev` leaves no installed hooks. If you installed locally via `./run install-local` or `./run install`, follow [packaging/macos/README.md](packaging/macos/README.md) to remove managed hooks and login items while preserving settings, imported media, local credentials, and recovery records. Once you no longer need rollback recovery, you may manually delete any `.coding-lights-settings-*` backup folders inside your host settings directories (e.g., `~/.claude/`, `~/.cursor/`, `~/.codex/`) and `~/Library/Application Support/CodingLights/single-app-transactions/`.

Any change that broadens local reads, permissions, or network behavior must be reflected here before release.
