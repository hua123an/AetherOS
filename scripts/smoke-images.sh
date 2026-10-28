#!/usr/bin/env bash
# 端到端冒烟：真 daemon 二进制 → IPC → native 底座 → **上游真实请求体**。
#
# 为什么要它：D1b 的真面目是"接口全都有，就是没人读"。这类洞单测看不见——
# `agent_loop` 的单测直接调 `ChatMessage`，`llm_client` 的单测直接调
# `build_request_body`，而"daemon 收到 `images` 之后到底发没发出去"只有把
# 二进制跑起来、再接一个会记请求体的上游才知道。
#
# 做法：假上游（本机 python http.server）记下每一次 `POST .../chat/completions`
# 的 JSON body，然后按 SSE 回一句固定文本。于是本脚本断言的是**模型真的会
# 收到的那个字节流**，不是我们自己中间对象的字段。
#
# 隔离原则：自己的 HOME / OPENPI_DIR / DB / socket，绝不碰 ~/.openpi（AGENTS.md 铁律）。
# 不需要网关 key：上游就在本机。
#
# 覆盖的验收点：
#   1. `images` 帧真的穿过 daemon → 引擎 → 上游，body 里有 `image_url` part
#   2. base64 与发出的逐字节一致（不是被截断、不是被重新编码）
#   3. 图片 part 在**前面**、文本 part 在最后（`mark_cache_breakpoint` 只能挂文本）
#   4. 纯文本轮次的 body 里没有任何 `image_url`（回归：不能因为加图片给每轮加料）
#
# 用法：scripts/smoke-images.sh
# 可覆盖：OPENPI_SMOKE_DAEMON（验装好的二进制）
set -euo pipefail
export PATH="$HOME/.cargo/bin:$PATH"

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
model="smoke-vision"

if [[ -n "${OPENPI_SMOKE_DAEMON:-}" ]]; then
  daemon_bin="$OPENPI_SMOKE_DAEMON"
  [[ -x "$daemon_bin" ]] || { echo "OPENPI_SMOKE_DAEMON 不可执行：$daemon_bin"; exit 2; }
  echo "==> 使用现成 daemon：$daemon_bin"
else
  echo "==> 构建 daemon"
  cargo build -p openpi-daemon --manifest-path "${repo}/Cargo.toml" >/tmp/openpi-smoke-images-build.log 2>&1 \
    || { echo "构建失败，见 /tmp/openpi-smoke-images-build.log"; exit 1; }
  daemon_bin="${repo}/target/debug/openpi-daemon"
fi

# AF_UNIX 路径上限 104 字节 → 前缀必须短
root="$(mktemp -d /tmp/oci.XXXXXX)"
sock="$root/d.sock"
mkdir -p "$root/home" "$root/openpi/agent" "$root/wd"
port="$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1]);s.close()')"

# 假上游：先把端口写进 models.json，再起服务。请求体逐行写 requests.jsonl。
python3 - "$port" "$root" "$model" <<'PY'
import json, sys
port, root, model = sys.argv[1:4]
json.dump({"providers": {"fake": {"baseUrl": f"http://127.0.0.1:{port}/v1", "apiKey": "smoke",
                                 "models": [{"id": model}]}}},
          open(f"{root}/openpi/agent/models.json", "w"))
json.dump({"backend": "native", "defaultModel": model, "defaultProvider": "fake"},
          open(f"{root}/openpi/agent/settings.json", "w"))
PY

cat >"$root/upstream.py" <<'PY'
import json, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

root = sys.argv[1]
log = open(f"{root}/requests.jsonl", "a", buffering=1)

