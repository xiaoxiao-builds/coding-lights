#!/usr/bin/env bash
# Start an isolated macOS desktop dev session. Tauri supervises both backend children.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
DEV_PORT="18765"

if [ "$(uname -s)" != "Darwin" ]; then
  echo "[Coding Lights] The desktop development entry currently requires macOS." >&2
  exit 1
fi

export VITE_CODING_LIGHT_DAEMON_PORT="$DEV_PORT"

cd "$ROOT_DIR"
if [ "${CODING_LIGHT_SKIP_WORKSPACE_BUILD:-0}" != "1" ]; then
  pnpm --filter @coding-lights/shared build
  pnpm --filter @coding-lights/daemon build
  pnpm --filter @coding-lights/codex-desktop-adapter build
fi

echo "[Coding Lights] Starting isolated Tauri development session on daemon port $DEV_PORT."
pnpm --filter @coding-lights/desktop tauri dev
