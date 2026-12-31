#!/bin/bash -p
# Validate current pure-Rust product contracts in an isolated synthetic fixture.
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
CARGO_BIN="${CODING_LIGHT_CARGO_BIN:-$(command -v cargo)}"
GIT_BIN="$(command -v git)"

run_step() {
  local label="$1"
  shift
  echo "[monitoring-contract] $label"
  "$@"
}

run_fixture_gate() (
  if [ "${CODING_LIGHT_MONITORING_FIXTURE_ACTIVE:-0}" = "1" ]; then
    echo "[monitoring-contract] FAIL: nested fixture execution is forbidden." >&2
    return 1
  fi
  export CODING_LIGHT_MONITORING_FIXTURE_ACTIVE=1

  run_step "TypeScript single-source protocol check" "$CARGO_BIN" run --locked \
    --manifest-path "$ROOT_DIR/Cargo.toml" \
    -p coding-lights-engine --bin coding-lights-engine -- \
    --check-ts-protocol "$ROOT_DIR/apps/desktop/src/generated/protocol.ts"

  if [ "$MODE" = "--fixture" ]; then
    run_step "Rust pure-core, engine, collector, sqlite-reader, connect and desktop contracts" \
      "$CARGO_BIN" test --locked --workspace --manifest-path "$ROOT_DIR/Cargo.toml"
    run_step "isolated native Hook, packaging, hardware, and protocol oracle fixtures" \
      "$NODE_BIN" --test --test-concurrency=1 \
      tests/protocol-oracle.test.mjs \
      tests/native-hook.test.mjs \
      tests/hardware-indicator.test.mjs \
      tests/windows-diagnostics.test.mjs \
      tests/packaging.test.mjs \
      tests/local-install.test.mjs \
      tests/sealed-install.test.mjs \
      tests/release-dmg.test.mjs
    run_step "desktop build" "$PNPM_BIN" --filter @coding-lights/desktop build
    run_step "desktop client contract" "$PNPM_BIN" --filter @coding-lights/desktop test
  else
    run_step "Rust integration contracts (oracle, loopback HTTP, collectors, SQLite isolation, connect CLI)" \
      "$CARGO_BIN" test --locked --manifest-path "$ROOT_DIR/Cargo.toml" \
      -p coding-lights-engine --test protocol_oracle --test loopback_http_compat --test invariants_and_foreground \
      -p coding-lights-collector --test monitoring_and_collectors \
      -p coding-lights-database-reader --test sqlite_reader_safety \
      -p coding-lights-connect --test connect_cli
    run_step "native Hook and zero-Node sealed bundle integration fixtures" \
      "$NODE_BIN" --test --test-concurrency=1 \
      tests/protocol-oracle.test.mjs \
      tests/native-hook.test.mjs \
      tests/hardware-indicator.test.mjs \
      tests/sealed-install.test.mjs
  fi

  run_step "working tree whitespace" "$GIT_BIN" -C "${CODING_LIGHT_WORKTREE_DIFF_ROOT:-$ROOT_DIR}" \
    diff --no-ext-diff --no-textconv --check
  echo "[monitoring-contract] FIXTURE PASS"
)

run_fixture_gate
echo "[monitoring-contract] PASS mode=$MODE"