class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def do_POST(self):
        n = int(self.headers.get("content-length") or 0)
        raw = self.rfile.read(n)
        try:
            body = json.loads(raw)
        except Exception:
            body = {"_unparsed": raw.decode("utf-8", "replace")[:2000]}
        log.write(json.dumps({"path": self.path, "body": body}, ensure_ascii=False) + "\n")

        # 最小可用的 chat.completion.chunk 流：一段文本 + finish + usage
        chunks = [
            {"id": "smoke", "object": "chat.completion.chunk",
             "choices": [{"index": 0, "delta": {"role": "assistant", "content": "收到"}, "finish_reason": None}]},
            {"id": "smoke", "object": "chat.completion.chunk",
             "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
             "usage": {"prompt_tokens": 7, "completion_tokens": 2, "total_tokens": 9}},
        ]
        payload = "".join(f"data: {json.dumps(c)}\n\n" for c in chunks) + "data: [DONE]\n\n"
        data = payload.encode()
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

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

echo "==> 启动隔离 daemon（${root}，上游 127.0.0.1:${port}）"
env -i HOME="$root/home" PATH="/usr/bin:/bin:/usr/sbin" \
  OPENPI_DIR="$root/openpi" OPENPI_SOCKET_PATH="$sock" OPENPI_DB_PATH="$root/openpi.db" \
  OPENPI_TURN_TOOL_BUDGET=4 RUST_LOG=info \
  "$daemon_bin" >"$root/daemon.log" 2>&1 &
daemon_pid=$!
for _ in $(seq 1 40); do [[ -S "$sock" ]] && break; sleep 0.5; done
[[ -S "$sock" ]] || { echo "daemon 没起来"; tail -20 "$root/daemon.log"; exit 1; }


echo "==> 一轮带图片 + 一轮纯文本"
set +e
python3 - "$sock" "$root/wd" <<'PY' 2>&1 | tee "$root/client1.log"
import base64, json, socket, sys, time

sock, cwd = sys.argv[1:3]
# 1x1 红点 PNG：够小、够真，base64 里的 + / = 三种字符都在，能验传输没被改。
png = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")
b64 = base64.b64encode(png).decode()

s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.settimeout(10)
s.connect(sock)
buf = b""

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

def turn(sid, prompt, images=None, budget=60):
    cmd = {"type": "prompt", "message": prompt}
    if images is not None:
        cmd["images"] = images
    send({"type": "rpc", "id": "p", "sessionId": sid, "command": cmd})
    deadline = time.time() + budget
    while time.time() < deadline:
        m = read(3)
        if not isinstance(m, dict):
            continue
        ev = m.get("event") or {}
        # `turn_end` / `agent_settled` 是三底座共有的收尾信号。注意这里**不能**等
        # `turn_usage`：native 轮次根本不发它（只在路由到外部底座的那条分支里发），
        # 用量只落进 journal —— 已记入 gaps 文档 C1。
        if ev.get("type") in ("turn_end", "agent_settled"):
            return ev.get("status") or "done"
        if ev.get("type") == "error":
            print("EVENT_ERROR", json.dumps(ev, ensure_ascii=False)[:300])
            return None
    return None

send({"type": "create_session", "id": "c", "cwd": cwd, "name": "images-smoke"})
sid = read(5)["data"]["sessionId"]
send({"type": "subscribe", "id": "s", "sessionId": sid})
read(5)
one = turn(sid, "这张图第二行是什么", images=[{"dataBase64": b64, "mediaType": "image/png"}])
two = turn(sid, "再只用一句话回答")
print("SESSION=" + sid)
print("TURN1 =", one, "TURN2 =", two)
print("SENT_B64_LEN =", len(b64))
sys.exit(0 if one and two else 1)
PY
client_rc=${PIPESTATUS[0]}
set -e

[[ $client_rc -eq 0 ]] || { echo "客户端轮次失败"; tail -30 "$root/daemon.log"; exit 1; }
# 重启阶段要复用同一个会话，所以第一阶段的 sid 必须带回来（D1c 验的是
# 同一会话在进程重开之后还能回放出图片）。
sid="$(sed -n 's/^SESSION=//p' "$root/client1.log" | tail -1)"
[[ -n "$sid" ]] || { echo "第一阶段没打印 SESSION=，拿不到会话 id"; exit 1; }
[[ -f "$root/requests.jsonl" ]] || { echo "上游一条请求都没收到"; tail -30 "$root/daemon.log"; exit 1; }

