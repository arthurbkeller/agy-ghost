#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Explicit opt-in macOS launcher for Antigravity Desktop + agy-ghost isolated-world CDP.
# Security invariants:
# - Uses ephemeral loopback --remote-debugging-port=0 ONLY.
# - NEVER passes --remote-allow-origins=*.
# - NEVER patches or modifies /Applications/Antigravity.app.

set -euo pipefail

export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_PATH="${AGY_GHOST_ANTIGRAVITY_APP:-/Applications/Antigravity.app}"
if [[ ! -d "$APP_PATH" && -d "$HOME/Applications/Antigravity.app" ]]; then
  APP_PATH="$HOME/Applications/Antigravity.app"
fi

if [[ ! -d "$APP_PATH" ]]; then
  echo "[agy-ghost] Error: $APP_PATH not found (set AGY_GHOST_ANTIGRAVITY_APP if installed elsewhere)." >&2
  exit 1
fi

NODE_BIN="$(command -v node || true)"
if [[ -z "$NODE_BIN" ]]; then
  echo "[agy-ghost] Error: node (>=22.13) not found in PATH ($PATH)." >&2
  exit 1
fi

APP_EXEC="$APP_PATH/Contents/MacOS/Antigravity"
if /bin/ps -axo args= | /usr/bin/awk -v target="$APP_EXEC" '$1 == target { found = 1 } END { exit !found }'; then
  echo "[agy-ghost] Focusing running Antigravity Desktop..."
  open -a "$APP_PATH"
else
  echo "[agy-ghost] Launching Antigravity Desktop with opt-in loopback CDP (--remote-debugging-port=0)..."
  open -a "$APP_PATH" --args --remote-debugging-port=0
fi

echo "[agy-ghost] Starting agy-ghost daemon (Ctrl+C to cleanly detach and remove ghost UI)..."
exec "$NODE_BIN" "$SCRIPT_DIR/agy-ghost.mjs" start --cdp "$@"
