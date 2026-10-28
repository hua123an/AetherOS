#!/usr/bin/env bash
#
# Vendor the agent backends that ship inside OpenPI.app.
#
#   scripts/vendor-backends.sh [--platform darwin-arm64|darwin-x64]
#                              [--codex-target aarch64-apple-darwin]
#                              [--skip-pi] [--skip-codex] [--keep-symbols]
#                              [--out DIR] [--update-lock] [--check]
#
# Output layout (consumed by scripts/package-tauri-app.sh):
#
#   target/backends/
#     pi/            # bun-compiled pi *plus* its runtime assets (theme/, assets/,
#                    # export-html/, docs/, examples/, photon_rs_bg.wasm, native/)
#     codex          # cargo release build from the codex checkout
#     licenses/      # upstream license texts for the vendored binaries
#     versions.json  # what exactly is inside, for startup logging / bug reports
#
# pi is downloaded from its official release (pinned in scripts/backends.lock and
# verified by sha256): shipping a binary we did not verify is not acceptable, and
# building it from source would drag a bun toolchain into every packaging machine.
# codex is built here because it is one `cargo build` in a checkout we already have.
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/backends.lock
source "$DIR/scripts/backends.lock"

PLATFORM=""
CODEX_TARGET=""
OUT_DIR="$DIR/target/backends"
SKIP_PI=0
SKIP_CODEX=0
KEEP_SYMBOLS=0
UPDATE_LOCK=0
CHECK_ONLY=0

while [[ $# -gt 0 ]]; do
    case "$1" in
        --platform) PLATFORM="$2"; shift 2 ;;
        --codex-target) CODEX_TARGET="$2"; shift 2 ;;
        --out) OUT_DIR="$2"; shift 2 ;;
        --skip-pi) SKIP_PI=1; shift ;;
        --skip-codex) SKIP_CODEX=1; shift ;;
        --keep-symbols) KEEP_SYMBOLS=1; shift ;;
        --update-lock) UPDATE_LOCK=1; shift ;;
        --check) CHECK_ONLY=1; shift ;;
        *) echo "error: unknown option: $1" >&2; exit 1 ;;
    esac
done

[[ "$(uname -s)" == Darwin ]] || {
    echo "error: backends are only vendored for macOS builds" >&2
    exit 1
}

if [[ -z "$PLATFORM" ]]; then
    case "$(uname -m)" in
        arm64) PLATFORM="darwin-arm64" ;;
        x86_64) PLATFORM="darwin-x64" ;;
        *) echo "error: unsupported host arch: $(uname -m)" >&2; exit 1 ;;
    esac
fi

for tool in curl tar shasum install file; do
    command -v "$tool" >/dev/null || { echo "error: missing $tool" >&2; exit 1; }
done

if [[ "$UPDATE_LOCK" == 1 ]]; then
    sums="$(mktemp)"
    trap 'rm -f "$sums"' EXIT
    curl -fsSL --retry 3 --retry-delay 2 \
        -o "$sums" \
        "https://github.com/earendil-works/pi/releases/download/v${PI_VERSION}/SHA256SUMS"
    arm64="$(awk '$2 == "pi-darwin-arm64.tar.gz" {print $1}' "$sums")"
    x64="$(awk '$2 == "pi-darwin-x64.tar.gz" {print $1}' "$sums")"
    [[ -n "$arm64" && -n "$x64" ]] || {
        echo "error: SHA256SUMS has no darwin assets" >&2
        exit 1
    }
    cat > "$DIR/scripts/backends.lock" <<LOCK
# Pinned agent backends bundled into OpenPI.app (Contents/Resources/openpi/bin).
#
# pi ships official bun-compiled binaries, so the packager downloads them and the
# hash is what we actually trust. codex is built from source in this machine's
# checkout, so only the source location is pinned (OPENPI_CODEX_SRC overrides it).
#
# Refresh the pi hashes with: scripts/vendor-backends.sh --update-lock
PI_VERSION=${PI_VERSION}
PI_SHA256_darwin_arm64=${arm64}
PI_SHA256_darwin_x64=${x64}
LOCK
    echo "updated scripts/backends.lock for pi ${PI_VERSION}"
    exit 0
fi

CACHE_DIR="${OPENPI_BACKEND_CACHE:-$HOME/.cache/openpi-backends}"
mkdir -p "$OUT_DIR" "$CACHE_DIR"

pi_version() {
    # Reads the version baked into the vendored pi, not the tarball name.
    "$OUT_DIR/pi/pi" --version 2>/dev/null | head -1 || true
}

if [[ "$CHECK_ONLY" == 1 ]]; then
    ok=0
    [[ "$SKIP_PI" == 1 || -x "$OUT_DIR/pi/pi" ]] || { echo "missing: $OUT_DIR/pi/pi" >&2; ok=1; }
    [[ "$SKIP_CODEX" == 1 || -x "$OUT_DIR/codex" ]] || { echo "missing: $OUT_DIR/codex" >&2; ok=1; }
    [[ -f "$OUT_DIR/versions.json" ]] || { echo "missing: $OUT_DIR/versions.json" >&2; ok=1; }
    exit "$ok"
fi

