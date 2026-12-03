#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$DIR"

if [[ "$(uname -s)" != Darwin ]]; then
	echo "error: local Electron installation is supported only on macOS" >&2
	exit 1
fi

# The main process only: the daemon and the pet companion are its children and exit with it.
APP_MAIN_PATTERN='/Applications/AetherOS.app/Contents/MacOS/AetherOS$'
DAEMON_PATTERN='(/Applications/AetherOS\.app/Contents/Resources/node-daemon/dist/index\.js|/\.aether/runtime/releases/[^/]+/dist/index\.js)'

# Returns 0 once nothing matches, 1 if the pattern is still alive after the timeout.
wait_for_exit() {
	local pattern="$1" attempts="$2"
	for ((attempt = 0; attempt < attempts; attempt++)); do
		pgrep -f "$pattern" >/dev/null || return 0
		sleep 1
	done
	pgrep -f "$pattern" >/dev/null && return 1
	return 0
}

echo "Closing the installed Electron desktop..."
# AetherOS registers no AppleScript suite, so `quit` can be silently ignored; a
# bundle replaced underneath a live process keeps running the old code while the
# installer reports success. Escalate instead of pretending it closed.
osascript -e 'tell application "AetherOS" to quit' >/dev/null 2>&1 || true
if ! wait_for_exit "$APP_MAIN_PATTERN" 15; then
	echo "AetherOS ignored the quit request; sending SIGTERM to pid $(pgrep -f "$APP_MAIN_PATTERN" | tr '\n' ' ')..."
	pkill -TERM -f "$APP_MAIN_PATTERN" 2>/dev/null || true
	if ! wait_for_exit "$APP_MAIN_PATTERN" 10; then
		echo "AetherOS still running after SIGTERM; sending SIGKILL..."
		pkill -KILL -f "$APP_MAIN_PATTERN" 2>/dev/null || true
		wait_for_exit "$APP_MAIN_PATTERN" 5 || true
	fi
fi
if pgrep -f "$APP_MAIN_PATTERN" >/dev/null || pgrep -f "$DAEMON_PATTERN" >/dev/null; then
	echo "error: AetherOS is still running; refusing to replace a live app bundle. Quit it and retry." >&2
	pgrep -fl "$APP_MAIN_PATTERN" >&2 || true
	pgrep -fl "$DAEMON_PATTERN" >&2 || true
	exit 1
fi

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
