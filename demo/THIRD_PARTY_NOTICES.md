# Third-party notices

This is a conservative source-tree notice, not a complete binary-distribution bill of materials. It was prepared from the unified workspace `Cargo.lock`, `pnpm-lock.yaml`, and installed package metadata.

This file summarizes third-party notices for the source tree. Every distributed macOS DMG or packaged binary must pass the offline [binary license gate](scripts/packaging/binary-license-gate.mjs) against the exact committed lockfiles and bundle its generated `THIRD-PARTY-NOTICES.txt` and detached `binary-inventory.json`.

## JavaScript build-time dependencies (zero shipped Node.js runtime)

Development and CI use Node.js from `.nvmrc`, pnpm from `package.json`, Biome (`@biomejs/biome`, MIT OR Apache-2.0) for JS/TS linting, and Rust from `rust-toolchain.toml`. The `./run` wrapper uses the local development tools. pnpm and Biome are used for development and CI only.

Packaged `Coding Lights.app` bundles ship **zero Node.js runtime and zero backend `node_modules`**: the application embeds its pure-Rust engine directly inside the Tauri binary alongside three narrow native Rust helpers (`coding-lights-native-helper`, `database-reader`, and `connect`), while Vite bundles only the static frontend assets and self-hosted fonts into the desktop WebView.

The locally resolved frontend dependency set is predominantly licensed under permissive licenses, including:

- MIT
- ISC
- Apache-2.0
- BSD-2-Clause and BSD-3-Clause
- combinations of MIT, Apache-2.0, BSD, Zlib, and Unlicense terms

One transitive build-time package observed in the local dependency tree, `caniuse-lite`, declares **CC-BY-4.0** for its browser-support data. Its attribution and license requirements are preserved offline at `LICENSES/CC-BY-4.0.txt` and included in generated release notices.

This inventory was derived from the local install and is not a proof that every platform, optional dependency, or future lockfile entry has been reviewed.

## Rust dependencies for the current macOS target

The unified workspace `Cargo.lock` covers the embedded desktop app (`apps/desktop/src-tauri`), pure core and engine crates (`crates/core`, `crates/os-lite`, `crates/engine`, `crates/collector`), and the three standalone native binaries (`packages/native-helper`, `crates/database-reader`, `crates/connect`). Bundled SQLite (`rusqlite` / `libsqlite3-sys`, MIT + Public Domain SQLite) is strictly isolated to `crates/database-reader` and is not linked into the desktop UI, `native-helper`, or `connect`.

The locally resolved macOS Rust graph is predominantly MIT, Apache-2.0, BSD, Unicode-3.0, Zlib, CC0, or compatible combinations. The following observed transitive crates declare **MPL-2.0**:

- `cssparser` 0.36.0
- `cssparser-macros` 0.6.1
- `dtoa-short` 0.3.5
- `option-ext` 0.2.0
- `selectors` 0.36.1

MPL-2.0 is file-level copyleft. Using unmodified crates does not require relicensing Coding Lights, but distributors must preserve the MPL notice and license and must satisfy its source obligations for any modifications to MPL-covered files.

The unified workspace `Cargo.lock` contains target-specific packages that may not be present in the current macOS build. A Windows or future Linux release requires a target-specific license scan; this document must not be treated as proof of full cross-platform compliance.

## Fonts

The desktop UI self-hosts the following reviewed Fontsource packages rather than requesting fonts from Google Fonts at runtime:

- `@fontsource/doto` 5.3.0 — Copyright 2024–2024 The Doto Project Authors.
- `@fontsource/space-grotesk` 5.3.0 — Copyright 2020 The Space Grotesk Project Authors.
- `@fontsource/space-mono` 5.3.0 — Copyright 2016 The Space Mono Project Authors.

Each package declares the SIL Open Font License 1.1 (`OFL-1.1`) and includes its own complete `LICENSE` file. Coding Lights imports only the reviewed Latin normal weights used by the interface; Vite copies those font files into the local application assets, so the application does not make a non-loopback font request. The font software remains under OFL-1.1 and is not relicensed under the project's Apache-2.0 license.

The base Tauri bundle copies `apps/desktop/src-tauri/resources/licenses/fonts/BUNDLED-FONTS-OFL-1.1.txt` into the application Resources directory. That file carries all three reviewed copyright notices and the complete OFL-1.1 text; app bundle assembly and verification fail if it is absent or differs from the reviewed hash. A dependency upgrade or a change to the imported font files must repeat the font asset and license review and update the pinned evidence together.

## Project artwork and third-party marks

The existing Coding Lights logo and application-icon family are project-owned assets intentionally included in the public source and unmodified builds. They are not Apache-2.0 or CC BY 4.0 assets; their limited unchanged-copy permission, hashes, and trademark boundary are documented in `LICENSES/CODING-LIGHTS-BRAND-ASSETS.md`, `ASSET_LICENSES.md`, and `TRADEMARKS.md`. A fork or modified build must not use them as its own branding or imply official status without separate permission.

The optional break videos and desktop bird animations are distributed under [CC BY 4.0](LICENSES/CC-BY-4.0.txt). The eye exercise uses modified Salamander Grand Piano V2 samples by Alexander Holm under [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/). The dance adapts AIST++ motion annotations © Google LLC and uses an edited instrumental recording of “Good to Go” by Josh Woodward, both under CC BY 4.0. See [asset credits and sources](ASSET_LICENSES.md#offline-break-videos) for attribution and modifications. User-selected replacement videos are local user content and are not redistributed by the project. Coding Lights imports them into local managed storage without persisting the source absolute path.

Third-party product names and marks remain the property of their respective owners. Raw visual references, video masters, and screenshots containing third-party operating-system assets are excluded from the public-source export.

## Release gate

Before distribution, a maintainer must:

1. perform a clean, frozen dependency install from the committed lockfiles (`pnpm-lock.yaml` and `Cargo.lock`);
2. generate offline license inventories for the bundled frontend edges and every Cargo workspace binary target, verifying per-binary dependency isolation and confirming zero retired Node.js runtime files or backend `node_modules` exist in the bundle;
3. fail the release on missing, unknown, denied, or incompatible licenses;
4. review all bundled fonts, images, audio, video, icons, and copied source individually;
5. verify the logo and icon manifest, brand license, and the public file hashes for all break videos and bird animations in `ASSET_LICENSES.md`. Keep master files and derivation records private;
6. bundle required license texts, copyright notices, attribution, and source-offer information with the artifact;
7. archive the generated inventory and artifact hashes as release evidence.

Until this gate is automated and passes for the exact artifact, Coding Lights must not claim full third-party-license compliance for a public binary.
