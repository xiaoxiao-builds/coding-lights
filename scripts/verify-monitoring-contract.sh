#!/bin/bash -p
# Validate current product contracts in a synthetic source-development fixture.
set -euo pipefail

if [ "${1:-}" = "--" ]; then
  shift
fi
MODE="${1:---fixture}"
if [[ $# -gt 1 || ( "$MODE" != "--fixture" && "$MODE" != "--integration-only" ) ]]; then
  printf '%s\n' '[monitoring-contract] This script runs isolated fixtures. Use the root smoke --live entry for an authorized local verification.' >&2
  exit 64
fi

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"

NODE_BIN="${CODING_LIGHT_NODE_BIN:-$(command -v node)}"
PNPM_BIN="$(command -v pnpm)"
CARGO_BIN="$(command -v cargo)"
GIT_BIN="$(command -v git)"

run_step() {
  local label="$1"
  shift
  echo "[monitoring-contract] $label"
  "$@"
}

run_native_desktop_tests() {
  local target_dir="${CARGO_TARGET_DIR:-$ROOT_DIR/.cache/cargo-target-darwin-arm64}"
  mkdir -p "$target_dir"
  (
    cd apps/desktop/src-tauri
    CARGO_BUILD_JOBS=1 CARGO_TARGET_DIR="$target_dir" "$CARGO_BIN" test --locked --lib --jobs 1
  )
}

run_fixture_gate() (
  if [ "${CODING_LIGHT_MONITORING_FIXTURE_ACTIVE:-0}" = "1" ]; then
    echo "[monitoring-contract] FAIL: nested fixture execution is forbidden." >&2
    return 1
  fi
  export CODING_LIGHT_MONITORING_FIXTURE_ACTIVE=1

  run_step "Node 24 node:sqlite check" "$NODE_BIN" -e '
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE proof(value INTEGER); INSERT INTO proof VALUES (42)");
    if (db.prepare("SELECT value FROM proof").get().value !== 42) process.exit(1);
    db.close();
    if (Number(process.versions.node.split(".")[0]) < 24) process.exit(1);
    console.log(`  node=${process.version} abi=${process.versions.modules}`);
  '
  if [ "$MODE" = "--fixture" ]; then
    run_step "shared status contract" "$PNPM_BIN" --filter @coding-lights/shared test
    run_step "runtime package builds" "$PNPM_BIN" --filter @coding-lights/shared --filter @coding-lights/daemon --filter @coding-lights/codex-desktop-adapter build
    run_step "daemon lifecycle and contract invariants" "$PNPM_BIN" --filter @coding-lights/daemon test
    run_step "Codex thread lifecycle contract" "$PNPM_BIN" --filter @coding-lights/codex-desktop-adapter test
    run_step "native desktop contract" run_native_desktop_tests
    run_step "Grok Build and platform adapter contract" "$NODE_BIN" --test --test-concurrency=1 \
      packages/platform/test/*.test.mjs
    run_step "isolated packaging module contract" "$NODE_BIN" --test --test-concurrency=1 \
      tests/packaging.test.mjs tests/local-install.test.mjs tests/sealed-install.test.mjs
  else
    run_step "Windows adapter on macOS" "$NODE_BIN" --test packages/platform/test/windows-platform.test.mjs
  fi
  run_step "Grok Build hook to daemon lifecycle contract" "$NODE_BIN" \
    packages/platform/scripts/verify-grok-build-hook-daemon-loop.mjs
  if [ "$MODE" = "--fixture" ]; then
    run_step "native Hook transport, Codex lifecycle and exact view contract" "$NODE_BIN" \
      --test tests/native-hook.test.mjs tests/macos-platform-ingress.test.mjs
    run_step "desktop build" "$PNPM_BIN" --filter @coding-lights/desktop build
    run_step "desktop client contract" "$PNPM_BIN" --filter @coding-lights/desktop test
  fi
  run_step "working tree whitespace" "$GIT_BIN" -C "${CODING_LIGHT_WORKTREE_DIFF_ROOT:-$ROOT_DIR}" \
    diff --no-ext-diff --no-textconv --check
  echo "[monitoring-contract] FIXTURE PASS"
)

run_fixture_gate
echo "[monitoring-contract] PASS mode=$MODE"
