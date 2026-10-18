#!/usr/bin/env bash
# Called by Tauri's Linux beforeBundleCommand. Keep the daemon beside the
# installed desktop executable, where DaemonClient already looks for it.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

[[ "$(uname -s)" == Linux ]] || {
    echo "error: prepare-linux-daemon.sh requires Linux" >&2
    exit 1
}

# Capture Cargo's actual executable path rather than assuming target/release:
# this also respects CARGO_TARGET_DIR and CARGO_BUILD_TARGET. For cross-builds,
# set CARGO_BUILD_TARGET for both Tauri and this hook instead of only --target.
HOST_ARCH="$(rustc -vV | sed -n 's/^host: \([^-]*\).*/\1/p')"
TARGET_ARCH="${CARGO_BUILD_TARGET:-}"
TARGET_ARCH="${TARGET_ARCH%%-*}"
TARGET_ARCH="${TARGET_ARCH:-$HOST_ARCH}"
if [[ -n "${TAURI_ENV_ARCH:-}" && "$TAURI_ENV_ARCH" != "$TARGET_ARCH" ]]; then
    echo "error: set CARGO_BUILD_TARGET to the Tauri target when cross-compiling" >&2
    exit 1
fi

ARTIFACTS="$(mktemp)"
STAGING="$ROOT/apps/desktop/runtime/bin"
mkdir -p "$STAGING"
trap 'rm -f "$ARTIFACTS" "$STAGING/.openpi-daemon.tmp"' EXIT
cargo build --release --locked -p openpi-daemon --message-format=json > "$ARTIFACTS"
DAEMON="$(node --input-type=module - "$ARTIFACTS" <<'NODE'
import { readFileSync } from 'node:fs';
const artifacts = readFileSync(process.argv[2], 'utf8').trim().split('\n').map(JSON.parse);
const daemon = artifacts.find(a => a.reason === 'compiler-artifact'
  && a.target.name === 'openpi-daemon' && a.executable);
if (!daemon) throw new Error('Cargo did not report an openpi-daemon executable');
console.log(daemon.executable);
NODE
)"
[[ -x "$DAEMON" ]] || { echo "error: missing executable daemon: $DAEMON" >&2; exit 1; }
install -m 755 "$DAEMON" "$STAGING/.openpi-daemon.tmp"
mv -f "$STAGING/.openpi-daemon.tmp" "$STAGING/openpi-daemon"
echo "Staged Linux daemon: $DAEMON -> $STAGING/openpi-daemon"
