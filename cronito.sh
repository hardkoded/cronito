#!/bin/bash

# Self-contained wrapper: resolves its own directory so it works no matter
# where this repo is cloned, and needs nothing beyond Node on PATH. Useful if
# you'd rather not `npm install -g` — just clone and run this directly.

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if ! command -v node &> /dev/null; then
  echo "Error: node is not installed or not in PATH"
  exit 1
fi

exec node "$SCRIPT_DIR/dist/cronito.cjs" "$@"
