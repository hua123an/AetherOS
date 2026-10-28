#!/usr/bin/env bash
# 端到端冒烟：真 daemon 二进制 → IPC → `follow_up` 的**排队语义**。
#
# 为什么要它：D4 修的正是"接口回来了但没人证明它真的排队、真的排完会跑"。
# 单测（`follow_up_queue` 那 6 个）只验队列这个数据结构，验收不了三件事：
#   1. 空闲时 `follow_up` 回的是 `started`（不是 `true`、不是静默）
#   2. 忙时回的是 `queued` + 真实 position，且事件流里有 `follow_up_queued`
#   3. 排队的那条**真的会被 drain 起来执行**（`follow_up_started` 事件），
#      而不是躺在 HashMap 里烂掉
# 只有把二进制跑起来、把上游拖慢（否则第一条轮次瞬间结束，永远进不了忙态）
# 才能看见。上一个这类洞（D1b）就是"所有单测都绿、线上没人读"。
#
# 隔离原则：自己的 HOME / OPENPI_DIR / DB / socket / 端口，绝不碰 ~/.openpi。
# 不需要网关 key：假上游就在本机，会故意慢 3 秒再回一句话。
#
# 用法：scripts/smoke-followup.sh
# 可覆盖：OPENPI_SMOKE_DAEMON（验装好的二进制）
set -euo pipefail
export PATH="$HOME/.cargo/bin:$PATH"

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
model="smoke-followup"

if [[ -n "${OPENPI_SMOKE_DAEMON:-}" ]]; then
  daemon_bin="$OPENPI_SMOKE_DAEMON"
  [[ -x "$daemon_bin" ]] || { echo "OPENPI_SMOKE_DAEMON 不可执行：$daemon_bin"; exit 2; }
  echo "==> 使用现成 daemon：$daemon_bin"
else
  echo "==> 构建 daemon"
  cargo build -p openpi-daemon --manifest-path "${repo}/Cargo.toml" >/tmp/openpi-smoke-followup-build.log 2>&1 \
    || { echo "构建失败，见 /tmp/openpi-smoke-followup-build.log"; exit 1; }
  daemon_bin="${repo}/target/debug/openpi-daemon"
fi

# AF_UNIX 路径上限 104 字节 → 前缀必须短
root="$(mktemp -d /tmp/ocf.XXXXXX)"
sock="$root/d.sock"
mkdir -p "$root/home" "$root/openpi/agent" "$root/wd"
port="$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1]);s.close()')"

python3 - "$port" "$root" "$model" <<'PY'
import json, sys
port, root, model = sys.argv[1:4]
json.dump({"providers": {"fake": {"baseUrl": f"http://127.0.0.1:{port}/v1", "apiKey": "smoke",
                                 "models": [{"id": model}]}}},
          open(f"{root}/openpi/agent/models.json", "w"))
json.dump({"backend": "native", "defaultModel": model, "defaultProvider": "fake"},
          open(f"{root}/openpi/agent/settings.json", "w"))
PY

# 假上游：故意慢。慢是这条冒烟的核心手段——上游秒回的话第一条轮次立刻收尾，
# 第二条 follow_up 就落在"空闲"分支，永远验不到排队。
cat >"$root/upstream.py" <<'PY'
import json, sys, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

root = sys.argv[1]

class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def do_POST(self):
        n = int(self.headers.get("content-length") or 0)
        self.rfile.read(n)
        time.sleep(3)
        chunks = [
            {"id": "smoke", "object": "chat.completion.chunk",
             "choices": [{"index": 0, "delta": {"role": "assistant", "content": "收到"}, "finish_reason": None}]},
            {"id": "smoke", "object": "chat.completion.chunk",
             "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
             "usage": {"prompt_tokens": 7, "completion_tokens": 2, "total_tokens": 9}},
        ]
        payload = "".join(f"data: {json.dumps(c)}\n\n" for c in chunks) + "data: [DONE]\n\n"
        data = payload.encode()
        try:
            self.send_response(200)
            self.send_header("content-type", "text/event-stream")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass

ThreadingHTTPServer(("127.0.0.1", int(sys.argv[2])), H).serve_forever()
PY

upstream_pid=""
daemon_pid=""
cleanup() {
  [[ -n "$daemon_pid" ]] && { kill "$daemon_pid" 2>/dev/null || true; wait "$daemon_pid" 2>/dev/null || true; }
  [[ -n "$upstream_pid" ]] && { kill "$upstream_pid" 2>/dev/null || true; wait "$upstream_pid" 2>/dev/null || true; }
}
trap cleanup EXIT

python3 "$root/upstream.py" "$root" "$port" >"$root/upstream.log" 2>&1 &
upstream_pid=$!
for _ in $(seq 1 40); do nc -z 127.0.0.1 "$port" 2>/dev/null && break; sleep 0.25; done
nc -z 127.0.0.1 "$port" || { echo "假上游没起来"; cat "$root/upstream.log"; exit 1; }

echo "==> 启动隔离 daemon（${root}，上游 127.0.0.1:${port}，故意慢 3s）"
env -i HOME="$root/home" PATH="/usr/bin:/bin:/usr/sbin" \
  OPENPI_DIR="$root/openpi" OPENPI_SOCKET_PATH="$sock" OPENPI_DB_PATH="$root/openpi.db" \
  OPENPI_TURN_TOOL_BUDGET=2 RUST_LOG=info \
  "$daemon_bin" >"$root/daemon.log" 2>&1 &
