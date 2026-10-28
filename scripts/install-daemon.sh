#!/usr/bin/env bash
# Atomically deploy a freshly built openpi-daemon and restart the running one.
#
# Never `cp` over a running daemon: an in-place write truncates a file that is
# already mapped into the live process, which corrupts its pages and wedges it.
# The process stays alive but stops answering — indistinguishable from "still
# working" in the UI, which is how a run can appear to hang for hours.
#
# Installing to a temp file and renaming swaps the inode instead, so the live
# process keeps its old image until it is deliberately restarted by the app's
# supervisor (not by the agent killing itself).
#
# Stopping the daemon that answers `health` is only half a deploy: on 2026-10-29
# a second `openpi-daemon` (1h21m uptime, its own engine, SQLite connection and a
# live `pi --mode rpc` child) outlived the deploy and had to be killed by hand
# while it served an endpoint nobody could reach (D5 in
# docs/backend-abstraction-gaps.md). The daemon itself now refuses to start twice
# on one data dir; this script sweeps whatever is left over — but never an
# isolated instance, i.e. one whose data dir belongs to another HOME/OPENPI_DIR
# (the `env -i` smoke runs).
#
# Usage: scripts/install-daemon.sh [path-to-openpi-daemon]
set -euo pipefail

DIR="$(cd "$(dirname "$0")/.." && pwd)"
SRC="${1:-$DIR/target/debug/openpi-daemon}"
DEST_APP="/Applications/OpenPI.app/Contents/Resources/openpi/bin/openpi-daemon"
DEST_LOCAL="$HOME/.local/bin/openpi-daemon"
STATE_DIR="${OPENPI_DIR:-$HOME/.openpi}"
SOCK="${OPENPI_SOCKET_PATH:-$STATE_DIR/openpi.sock}"

[[ -x "$SRC" ]] || { echo "error: source daemon not found or not executable: $SRC" >&2; exit 1; }

atomic_install() {
    local dest="$1"
    [[ -d "$(dirname "$dest")" ]] || return 0
    local tmp="$dest.tmp.$$"
    install -m 755 "$SRC" "$tmp"
    mv -f "$tmp" "$dest"
    echo "✓ installed $dest"
}

atomic_install "$DEST_APP"
atomic_install "$DEST_LOCAL"

