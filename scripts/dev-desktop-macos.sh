#!/usr/bin/env bash
# Start an isolated macOS desktop dev session with the embedded pure-Rust engine.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
DEV_PORT="18765"

if [ "$(uname -s)" != "Darwin" ]; then
  echo "[Coding Lights] The desktop development entry currently requires macOS." >&2
  exit 1
fi

export CODING_LIGHT_DAEMON_PORT="$DEV_PORT"

cd "$ROOT_DIR"

echo "[Coding Lights] Starting isolated Tauri development session on loopback port $DEV_PORT."
pnpm --filter @coding-lights/desktop tauri dev
