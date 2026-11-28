#!/usr/bin/env bash
# Run the write_prose unit suite (tests/unit/); no network, no API key, no model.
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(dirname "$HERE")
PI=${PI_PACKAGE:-/usr/lib/node_modules/@earendil-works/pi-coding-agent}

if [ ! -d "$PI/node_modules/@earendil-works/pi-ai" ]; then
  echo "pi package not found at $PI (set PI_PACKAGE to override)" >&2
  exit 1
fi

# writer.ts imports pi's packages; link them where Node's resolver will find them.
mkdir -p "$ROOT/node_modules/@earendil-works"
ln -sfn "$PI" "$ROOT/node_modules/@earendil-works/pi-coding-agent"
ln -sfn "$PI/node_modules/@earendil-works/pi-ai" "$ROOT/node_modules/@earendil-works/pi-ai"
ln -sfn "$PI/node_modules/@earendil-works/pi-tui" "$ROOT/node_modules/@earendil-works/pi-tui"
ln -sfn "$PI/node_modules/typebox" "$ROOT/node_modules/typebox"

cd "$ROOT"
# Unquoted glob: the shell expands it to a file list, which works on every
# Node. A bare directory argument (`node --test tests/unit/`) crashes on
# Node 21-24 — glob-based discovery treats it as a test file to run.
node --test tests/unit/*.test.mjs