# --- pi -------------------------------------------------------------------
if [[ "$SKIP_PI" == 0 ]]; then
    archive="pi-${PLATFORM}.tar.gz"
    case "$PLATFORM" in
        darwin-arm64) expected="$PI_SHA256_darwin_arm64" ;;
        darwin-x64) expected="$PI_SHA256_darwin_x64" ;;
        *) echo "error: no pinned pi hash for $PLATFORM" >&2; exit 1 ;;
    esac
    url="https://github.com/earendil-works/pi/releases/download/v${PI_VERSION}/${archive}"
    cached="$CACHE_DIR/${PI_VERSION}/${archive}"

    mkdir -p "$(dirname "$cached")"
    if [[ ! -f "$cached" ]] || [[ "$(shasum -a 256 "$cached" | awk '{print $1}')" != "$expected" ]]; then
        echo "==> Downloading pi ${PI_VERSION} (${PLATFORM})"
        tmp="$cached.part"
        rm -f "$tmp"
        # --retry handles the flaky release CDN; --max-time bounds a stalled socket.
        curl -fSL --retry 3 --retry-delay 2 --max-time 900 -C - -o "$tmp" "$url"
        actual="$(shasum -a 256 "$tmp" | awk '{print $1}')"
        if [[ "$actual" != "$expected" ]]; then
            rm -f "$tmp"
            echo "error: sha256 mismatch for $archive" >&2
            echo "  expected: $expected" >&2
            echo "  actual:   $actual" >&2
            exit 1
        fi
        mv -f "$tmp" "$cached"
    else
        echo "==> Using cached pi ${PI_VERSION} (${PLATFORM})"
    fi

    echo "==> Extracting pi"
    rm -rf "$OUT_DIR/pi"
    # The release tarball's root entry is `pi/`, which is exactly the layout pi
    # expects: the executable and its assets share one directory.
    tar -xzf "$cached" -C "$OUT_DIR"
    chmod +x "$OUT_DIR/pi/pi"
    [[ -x "$OUT_DIR/pi/pi" ]] || {
        echo "error: $archive did not contain an executable pi" >&2
        exit 1
    }
    for asset in theme assets export-html photon_rs_bg.wasm; do
        [[ -e "$OUT_DIR/pi/$asset" ]] || {
            echo "error: pi runtime asset missing after extract: $asset" >&2
            exit 1
        }
    done

    echo "==> Fetching pi license (v${PI_VERSION})"
    mkdir -p "$OUT_DIR/licenses"
    curl -fsSL --retry 3 --retry-delay 2 --max-time 60 \
        -o "$OUT_DIR/licenses/pi-LICENSE" \
        "https://raw.githubusercontent.com/earendil-works/pi/v${PI_VERSION}/LICENSE"
fi

# --- codex ----------------------------------------------------------------
if [[ "$SKIP_CODEX" == 0 ]]; then
    CODEX_SRC="${OPENPI_CODEX_SRC:-$HOME/codex-main/codex-rs}"
    [[ -f "$CODEX_SRC/Cargo.toml" ]] || {
        echo "error: codex workspace not found at $CODEX_SRC (set OPENPI_CODEX_SRC)" >&2
        exit 1
    }
    cargo="${CARGO:-cargo}"
    command -v "$cargo" >/dev/null || { echo "error: cargo not found" >&2; exit 1; }

    echo "==> Building codex from $CODEX_SRC (this takes a while)"
    "$cargo" build --release --locked -p codex-cli --bin codex \
        --manifest-path "$CODEX_SRC/Cargo.toml" \
        ${CODEX_TARGET:+--target "$CODEX_TARGET"}

    built="$CODEX_SRC/target/release/codex"
    if [[ -n "$CODEX_TARGET" ]]; then
        built="$CODEX_SRC/target/$CODEX_TARGET/release/codex"
    fi
    [[ -x "$built" ]] || { echo "error: codex build produced no binary" >&2; exit 1; }

    install -m 755 "$built" "$OUT_DIR/.codex.tmp"
    if [[ "$KEEP_SYMBOLS" == 0 ]]; then
        # The release profile keeps line tables for packaging-time symbolication;
        # the bundled copy does not need them and they cost tens of MB.
        strip -x "$OUT_DIR/.codex.tmp" 2>/dev/null || true
    fi
    mv -f "$OUT_DIR/.codex.tmp" "$OUT_DIR/codex"

    mkdir -p "$OUT_DIR/licenses"
    for license in LICENSE NOTICE; do
        src="$(dirname "$CODEX_SRC")/$license"
        if [[ -f "$src" ]]; then
            cp "$src" "$OUT_DIR/licenses/codex-$license"
        else
            echo "warning: $src not found, codex-$license will be missing from the bundle" >&2
        fi
    done
fi

# --- manifest -------------------------------------------------------------
codex_version="$("$OUT_DIR/codex" --version 2>/dev/null | head -1 || echo unknown)"
codex_commit=""
if [[ "$SKIP_CODEX" == 0 ]]; then
    codex_commit="$(git -C "$(dirname "${OPENPI_CODEX_SRC:-$HOME/codex-main/codex-rs}")" rev-parse --short HEAD 2>/dev/null || true)"
fi
cat > "$OUT_DIR/versions.json" <<JSON
{
  "pi": { "version": "${PI_VERSION}", "platform": "${PLATFORM}" },
  "codex": $(if [[ "$SKIP_CODEX" == 1 ]]; then echo null; else echo "{ \"version\": \"${codex_version}\", \"commit\": \"${codex_commit}\" }"; fi)
}
JSON

echo ""
echo "==> Vendored backends in $OUT_DIR"
du -sh "$OUT_DIR/pi" "$OUT_DIR/codex" 2>/dev/null || true
ls -la "$OUT_DIR"
[[ -x "$OUT_DIR/pi/pi" ]] && echo "pi:    $(pi_version)"
[[ -x "$OUT_DIR/codex" ]] && echo "codex: ${codex_version}"
true
