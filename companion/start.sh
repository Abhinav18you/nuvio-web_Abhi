#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT="${1:-${NUVIO_COMPANION_PORT:-11470}}"

# Ensure Homebrew binaries are discoverable on macOS.
if [[ -d "/opt/homebrew/bin" && ":$PATH:" != *":/opt/homebrew/bin:"* ]]; then
  export PATH="/opt/homebrew/bin:$PATH"
fi

if ! command -v ffmpeg >/dev/null 2>&1 || ! command -v ffprobe >/dev/null 2>&1; then
  echo "Warning: ffmpeg/ffprobe not found in PATH."
  echo "  macOS:  brew install ffmpeg"
  echo "  Linux:  sudo apt install ffmpeg   (or dnf / pacman)"
  echo ""
fi

if command -v bun >/dev/null 2>&1; then
  exec bun run "$SCRIPT_DIR/server.ts" "$PORT"
elif command -v node >/dev/null 2>&1; then
  exec node --experimental-strip-types "$SCRIPT_DIR/server.ts" "$PORT"
else
  echo "Error: Bun or Node.js (22+) is required to run the companion server."
  echo "  Install Bun: curl -fsSL https://bun.sh/install | bash"
  exit 1
fi
