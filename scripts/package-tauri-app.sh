#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$DIR"

if [[ "$(uname -s)" != Darwin ]]; then
    echo "error: Tauri packaging is supported only on macOS" >&2
    exit 1
fi

for tool in yarn cargo codesign ditto unzip; do
    command -v "$tool" >/dev/null || { echo "error: missing $tool" >&2; exit 1; }
done

[[ -f "$DIR/yarn.lock" ]] || {
    echo "error: yarn.lock is missing" >&2
    exit 1
}

# Support cross-compilation via CARGO_TARGET (e.g. x86_64-apple-darwin).
# When unset, build natively for the host architecture.
CARGO_TARGET="${CARGO_TARGET:-}"
if [[ -n "$CARGO_TARGET" ]]; then
    case "$CARGO_TARGET" in
        x86_64-apple-darwin)  ARCH="x86_64" ;;
        aarch64-apple-darwin) ARCH="arm64" ;;
        *) echo "error: unsupported CARGO_TARGET: $CARGO_TARGET" >&2; exit 1 ;;
    esac
    TARGET_DIR="$DIR/target/$CARGO_TARGET/release"
else
    ARCH="$(uname -m)"
    TARGET_DIR="$DIR/target/release"
fi

# Let Tauri CLI pick up the cross-compile target via the canonical env var.
# Passing --target on the CLI is unreliable across Tauri versions.
[[ -n "$CARGO_TARGET" ]] && export CARGO_BUILD_TARGET="$CARGO_TARGET"

if [[ "${OPENPI_SKIP_BUILD:-0}" != "1" ]]; then
    echo "🎨 1. Building desktop frontend and daemon..."
    yarn --cwd apps/desktop build
    cargo build --release --locked -p openpi-daemon ${CARGO_TARGET:+--target "$CARGO_TARGET"}
    echo "📦 2. Building Tauri application bundle..."
    yarn --cwd apps/desktop tauri build --bundles app
else
    echo "Resuming packaging from existing release build..."
fi

APP_BUNDLE="$TARGET_DIR/bundle/macos/OpenPI.app"
RUNTIME="$APP_BUNDLE/Contents/Resources/openpi"
DAEMON="$TARGET_DIR/openpi-daemon"
[[ -d "$APP_BUNDLE/Contents/MacOS" && -x "$DAEMON" ]] || {
    echo "error: Tauri app or daemon build output is missing" >&2
    exit 1
}

echo "🔗 3. Embedding pure Rust openpi-daemon binary..."
mkdir -p "$RUNTIME/bin"
# Atomic replace: an in-place `cp` over a *running* daemon truncates a file that
# is already mapped into the live process, corrupting its pages and wedging it.
# Installing to a temp path and renaming swaps the inode instead, so a running
# process keeps its old image until it is deliberately restarted.
install -m 755 "$DAEMON" "$RUNTIME/bin/.openpi-daemon.tmp"
mv -f "$RUNTIME/bin/.openpi-daemon.tmp" "$RUNTIME/bin/openpi-daemon"

echo "🧠 3b. Embedding agent backends (pi, codex)..."
if [[ "${OPENPI_SKIP_BACKENDS:-0}" == "1" ]]; then
    echo "   ⚠️  skipped (OPENPI_SKIP_BACKENDS=1); this app cannot run turns"
else
    case "$ARCH" in
        arm64)  BACKEND_PLATFORM="darwin-arm64" ;;
        x86_64) BACKEND_PLATFORM="darwin-x64" ;;
        *) echo "error: unsupported arch for backends: $ARCH" >&2; exit 1 ;;
    esac
    bash "$DIR/scripts/vendor-backends.sh" \
        --platform "$BACKEND_PLATFORM" \
        ${CARGO_TARGET:+--codex-target "$CARGO_TARGET"}

    BACKENDS="$DIR/target/backends"
    # pi resolves theme/, assets/, export-html/ and native/ prebuilds relative to
    # its own executable, so the whole directory has to land in the bundle — a
    # lone binary starts and then dies looking for its assets.
    rm -rf "$RUNTIME/bin/pi"
    ditto "$BACKENDS/pi" "$RUNTIME/bin/pi"
    # 代码护栏：**必须是源码构建版**（codex-main HEAD）。
    # 官方预编译 0.160 的 `app-server --listen` 是「委托给共享常驻 daemon」语义，
    # 与我们引擎的「本进程直绑 WebSocket」协议不同源；混进去会出现
    # 「能连上但行为诡异」的会话串扰，且无法用集成测试发现。
    codex_version="$("$BACKENDS/codex" --version 2>/dev/null | head -1)"
    if [[ "$codex_version" == *"0.160"* ]]; then
        echo "error: bundled codex is the upstream 0.160 release binary (protocol mismatch)." >&2
        echo "       build it from source: scripts/vendor-backends.sh (OPENPI_CODEX_SRC=~/codex-main/codex-rs)" >&2
        exit 1
    fi
    install -m 755 "$BACKENDS/codex" "$RUNTIME/bin/.codex.tmp"
    mv -f "$RUNTIME/bin/.codex.tmp" "$RUNTIME/bin/codex"
    cp -R "$BACKENDS/licenses" "$RUNTIME/licenses"
    cp "$BACKENDS/versions.json" "$RUNTIME/versions.json"
    echo "   pi:    $("$RUNTIME/bin/pi/pi" --version 2>/dev/null | head -1)"
    echo "   codex: $("$RUNTIME/bin/codex" --version 2>/dev/null | head -1)"