# Replacing the nested daemon invalidates the bundle seal, so re-sign in place —
# nested code first, bundle last, exactly like scripts/package-tauri-app.sh. An
# unsigned bundle cannot hold its Full Disk Access grant.
if [[ -f "$DEST_APP" && -d "/Applications/OpenPI.app" ]]; then
    IDENTITY="${OPENPI_SIGN_IDENTITY:-$(security find-identity -v -p codesigning 2>/dev/null | grep -m1 -oE '"Apple Development: [^"]+"' | tr -d '"')}"
    if [ -n "$IDENTITY" ]; then
        SIGN=(--force --timestamp=none --sign "$IDENTITY")
    else
        echo "   ⚠️  no signing identity found — falling back to ad-hoc"
        SIGN=(--force --sign -)
    fi
    codesign "${SIGN[@]}" "$DEST_APP"
    codesign "${SIGN[@]}" "/Applications/OpenPI.app"
    codesign --verify --deep --strict "/Applications/OpenPI.app"
    echo "✓ re-signed /Applications/OpenPI.app"
fi

# Ask the current daemon to exit; the app supervisor respawns it from the freshly
# installed binary. This keeps the update supervised instead of self-destructive.
#
# The verdict comes from the process table, never from the reply. An earlier
# version of this script sent `shutdown`, hung up, and printed "asked the running
# daemon to restart" — while the daemon (and the old binary) kept running,
# because the handler was cancelled before it could exit. A deploy that silently
# does nothing is worse than one that fails loudly.
if [[ -S "$SOCK" ]]; then
    if ! python3 - "$SOCK" <<'PY'
import json, os, socket, subprocess, sys, time

sock = sys.argv[1]


def rpc(payload, expect_reply=True, timeout=2.0):
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(timeout)
    try:
        s.connect(sock)
        s.sendall(json.dumps(payload).encode() + b"\n")
        if not expect_reply:
            return None
        buf = b""
        while b"\n" not in buf:
            chunk = s.recv(4096)
            if not chunk:
                break
            buf += chunk
        return json.loads(buf.decode()) if buf.strip() else None
    except (OSError, ValueError):
        return None
    finally:
        s.close()


def still_running(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    # A zombie is already dead; its parent just has not reaped it yet.
    state = subprocess.run(
        ["ps", "-o", "state=", "-p", str(pid)], capture_output=True, text=True
    ).stdout.strip()
    return not state.startswith("Z")


health = rpc({"type": "health", "id": "deploy-health"})
pid = ((health or {}).get("data") or {}).get("pid")
if not pid:
    print("·  no live daemon answered on the socket — nothing to restart")
    sys.exit(0)

# Same shape as before: send the shutdown and hang up without reading the reply.
rpc({"type": "shutdown", "id": "deploy"}, expect_reply=False)

for _ in range(100):  # up to 10s
    time.sleep(0.1)
    if not still_running(pid):
        break
else:
    print(f"❌ daemon {pid} is STILL RUNNING after the shutdown request — the old binary is still in use")
    sys.exit(1)

# The app spawns the replacement lazily, on its next request. Say which of the two
# actually happened instead of implying the new binary is already serving.
for _ in range(50):  # up to 5s
    health = rpc({"type": "health", "id": "deploy-after"}, timeout=0.5)
    new_pid = ((health or {}).get("data") or {}).get("pid")
    if new_pid and new_pid != pid:
        print(f"✓ daemon {pid} stopped; {new_pid} is now serving the new binary")
        sys.exit(0)
    time.sleep(0.1)

print(f"✓ daemon {pid} stopped; the app will spawn the new binary on its next request")
sys.exit(0)

PY
    then
        echo "error: the running daemon did not stop; the old binary is still loaded" >&2
        exit 1
    fi
fi

# --- leftover sweep (D5) ----------------------------------------------------
# Whatever is still in the process table once the health daemon is gone is a
# duplicate: it holds a stale engine, a second SQLite connection and backend
# children that nobody can reach. Stop it — but only if it belongs to *this* data
# dir. The smokes run `env -i HOME=… OPENPI_DIR=… OPENPI_DB_PATH=…` daemons with
# their own state, and killing those from here would break them.
#
# Identity comes from the process's own environment where the OS exposes it
# (Linux /proc/PID/environ) and otherwise from its fd table: a daemon always
# holds its data dir open — its socket, its database and, since D5, its
# `<state dir>/daemon.lock`. `ps -E` is not usable here: on Darwin it prints no
# environment at all (verified), so "no env" must never be read as "mine".
if ! python3 - "$STATE_DIR" "$SOCK" <<'PY'
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import time

state_dir = os.path.realpath(os.path.expanduser(sys.argv[1]))
sock = os.path.realpath(os.path.expanduser(sys.argv[2]))


def lock_file_for(db):
    """Mirror of openpi-daemon's single_instance::lock_path."""
    base = os.path.basename(db)
    if not base:
        return os.path.join(db, "daemon.lock")
    if base == "openpi.db":
        return os.path.join(os.path.dirname(db) or ".", "daemon.lock")
    return db + ".lock"


# Every path a daemon of *this* data dir is expected to hold open.
our_markers = {
    sock,
    sock + ".lock",
    os.path.join(state_dir, "openpi.db"),
    lock_file_for(os.path.join(state_dir, "openpi.db")),
}
db_env = os.environ.get("OPENPI_DB_PATH")
if db_env:
    db_env = os.path.realpath(os.path.expanduser(db_env))
    our_markers.add(db_env)
    our_markers.add(lock_file_for(db_env))

# Paths that identify *some* daemon's data dir, whoever that turns out to be.
FOREIGN_SUFFIXES = (".sock", ".sock.lock", ".db", ".db.lock", "daemon.lock")


def health_pid():
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(1.0)
    try:
        s.connect(sock)
        s.sendall(json.dumps({"type": "health", "id": "sweep"}).encode() + b"\n")
        buf = b""
        while b"\n" not in buf:
            chunk = s.recv(4096)
            if not chunk:
                break
            buf += chunk
        reply = json.loads(buf.decode()) if buf.strip() else {}
        return ((reply or {}).get("data") or {}).get("pid")
    except (OSError, ValueError):
        return None
    finally:
        s.close()


def daemon_pids():
    try:
        out = subprocess.run(
            ["ps", "-u", str(os.getuid()), "-o", "pid=,comm="],
            capture_output=True,
            text=True,
        ).stdout
    except OSError:
        return []
    pids = []
    for line in out.splitlines():
        parts = line.split(None, 1)
        if len(parts) != 2:
            continue
        pid, comm = parts
        # `comm` is a bare name on macOS and a path on some Linux setups.
        if os.path.basename(comm.strip()) != "openpi-daemon":
            continue
        try:
            pids.append(int(pid))
        except ValueError:
            pass
    return pids


def open_paths(pid):
    lsof = shutil.which("lsof") or "/usr/sbin/lsof"
    if not os.path.exists(lsof):
        return None
    try:
        r = subprocess.run(
            [lsof, "-nP", "-p", str(pid), "-Fn"], capture_output=True, text=True
        )
    except OSError:
        return None
    paths = set()
    for line in r.stdout.splitlines():
        if not line.startswith("n"):
            continue
        path = line[1:]
        if path.startswith("/"):
            paths.add(os.path.realpath(path))
    return paths or None


def process_env(pid):
    """Environment of another process, where the OS exposes it."""
    try:
        with open(f"/proc/{pid}/environ", "rb") as f:
            raw = f.read()
    except OSError:
        return {}
    env = {}
    for item in raw.split(b"\0"):
        key, sep, value = item.partition(b"=")
        if sep:
            env[key.decode("utf-8", "replace")] = value.decode("utf-8", "replace")
    return env


def classify(pid):
    """('ours'|'other'|'unknown', evidence)."""
    env = process_env(pid)
    theirs = env.get("OPENPI_DIR")
    if not theirs and env.get("HOME"):
        theirs = os.path.join(env["HOME"], ".openpi")
    if theirs:
        theirs = os.path.realpath(os.path.expanduser(theirs))
        if theirs == state_dir:
            return "ours", f"OPENPI_DIR={theirs}"
        return "other", f"OPENPI_DIR={theirs}"
    held = open_paths(pid)
    if held:
        overlap = held & our_markers
        if overlap:
            return "ours", f"holds {sorted(overlap)[0]}"
        foreign = sorted(p for p in held if p.endswith(FOREIGN_SUFFIXES))
        if foreign:
            return "other", f"holds {foreign[0]}"
    return "unknown", "neither env nor fd table readable"


def still_running(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    state = subprocess.run(
        ["ps", "-o", "state=", "-p", str(pid)], capture_output=True, text=True
    ).stdout.strip()
    return not state.startswith("Z")


live = health_pid()
mine = os.getpid()
candidates = [p for p in daemon_pids() if p != mine]
if not candidates:
    print("✓ no leftover openpi-daemon processes")
    sys.exit(0)

failed = False
for pid in candidates:
    if live and pid == live:
        print(f"· daemon {pid} is the live one (answers health on {sock})")
        continue
    verdict, evidence = classify(pid)
    if verdict == "other":
        print(f"· skipping {pid} — isolated instance ({evidence}), not ours to kill")
        continue
    if verdict == "unknown":
        print(
            f"· skipping {pid} — cannot tell which data dir it uses ({evidence}); "
            "check it by hand"
        )
        continue
    print(f"· leftover daemon {pid} on this data dir ({evidence}) — stopping it")
    try:
        os.kill(pid, signal.SIGTERM)
    except OSError as e:
        print(f"  ✗ could not signal {pid}: {e}")
        failed = True
        continue
    for _ in range(30):  # up to 3s to exit cleanly
        time.sleep(0.1)
        if not still_running(pid):
            break
    else:
        # A leftover is by definition not answering anyone; if it also ignores
        # TERM there is nothing left to be gentle about.
        print(f"  ! {pid} ignored SIGTERM — sending SIGKILL")
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
        for _ in range(20):  # up to 2s
            time.sleep(0.1)
            if not still_running(pid):
                break
    if still_running(pid):
        print(f"  ❌ leftover daemon {pid} is STILL RUNNING — the old binary is still in use")
        failed = True
    else:
        print(f"✓ killed leftover daemon {pid}")

sys.exit(1 if failed else 0)
PY
then
    echo "error: a leftover openpi-daemon on this data dir survived the sweep" >&2
    exit 1
fi
