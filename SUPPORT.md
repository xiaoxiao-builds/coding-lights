# Support

Coding Lights is distributed as open-source code and official ad-hoc signed Apple Silicon macOS DMG builds on GitHub Releases with best-effort community support (no SLA, paid support, or guarantee of third-party AI tool compatibility).

## Current platform status

| Environment | Status |
| --- | --- |
| Apple Silicon macOS (source dev) | Primary baseline |
| Apple Silicon macOS (DMG / `./run install-local`) | Official v1.0.0 release (ad-hoc signed, best-effort community support; include version/commit in reports) |
| Windows | Partial process adapter & CI fixtures; real-machine desktop validation pending |
| Linux / third-party forks | Unsupported (forks are supported by their distributors) |

## Common questions

- **Why is a reply still yellow?** Opening a window or sending a deep link does not prove you read that reply. View the exact conversation in its original app; questions and approvals stay yellow until answered.
- **Why is the light red with a missing-updates warning?** A collector degraded, hit capacity, or lost monitoring contact. Check your AI tools directly, then use **Sync** (`同步`) or close unused sessions.
- **Why do breaks show a timer instead of the bird?** That is expected in the public source build. The source repository omits (and does not currently host) the large optional video pack; you can still use built-in break reminders or pick your own local eye exercise video. See [ASSET_LICENSES.md#offline-break-videos](ASSET_LICENSES.md#offline-break-videos).

## Opening an issue

Before filing an issue, read [README.md](README.md) and [PRIVACY.md](PRIVACY.md), search existing issues, and provide a minimal synthetic reproduction on the default branch. Never attach tokens, private paths, real config files, transcripts, or tool databases; report security vulnerabilities privately via [SECURITY.md](SECURITY.md).
