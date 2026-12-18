#!/bin/bash -p
# Manually open the Coding Lights floating UI through LaunchServices.
set -euo pipefail

APP_PATH="${CODING_LIGHT_DESKTOP_APP_PATH:-$HOME/Applications/Coding Lights.app}"

if [ ! -d "$APP_PATH" ]; then
  echo "[Coding Lights] Desktop app not found: $APP_PATH" >&2
  echo "[Coding Lights] Use ./run dev for isolated development, or recover the installed app from the matching sealed checkout." >&2
  exit 1
fi
APP_EXECUTABLE="$(/usr/bin/plutil -extract CFBundleExecutable raw -o - "$APP_PATH/Contents/Info.plist")"
APP_BIN="$APP_PATH/Contents/MacOS/$APP_EXECUTABLE"
if [ ! -f "$APP_BIN" ] || [ ! -x "$APP_BIN" ]; then
  echo "[Coding Lights] Desktop app executable not found: $APP_BIN" >&2
  echo "[Coding Lights] Use ./run dev for isolated development, or recover the installed app from the matching sealed checkout." >&2
  exit 1
fi

exec /usr/bin/open "$APP_PATH"
