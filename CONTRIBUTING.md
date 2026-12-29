# Contributing to Coding Lights

Contributions should keep Coding Lights calm, honest, local-first, and safe to recover. Small, well-tested changes that align with the design principles in [README.md](README.md) and invariants in [ARCHITECTURE.md](ARCHITECTURE.md) are easiest to review.

## Ground rules

- Open an issue first for substantial product or architecture changes; report security issues privately via [SECURITY.md](SECURITY.md).
- Never include real prompts, transcripts, credentials, tool databases, private paths, or user data in code, tests, screenshots, or fixtures.
- Record source, license, and credits in [ASSET_LICENSES.md](ASSET_LICENSES.md) before adding any third-party asset; treat user-selected break videos strictly as local user content.
- Keep the Coding Lights logo and application icons unchanged during local development, testing, CI, and contribution forks or pull requests (see [brand license](LICENSES/CODING-LIGHTS-BRAND-ASSETS.md) and [TRADEMARKS.md](TRADEMARKS.md)). Distributing modified builds or forks under Coding Lights branding is not permitted.

## Development setup

On Apple Silicon macOS, install Xcode or Command Line Tools. Use Node 24 as specified in `.nvmrc`, pnpm from the `packageManager` field in `package.json`, and rustup with `rust-toolchain.toml`. The thin `./run` wrapper uses tools on your PATH and coordinates the workspace, native helper and desktop.

```sh
./run bootstrap
./run toolchain --json
./run dev
```

`./run dev` isolates App Support and Setup writes in a temporary `dev-home` so real host hook configs stay untouched.

## Where to start

| Area | Entry point |
| --- | --- |
| Light color & status rules | `crates/core/src/signal.rs`, `crates/core/src/projections.rs`, `apps/desktop/src/status.ts` |
| Jump & read acknowledgement | `apps/desktop/src-tauri/src/jump.rs`, `apps/desktop/src/open-session.ts` |
| Connect another AI tool | [docs/CONNECT.md](docs/CONNECT.md), `crates/connect/tests/connect_cli.rs` |
| Host adapter parity & upgrades | [skills/coding-lights-platform-parity/SKILL.md](skills/coding-lights-platform-parity/SKILL.md) |
| Break reminders & optional media | `apps/desktop/src-tauri/src/breaks/`, `apps/desktop/media-pack.mjs`, [ASSET_LICENSES.md#offline-break-videos](ASSET_LICENSES.md#offline-break-videos) |

## Validation

Test user-visible behavior with synthetic inputs. Cover successful observations and missing evidence. A failed scan must never clear an active task.

```sh
./run test
./run lint
./run build
./run docs-check
```

`./run test` runs the JS/TS suites and the full Rust workspace suite (`crates/*`, `packages/native-helper`, and `apps/desktop/src-tauri`). For a focused native check, run `./run cargo test --locked -p coding-lights-core`, `./run cargo test --locked -p coding-lights-engine`, or `./run cargo test --locked -p coding-lights-native-helper`.

Run `./run smoke` to exercise deterministic integration fixtures without requiring staged Git changes. Stage intended files before `./run public-audit`, which verifies the public source boundary against the Git index. For native UI, focus, hooks, or install changes, report real-machine verification separately from automated tests.

## Hosted checks

The [macOS](.github/workflows/macos-source.yml) and [Windows](.github/workflows/windows-foundation.yml) workflows set up pnpm and Node, install frozen dependencies and report tool versions. They run tests, lint, build, `./run smoke --integration-only`, documentation checks and the public source audit. Windows also collects a sanitized diagnostic sample. Review workflow changes before their first run.

## Pull requests

- Keep changes focused, explain the user-visible impact, add regression tests, and update only the authoritative doc if a contract or boundary changed.
- Exclude build outputs, databases, diagnostics, `.env*`, `config/runtime.local.json`, and private operational notes from Git.
- By submitting a contribution, you agree to license it under [Apache 2.0](LICENSE) (Section 5) unless explicitly marked "Not a Contribution".

## Public-source integrity

For an initial public release, export to a separate single-commit repository free of unpublished development history, private files, and internal refs, and verify every file, commit, ref, and Git object against an out-of-repo reviewed manifest via `./run public-audit --candidate <absolute-manifest> <sha256>`. Preserve normal public Git history for subsequent contributions.
