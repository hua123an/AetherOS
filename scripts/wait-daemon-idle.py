#!/usr/bin/env python3
"""Wait for active Agent turns before an installer stops the daemon."""

import json
import os
import socket
import subprocess
import sys
import time


def health(sock_path):
    client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    client.settimeout(2.0)
    try:
        client.connect(sock_path)
        client.sendall(b'{"type":"health","id":"deploy-drain"}\n')
        response = bytearray()
        while b"\n" not in response:
            chunk = client.recv(4096)
            if not chunk:
                break
            response.extend(chunk)
        return json.loads(response.split(b"\n", 1)[0]) if response else None
    except (OSError, ValueError):
        return None
    finally:
        client.close()


def process_is_running(pid):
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


def main():
    args = sys.argv[1:]
    shutdown = "--shutdown" in args
    args = [arg for arg in args if arg != "--shutdown"]
    if len(args) != 1:
        print("usage: wait-daemon-idle.py [--shutdown] SOCKET_PATH", file=sys.stderr)
        return 2

    sock_path = os.path.expanduser(args[0])
    force = os.environ.get("AETHER_FORCE_STOP_ACTIVE_TURNS") == "1"
    timeout = max(0, int(os.environ.get("AETHER_DEPLOY_DRAIN_TIMEOUT_SECS", "1800")))
    deadline = time.monotonic() + timeout
    last_notice = 0.0

    while True:
        reply = health(sock_path)
        data = (reply or {}).get("data") or {}
        if not data.get("pid"):
            return 0

        pid = int(data["pid"])
        running = int(data.get("runningCount", 0))
        if running == 0 or (force and shutdown):
            if running == 0 and not shutdown:
                print("✓ daemon is idle; safe to restart")
                return 0
            if running > 0:
                print(f"⚠️  forced restart will interrupt {running} active Agent turn(s)")
            client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            client.settimeout(timeout + 5.0)
            try:
                client.connect(sock_path)
                request = {"type": "shutdown", "id": "deploy-drain", "drain": not force}
                client.sendall((json.dumps(request) + "\n").encode())
                response = bytearray()
                while b"\n" not in response:
                    chunk = client.recv(4096)
                    if not chunk:
                        break
                    response.extend(chunk)
            except OSError as error:
                print(f"error: could not request daemon shutdown: {error}", file=sys.stderr)
                return 1
            finally:
                client.close()
            if response:
                try:
                    shutdown_reply = json.loads(response.split(b"\n", 1)[0])
                except ValueError:
                    shutdown_reply = None
                if shutdown_reply and shutdown_reply.get("ok") is False:
                    print(
                        f"error: daemon refused shutdown: {shutdown_reply.get('error', 'unknown reason')}",
                        file=sys.stderr,
                    )
                    return 1
            shutdown_deadline = time.monotonic() + timeout
            while time.monotonic() < shutdown_deadline:
                if not process_is_running(pid):
                    print(f"✓ daemon {pid} stopped after draining active turns")
                    return 0
                time.sleep(0.1)
            print(
                f"error: daemon {pid} did not exit within {timeout}s; "
                "installation was stopped and the daemon was left running.",
                file=sys.stderr,
            )
            return 1
        if force:
            print(f"⚠️  forced restart will interrupt {running} active Agent turn(s)")
            return 0
        if time.monotonic() >= deadline:
            print(
                f"error: {running} Agent turn(s) are still active after {timeout}s; "
                "daemon was left running. Retry when work settles, or set "
                "AETHER_FORCE_STOP_ACTIVE_TURNS=1 to interrupt it.",
                file=sys.stderr,
            )
            return 1
        if time.monotonic() - last_notice >= 10:
            print(f"… waiting for {running} active Agent turn(s) to finish before restart")
            last_notice = time.monotonic()
        time.sleep(1)


if __name__ == "__main__":
    raise SystemExit(main())
