#!/usr/bin/env bash
#
# Install the OpenPI gateway to its fixed run location and (re)start it.
#
# Why a fixed location instead of `target/debug/openpi-gateway`:
# the launchd agent (`com.openpi.gateway`) used to point at the debug path, so
# **every** `cargo build` silently replaced the binary underneath a live
# gateway. That is how a build in another session could swap behaviour (e.g.
# drop the `stream_options.include_usage` injection) without anyone noticing,
# and why the token accounting for the codex backend read zero.
#
# Usage:
#   scripts/install-gateway.sh          # build release → install → restart
#   scripts/install-gateway.sh --no-build
#
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CARGO="${CARGO:-$HOME/.cargo/bin/cargo}"
INSTALL_PATH="${OPENPI_GATEWAY_BIN:-$HOME/.local/bin/openpi-gateway}"
PLIST="$HOME/Library/LaunchAgents/com.openpi.gateway.plist"

if [[ "${1:-}" != "--no-build" ]]; then
    echo "==> building release gateway"
    "$CARGO" build --release -p openpi-gateway
fi

mkdir -p "$(dirname "$INSTALL_PATH")"
# Atomic replace: never `cp` over a running executable (the process keeps its
# old image and silently behaves differently from the file on disk).
install -m 755 "$DIR/target/release/openpi-gateway" "$INSTALL_PATH.tmp"
mv -f "$INSTALL_PATH.tmp" "$INSTALL_PATH"
echo "==> installed $INSTALL_PATH"

# Keep the launchd agent pointed at the fixed location.
if [[ -f "$PLIST" ]]; then
    python3 - "$PLIST" "$INSTALL_PATH" << 'PY'
import sys
plist, target = sys.argv[1], sys.argv[2]
raw = open(plist).read()
import re
updated = re.sub(
    r'(<key>ProgramArguments</key>\s*<array>\s*<string>)[^<]*(</string>)',
    lambda m: m.group(1) + target + m.group(2),
    raw,
)
if updated != raw:
    open(plist, "w").write(updated)
    print(f"==> plist repointed to {target}")
PY
fi

# Restart: the agent has KeepAlive, so killing the process is enough — but
# only when launchd is actually managing it.
if pgrep -f "openpi-gateway" > /dev/null 2>&1; then
    pkill -f "openpi-gateway" || true
    sleep 2
fi

if launchctl list 2>/dev/null | grep -q "com.openpi.gateway"; then
    echo "==> launchd will restart it"
elif launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null; then
    echo "==> bootstrapped launchd agent"
else
    echo "==> launchd unavailable here; start it manually:" >&2
    echo "    $INSTALL_PATH" >&2
    echo "    launchctl bootstrap gui/\$(id -u) $PLIST" >&2
    exit 1
fi

sleep 2
if lsof -i :8788 -P 2>/dev/null | grep -q LISTEN; then
    echo "==> gateway listening on 127.0.0.1:8788"
else
    echo "==> gateway is NOT listening; check ~/.openpi/gateway.err.log" >&2
    exit 1
fi
