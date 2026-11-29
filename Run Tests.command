#!/bin/bash
set -e
cd "$(dirname "$0")"

NODE_BIN=$(which node 2>/dev/null || echo "/opt/homebrew/bin/node")
if [ ! -x "$NODE_BIN" ]; then
  NODE_BIN="/usr/local/bin/node"
fi

"$NODE_BIN" tests/run-all.js "$@"

echo ""
read -p "Press Enter to close..."
