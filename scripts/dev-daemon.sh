#!/usr/bin/env bash
# Start only the daemon with disposable source-development state.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
DEV_STATE_DIR=""

cleanup() {
  local status=$?
  trap - EXIT INT TERM HUP
  if [ -n "$DEV_STATE_DIR" ] && [ -d "$DEV_STATE_DIR" ]; then
    rm -rf "$DEV_STATE_DIR"
  fi
  exit "$status"
}
trap cleanup EXIT INT TERM HUP

DEV_STATE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/coding-lights-daemon-dev.XXXXXX")"
chmod 700 "$DEV_STATE_DIR"
export CODING_LIGHT_PORT="18765"
export CODING_LIGHT_ACCESS_TOKEN_FILE="$DEV_STATE_DIR/daemon-access-token"

cd "$ROOT_DIR"
echo "[Coding Lights] Starting isolated source daemon on 127.0.0.1:$CODING_LIGHT_PORT"
pnpm --filter @coding-lights/daemon dev