fi

echo "📝 4. Generating daemon launcher..."
cat > "$APP_BUNDLE/Contents/MacOS/openpi-daemon" <<'LAUNCHER'
#!/bin/bash
set -euo pipefail
MACOS_DIR="$(cd "$(dirname "$0")" && pwd)"
RUNTIME="$MACOS_DIR/../Resources/openpi"
exec "$RUNTIME/bin/openpi-daemon" "$@"
LAUNCHER
chmod +x "$APP_BUNDLE/Contents/MacOS/openpi-daemon"
bash -n "$APP_BUNDLE/Contents/MacOS/openpi-daemon"

echo "🔏 5. Signing application bundle..."
# Prefer a real identity over ad-hoc. An ad-hoc signature has no Team ID, so macOS
# keys the Full Disk Access grant to a hash of the binary and every rebuild
# silently invalidates it. With a development identity the grant is keyed to
# TeamID + bundle id and survives rebuilds.
IDENTITY="${OPENPI_SIGN_IDENTITY:-$(security find-identity -v -p codesigning 2>/dev/null | grep -m1 -oE '"Apple Development: [^"]+"' | tr -d '"')}"
if [ -n "$IDENTITY" ]; then
    echo "   identity: $IDENTITY"
    SIGN=(--force --timestamp=none --sign "$IDENTITY")
else
    echo "   ⚠️  no signing identity found — falling back to ad-hoc; Full Disk Access will reset on every rebuild"
    SIGN=(--force --sign -)
fi

# Nested code first, bundle last. --deep does not reach Resources/openpi/bin, which
# is why the daemon used to ship unsigned (and unsigned code cannot hold a grant).
codesign "${SIGN[@]}" "$RUNTIME/bin/openpi-daemon"

if [[ -d "$RUNTIME/bin/pi" || -f "$RUNTIME/bin/codex" ]]; then
    # pi ships prebuilt native addons (native/<platform>/prebuilds/**/*.node) that
    # load inside its process; the bundle seal covers them only if each one is
    # signed, so sign every Mach-O we find instead of just the entrypoints.
    signed=0
    while IFS= read -r -d '' candidate; do
        if file -b "$candidate" | grep -q 'Mach-O'; then
            codesign "${SIGN[@]}" "$candidate"
            signed=$((signed + 1))
        fi
    done < <(find "$RUNTIME/bin" -type f \
        \( -perm -u+x -o -name '*.node' -o -name '*.dylib' -o -name '*.so' \) \
        -print0)
    echo "   signed $signed Mach-O files under Resources/openpi/bin"
fi

codesign "${SIGN[@]}" "$APP_BUNDLE/Contents/MacOS/openpi-daemon"
codesign "${SIGN[@]}" "$APP_BUNDLE"
codesign --verify --deep --strict "$APP_BUNDLE"
echo "   signed by: $(codesign -dv "$APP_BUNDLE" 2>&1 | grep -E 'TeamIdentifier|Signature' | tr '\n' ' ')"

echo "🗜️ 6. Compressing application archive with maximum compression..."
VERSION="$(grep -m1 '"version"' "$DIR/apps/desktop/src-tauri/tauri.conf.json" | cut -d'"' -f4)"
ZIP="$TARGET_DIR/bundle/OpenPI_${VERSION}_${ARCH}.zip"
rm -f "$ZIP"
ditto -c -k --zlibCompressionLevel 9 --noextattr --noacl --noqtn --keepParent "$APP_BUNDLE" "$ZIP"
unzip -tq "$ZIP"
for entry in 'Contents/MacOS/openpi-daemon' 'Contents/Resources/openpi/bin/openpi-daemon'; do
    unzip -Z1 "$ZIP" | grep -Fx "OpenPI.app/$entry" >/dev/null || {
        echo "error: release archive is missing $entry" >&2
        exit 1
    }
done

if [[ "${OPENPI_SKIP_BACKENDS:-0}" != "1" ]]; then
    for entry in 'Contents/Resources/openpi/bin/pi/pi' 'Contents/Resources/openpi/bin/codex'; do
        unzip -Z1 "$ZIP" | grep -Fx "OpenPI.app/$entry" >/dev/null || {
            echo "error: release archive is missing $entry" >&2
            exit 1
        }
    done
fi

echo "🎉 Success! Packaged pure native macOS Tauri app: $ZIP"
du -sh "$APP_BUNDLE"ls -lh "$ZIP"
