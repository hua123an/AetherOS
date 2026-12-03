#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$DIR"

if [[ "$(uname -s)" != Darwin ]]; then
	echo "error: Electron macOS packaging is supported only on macOS" >&2
	exit 1
fi

command -v yarn >/dev/null || { echo "error: missing yarn" >&2; exit 1; }
[[ -f "$DIR/yarn.lock" ]] || { echo "error: yarn.lock is missing" >&2; exit 1; }

echo "Building Electron desktop and staging the Node daemon..."
yarn --cwd apps/desktop package:electron:dir

ARCH="$(uname -m)"
case "$ARCH" in
	arm64) APP_BUNDLE="$DIR/apps/desktop/release/mac-arm64/AetherOS.app" ;;
	x86_64) APP_BUNDLE="$DIR/apps/desktop/release/mac/AetherOS.app" ;;
	*) echo "error: unsupported macOS architecture: $ARCH" >&2; exit 1 ;;
esac

[[ -d "$APP_BUNDLE" && -f "$APP_BUNDLE/Contents/Resources/node-daemon/dist/index.js" ]] || {
	echo "error: Electron app bundle or staged Node daemon is missing: $APP_BUNDLE" >&2
	exit 1
}
echo "Electron app bundle ready: $APP_BUNDLE"