daemon_pid=$!
for _ in $(seq 1 40); do [[ -S "$sock" ]] && break; sleep 0.5; done
[[ -S "$sock" ]] || { echo "daemon 没起来"; tail -20 "$root/daemon.log"; exit 1; }


echo "==> 空闲发一条、忙时连发到队列满"
set +e
python3 - "$sock" "$root/wd" <<'PY'
import json, socket, sys, time

sock, cwd = sys.argv[1:3]
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.settimeout(10)
s.connect(sock)
buf = b""
events = []   # 订阅流里收到的所有 event（用来验 queued/started 都真的到了线上）

def send(o):
    s.sendall((json.dumps(o) + "\n").encode())

def read(timeout):
    global buf
    end = time.time() + timeout
    while b"\n" not in buf:
        remaining = end - time.time()
        if remaining <= 0:
            return None
        s.settimeout(remaining)
        try:
            chunk = s.recv(65536)
        except socket.timeout:
            return None
        if not chunk:
            return "EOF"
        buf += chunk
    line, _, buf = buf.partition(b"\n")
    return json.loads(line)

def pump(seconds):
    """把这段时间里到的帧都收掉：event 记进 events，其它忽略。"""
    end = time.time() + seconds
    while time.time() < end:
        m = read(min(1.0, max(0.05, end - time.time())))
        if isinstance(m, dict) and m.get("type") == "event":
            events.append(m.get("event") or {})

def rpc(rid, session_id, command, timeout=15):
    send({"type": "rpc", "id": rid, "sessionId": session_id, "command": command})
    end = time.time() + timeout
    while time.time() < end:
        m = read(min(1.0, max(0.05, end - time.time())))
        if not isinstance(m, dict):
            continue
        if m.get("type") == "event":
            events.append(m.get("event") or {})
        elif m.get("type") == "response" and m.get("id") == rid:
            return m
    return None

send({"type": "create_session", "id": "c", "cwd": cwd, "name": "followup-smoke"})
sid = None
end = time.time() + 15
while time.time() < end and sid is None:
    m = read(1.0)
    if isinstance(m, dict) and m.get("type") == "response" and m.get("id") == "c":
        sid = (m.get("data") or {}).get("sessionId")
if not sid:
    print("FAIL: create_session 没有拿到 sessionId")
    sys.exit(1)
send({"type": "subscribe", "id": "s", "sessionId": sid})
pump(1.0)

ok = True

# 1. 空闲 → started
first = rpc("f1", sid, {"type": "follow_up", "message": "第一句"})
if not first or not first.get("ok"):
    print("FAIL: 第一条 follow_up 没成功:", json.dumps(first, ensure_ascii=False)[:200])
    sys.exit(1)
data = first.get("data") or {}
if data.get("status") != "started":
    print("FAIL: 空闲时第一条 follow_up 应回 started，实际", data.get("status"))
    ok = False
else:
    print("空闲 → started（images =", data.get("images"), "）")

# 2. 忙 → queued + position
second = rpc("f2", sid, {"type": "follow_up", "message": "第二句"})
data2 = (second or {}).get("data") or {}
if data2.get("status") != "queued":
    print("FAIL: 忙时 follow_up 应回 queued，实际", json.dumps(second, ensure_ascii=False)[:200])
    ok = False
else:
    if data2.get("position") != 1:
        print("FAIL: 第一条排队的 position 应为 1，实际", data2.get("position"))
        ok = False
    else:
        print("忙 → queued position=1")

third = rpc("f3", sid, {"type": "follow_up", "message": "第三句"})
data3 = (third or {}).get("data") or {}
if data3.get("status") == "queued" and data3.get("position") != 2:
    print("FAIL: 第二条排队的 position 应为 2，实际", data3.get("position"))
    ok = False

# 3. 队列满 → 明确报错（容量 8，前面已排 2 条）
full = None
for i in range(4, 12):
    r = rpc(f"f{i}", sid, {"type": "follow_up", "message": f"第{i}句"})
    if r and not r.get("ok"):
        full = r
        break
if not full:
    print("FAIL: 队列排满了也没报错，后续 follow_up 被安静接受了")
    ok = False
else:
    err = (full.get("error") or "")
    if "full" not in err:
        print("FAIL: 队列满的错误文案里没有 full:", err[:120])
        ok = False
    else:
        print("队列满 → 明确报错:", " ".join(err.split())[:80])

# 4. drain 真的跑：等 follow_up_started（排队那条被捞起来执行）
end = time.time() + 25
drained = 0
while time.time() < end and drained == 0:
    pump(1.0)
    drained = sum(1 for e in events if e.get("type") == "follow_up_started")
if drained == 0:
    print("FAIL: 排队的 follow_up 从未被 drain 执行（只有 queued，没有 started）")
    ok = False
else:
    print(f"drain 生效：follow_up_started × {drained}")

if not any(e.get("type") == "follow_up_queued" for e in events):
    print("FAIL: 事件流里没有 follow_up_queued（前端无从显示排队）")
    ok = False
else:
    print("事件流里有 follow_up_queued")

print("FOLLOWUP SMOKE", "PASS" if ok else "FAIL")
sys.exit(0 if ok else 1)
PY
client_rc=$?
set -e

[[ $client_rc -eq 0 ]] || { echo "客户端断言失败"; grep -iE 'error|warn' "$root/daemon.log" | tail -15; exit 1; }
echo "==> 冒烟通过（隔离数据留在 ${root}）"