# ── D1c 验收：重启之后，那张图还在不在上下文里 ─────────────────────────────
# 重启前记下上游已经收到几行，重启后新进来的行才是"replay 出来的"。
before_restart="$(wc -l <"$root/requests.jsonl" | tr -d ' ')"
echo "==> 重启 daemon（journal 是权威上下文：图片必须从 journal 回放出来）"
kill "$daemon_pid" 2>/dev/null || true
wait "$daemon_pid" 2>/dev/null || true
daemon_pid=""
env -i HOME="$root/home" PATH="/usr/bin:/bin:/usr/sbin" \
  OPENPI_DIR="$root/openpi" OPENPI_SOCKET_PATH="$sock" OPENPI_DB_PATH="$root/openpi.db" \
  OPENPI_TURN_TOOL_BUDGET=4 RUST_LOG=info \
  "$daemon_bin" >>"$root/daemon.log" 2>&1 &
daemon_pid=$!
# 老 socket 文件会留在原地（进程被 kill 掉了），transport 的 stale 检测会换掉它。
# 能连上才算真的起来了：连一个没有 listener 的 socket 文件是 ECONNREFUSED。
probe='import socket,sys
s=socket.socket(socket.AF_UNIX)
s.connect(sys.argv[1])'
for _ in $(seq 1 40); do python3 -c "$probe" "$sock" 2>/dev/null && break; sleep 0.25; done
python3 -c "$probe" "$sock" 2>/dev/null || { echo "重启后的 daemon 没起来"; tail -20 "$root/daemon.log"; exit 1; }

set +e
python3 - "$sock" "$root/wd" "$sid" <<'PY'
import json, socket, sys, time

sock, cwd, sid = sys.argv[1:4]
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.settimeout(10)
s.connect(sock)
buf = b""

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

send({"type": "subscribe", "id": "s2", "sessionId": sid})
read(5)
send({"type": "rpc", "id": "p3", "sessionId": sid,
      "command": {"type": "prompt", "message": "重启之后，那张图里第二行是什么"}})
deadline = time.time() + 60
seen = None
while time.time() < deadline:
    m = read(3)
    if not isinstance(m, dict):
        continue
    ev = m.get("event") or {}
    if ev.get("type") in ("turn_end", "agent_settled"):
        seen = ev.get("status") or "done"
        break
    if ev.get("type") == "error":
        print("EVENT_ERROR", json.dumps(ev, ensure_ascii=False)[:300])
        break
print("RESTART_TURN =", seen)
sys.exit(0 if seen else 1)
PY
restart_rc=$?
set -e
[[ $restart_rc -eq 0 ]] || { echo "重启后的轮次失败"; tail -30 "$root/daemon.log"; exit 1; }
echo "$before_restart" >"$root/restart-offset"
echo "重启前上游已收到 $(wc -l <"$root/requests.jsonl" | tr -d ' ') 行（其中 $before_restart 行属于重启前）"


echo "==> 校验上游真实请求体"
python3 - "$root/requests.jsonl" <<'PY'
import base64, json, sys

rows = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
rows = [r for r in rows if r["body"].get("messages")]
print(f"上游收到 {len(rows)} 个带 messages 的请求")
if len(rows) < 2:
    print("FAIL: 期望至少两轮，实际", len(rows))
    sys.exit(1)

def parts(msg):
    c = msg.get("content")
    return c if isinstance(c, list) else []

def has_image(row):
    return any(p.get("type") == "image_url"
               for m in row["body"]["messages"] for p in parts(m))

# 用"任何一条消息含 image_url"定位带图那轮，避免被标题/预热请求干扰
img_rows = [r for r in rows if has_image(r)]
text_rows = [r for r in rows if not has_image(r)]
if not img_rows:
    print("FAIL: 没有任何上游请求带 image_url —— 图片在 daemon/引擎之间就丢了")
    for r in rows[-2:]:
        print("  body msg roles:", [m.get("role") for m in r["body"]["messages"]][-3:])
    sys.exit(1)

