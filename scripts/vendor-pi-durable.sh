#!/usr/bin/env bash
set -euo pipefail
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
node -e 'if(Number(process.versions.node.split(".")[0])<24)throw Error("Pi Durable requires Node.js 24+")'
npm ci --prefix "$repo/workers/pi-durable" --omit=dev --ignore-scripts --no-audit --no-fund \
  --cache "${AETHER_NPM_CACHE:-$repo/target/npm-cache}"
destination="$repo/target/backends/pi-durable"
mkdir -p "$destination"
for source in worker.mjs shell.sh shell-watch.mjs package.json package-lock.json README.md LICENSE.pi; do
  install -m 644 "$repo/workers/pi-durable/$source" "$destination/$source"
done
chmod +x "$destination/shell.sh"
# The dependencies are JavaScript / WASM; SQLite comes from the user's Node 24.
rsync -a --delete "$repo/workers/pi-durable/node_modules/" "$destination/node_modules/"
echo "Pi Durable worker prepared at $destination (requires Node.js 24+ on the destination machine)"
