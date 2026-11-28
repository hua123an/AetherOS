#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$DIR"

if [[ "$(uname -s)" != Darwin ]]; then
	echo "error: local Electron installation is supported only on macOS" >&2
	exit 1
fi

echo "Closing the installed Electron desktop..."
osascript -e 'tell application "AetherOS" to quit' >/dev/null 2>&1 || true
for _ in {1..30}; do
	if ! pgrep -f '/Applications/AetherOS.app/Contents/MacOS/AetherOS' >/dev/null; then break; fi
	sleep 1
done

"$DIR/scripts/package-electron-app.sh"

case "$(uname -m)" in
	arm64) APP_BUNDLE="$DIR/apps/desktop/release/mac-arm64/AetherOS.app" ;;
	x86_64) APP_BUNDLE="$DIR/apps/desktop/release/mac/AetherOS.app" ;;
	*) echo "error: unsupported macOS architecture: $(uname -m)" >&2; exit 1 ;;
esac
[[ -d "$APP_BUNDLE" ]] || { echo "error: Electron app bundle not found: $APP_BUNDLE" >&2; exit 1; }

echo "Installing Electron AetherOS.app to /Applications..."
rm -rf /Applications/AetherOS.app
ditto "$APP_BUNDLE" /Applications/AetherOS.app

echo "Refreshing LaunchServices..."
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
[[ ! -x "$LSREGISTER" ]] || "$LSREGISTER" -f /Applications/AetherOS.app

open /Applications/AetherOS.app
echo "Installed and launched /Applications/AetherOS.app"
