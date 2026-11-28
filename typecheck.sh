#!/usr/bin/env bash
# Typecheck extensions/write-prose.ts against pi's own type declarations.
# Needs node + npm; installs typescript into .typecheck/ on first run.
#
#   PI_PACKAGE=/path/to/pi-coding-agent ./typecheck.sh
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
PI=${PI_PACKAGE:-/usr/lib/node_modules/@earendil-works/pi-coding-agent}
WORK="$HERE/.typecheck"

if [ ! -d "$PI/node_modules/@earendil-works/pi-ai" ]; then
  echo "pi package not found at $PI" >&2
  echo "run this inside a container where pi is installed, or set PI_PACKAGE=/path/to/pi-coding-agent" >&2
  exit 1
fi

mkdir -p "$WORK/node_modules/@earendil-works"
cat > "$WORK/package.json" <<'JSON'
{ "name": "write-prose-typecheck", "private": true, "type": "module" }
JSON
cat > "$WORK/tsconfig.json" <<'JSON'
{
  "compilerOptions": {
    "target": "es2022",
    "module": "nodenext",
    "moduleResolution": "nodenext",
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true,
    "allowImportingTsExtensions": true,
    "types": ["node"]
  },
  "files": ["extensions/write-prose.ts"]
}
JSON

cd "$WORK"
[ -x node_modules/.bin/tsc ] || npm install --no-audit --no-fund --silent typescript@5.9

# Link pi's packages in after the install, or npm prunes them as extraneous.
ln -sfn "$PI" node_modules/@earendil-works/pi-coding-agent
ln -sfn "$PI/node_modules/@earendil-works/pi-ai" node_modules/@earendil-works/pi-ai
ln -sfn "$PI/node_modules/@earendil-works/pi-tui" node_modules/@earendil-works/pi-tui
ln -sfn "$PI/node_modules/typebox" node_modules/typebox
ln -sfn "$PI/node_modules/@types" node_modules/@types
ln -sfn "$HERE/extensions" extensions

node_modules/.bin/tsc -p tsconfig.json && echo "extensions/write-prose.ts: no type errors"