row = img_rows[0]
users = [m for m in row["body"]["messages"] if m.get("role") == "user"]
if not users:
    print("FAIL: 带图片的请求里没有 user 消息")
    sys.exit(1)
ps = parts(users[-1])
kinds = [p.get("type") for p in ps]
print("user parts =", kinds)

ok = True
if kinds.count("image_url") != 1:
    print("FAIL: 期望 1 个 image_url part，实际", kinds.count("image_url")); ok = False
if not kinds or kinds[-1] != "text":
    print("FAIL: 文本必须在最后（缓存断点只能挂 text），实际", kinds); ok = False
url = next((p["image_url"]["url"] for p in ps if p.get("type") == "image_url"), "")
if not url.startswith("data:image/png;base64,"):
    print("FAIL: image_url 不是 image/png 的 data URL:", url[:48]); ok = False
sent = base64.b64encode(base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")).decode()
if url.split(",", 1)[-1] != sent:
    print("FAIL: base64 与发出的不一致（被截断或改了编码）"); ok = False
else:
    print(f"image_url 逐字节一致（{len(sent)} chars base64）")

if not text_rows:
    print("FAIL: 没有任何纯文本请求可对照"); ok = False
else:
    tps = [p for m in text_rows[-1]["body"]["messages"] if m.get("role") == "user"
           for p in parts(m)]
    if any(p.get("type") == "image_url" for p in tps):
        print("FAIL: 纯文本轮次里混入了 image_url"); ok = False
    else:
        print("纯文本轮次干净（无 image_url）")

print("IMAGES SMOKE", "PASS" if ok else "FAIL")
sys.exit(0 if ok else 1)
PY

# ── D1c：重启之后的请求体里，那张图必须还在（来自 journal replay）──────────
echo "==> 校验重启后的请求体（journal replay 必须把图带回来）"
python3 - "$root/requests.jsonl" "$root/restart-offset" <<'PY'
import base64, json, sys

path, offset_file = sys.argv[1:3]
offset = int(open(offset_file).read().strip())
rows = [json.loads(l) for l in open(path) if l.strip()]
post = [r for r in rows[offset:] if r["body"].get("messages")]
print(f"重启后上游收到 {len(post)} 个带 messages 的请求")

ok = True
if not post:
    print("FAIL: 重启后的轮次一个请求都没发出去")
    sys.exit(1)

def parts(msg):
    c = msg.get("content")
    return c if isinstance(c, list) else []

with_img = [r for r in post
            if any(p.get("type") == "image_url"
                   for m in r["body"]["messages"] for p in parts(m))]
if not with_img:
    print("FAIL: 重启后的请求里没有 image_url —— 图片没进 journal，replay 丢了")
    sys.exit(1)

users = [m for m in with_img[0]["body"]["messages"] if m.get("role") == "user"]
urls = [p["image_url"]["url"] for m in users for p in parts(m) if p.get("type") == "image_url"]
print("replay 回来的 image_url 数 =", len(urls))
sent = base64.b64encode(base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")).decode()
if len(urls) != 1:
    print("FAIL: 期望恰好 1 张图被回放，实际", len(urls)); ok = False
if urls and urls[0].split(",", 1)[-1] != sent:
    print("FAIL: 回放出来的 base64 与发出的不一致"); ok = False
elif urls:
    print(f"回放图片逐字节一致（{len(sent)} chars base64），且只回放了一次")

# 顺序：回放出来的那轮 user 消息里图在前、文本在后，和实时请求同一形状
img_user = next((m for m in users
                 if any(p.get("type") == "image_url" for p in parts(m))), None)
kinds = [p.get("type") for p in parts(img_user)] if img_user else []
if kinds != ["image_url", "text"]:
    print("FAIL: 回放的 user 消息形状应为 ['image_url', 'text']，实际", kinds)
    ok = False
else:
    print("回放消息形状 =", kinds)

print("REPLAY SMOKE", "PASS" if ok else "FAIL")
sys.exit(0 if ok else 1)
PY

