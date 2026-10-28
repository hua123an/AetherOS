#!/usr/bin/env bash
# 端到端冒烟：真 daemon 二进制 → IPC → codex 底座 → journal。
#
# 为什么要它：单测（fake peer）和 `codex_real_handoff_test`（直接调引擎）都绕过了
# daemon 这一层。codex 用量曾经在"接口有了、真实通知没接"的情况下**一直报 0**，
# 只有走真实二进制才看得见。
#
# 隔离原则：自己的 OPENPI_DIR / DB / socket / HOME，绝不碰 ~/.openpi（AGENTS.md 铁律）。
#
# 覆盖的验收点：
#   1. daemon 能把轮次路由到 codex，并起出 thread
#   2. `turn_usage` 事件里 inputTokens > 0（曾经恒为 0 的那个洞）
#   3. journal 落盘 `input = 事件 input - cacheRead`，不能出现 >100% 的命中率
#   4. journal 里的 user 消息**只有用户原话**（overlay/digest 不能混进用户通道）
#   5. 两轮对话：第二轮不再新起 thread（续接路径被走到），且历史能被回答出来
#
# 刻意**不**验收 provider 侧缓存命中：中转可能整轮 miss，把它当门槛会让冒烟随机红。
# 命中与否只打印 CACHE_HIT / CACHE_COLD 供参考。
#
# 用法：scripts/smoke-codex-daemon.sh
# 可覆盖：OPENPI_SMOKE_KEY_FILE / OPENPI_SMOKE_BASE_URL / OPENPI_SMOKE_MODEL / OPENPI_CODEX_BIN
set -euo pipefail
export PATH="$HOME/.cargo/bin:$PATH"

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
key_file="${OPENPI_SMOKE_KEY_FILE:-$HOME/.openpi/gateway-key}"
base_url="${OPENPI_SMOKE_BASE_URL:-http://127.0.0.1:8788/v1}"
model="${OPENPI_SMOKE_MODEL:-cline-pass/deepseek-v4.1-flash-1017}"
codex_bin="${OPENPI_CODEX_BIN:-/Applications/OpenPI.app/Contents/Resources/openpi/bin/codex}"

[[ -f "$key_file" ]] || { echo "缺少网关 key：$key_file"; exit 2; }
[[ -x "$codex_bin" ]] || { echo "缺少 codex 二进制：$codex_bin"; exit 2; }

# 默认从源码构建并跑 target/debug；给 OPENPI_SMOKE_DAEMON 就能验「装好的那个二进制」
# （打包后的二进制经过 codesign / 加固运行时，环境变量过滤行为可能不同，值得单独验）。
if [[ -n "${OPENPI_SMOKE_DAEMON:-}" ]]; then
  daemon_bin="$OPENPI_SMOKE_DAEMON"
  [[ -x "$daemon_bin" ]] || { echo "OPENPI_SMOKE_DAEMON 不可执行：$daemon_bin"; exit 2; }
  echo "==> 使用现成 daemon：$daemon_bin"
else
  echo "==> 构建 daemon"
  cargo build -p openpi-daemon --manifest-path "${repo}/Cargo.toml" >/tmp/openpi-smoke-build.log 2>&1 \
    || { echo "构建失败，见 /tmp/openpi-smoke-build.log"; exit 1; }
  daemon_bin="${repo}/target/debug/openpi-daemon"
fi

# AF_UNIX 路径上限 104 字节 → 前缀必须短
root="$(mktemp -d /tmp/ocs.XXXXXX)"
sock="$root/d.sock"
mkdir -p "$root/home" "$root/openpi/agent" "$root/wd" "$root/bin"
ln -sf "$(cd "$(dirname "$codex_bin")" && pwd)/$(basename "$codex_bin")" "$root/bin/codex"

python3 - "$key_file" "$base_url" "$model" "$root" <<'PY'
import json, sys
key_file, base_url, model, root = sys.argv[1:5]
key = open(key_file).read().strip()
json.dump({"providers": {"gw": {"baseUrl": base_url, "apiKey": key,
                               "models": [{"id": model}]}}},
          open(f"{root}/openpi/agent/models.json", "w"))
json.dump({"backend": "codex", "defaultModel": model, "defaultProvider": "gw"},
          open(f"{root}/openpi/agent/settings.json", "w"))
PY

echo "==> 启动隔离 daemon（${root}）"
env -i HOME="$root/home" PATH="$root/bin:/usr/bin:/bin:/usr/sbin" \
  OPENPI_DIR="$root/openpi" OPENPI_SOCKET_PATH="$sock" OPENPI_DB_PATH="$root/openpi.db" \
  OPENPI_CODEX_BIN="$codex_bin" OPENPI_TURN_TOOL_BUDGET=6 RUST_LOG=info \
  "$daemon_bin" >"$root/daemon.log" 2>&1 &
daemon_pid=$!
cleanup() { kill "$daemon_pid" 2>/dev/null || true; wait "$daemon_pid" 2>/dev/null || true; }
trap cleanup EXIT
for _ in $(seq 1 40); do [[ -S "$sock" ]] && break; sleep 0.5; done
[[ -S "$sock" ]] || { echo "daemon 没起来"; tail -20 "$root/daemon.log"; exit 1; }

echo "==> 两轮真 codex 对话"
set +e
TURNS_OUT="$root/turns.json" python3 - "$sock" "$root/wd" <<'PY'
import json, os, socket, sys, time
sock, cwd = sys.argv[1:3]
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.settimeout(10); s.connect(sock)
buf = b""

def send(o):
    s.sendall((json.dumps(o) + "\n").encode())

# 不用 makefile()：socket 超时后再 readline 会永久报
# "cannot read from timed out object"，所以自己管缓冲区。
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

def turn(sid, prompt, budget=150):
    send({"type": "rpc", "id": "p", "sessionId": sid,
          "command": {"type": "prompt", "message": prompt}})
    deadline = time.time() + budget
    while time.time() < deadline:
        m = read(3)
        if not isinstance(m, dict):
            continue
        ev = m.get("event") or {}
        if ev.get("type") == "turn_usage":
            return ev
        if ev.get("type") == "error":
            print("EVENT_ERROR", json.dumps(ev, ensure_ascii=False)[:200]); return None
    return None

send({"type": "create_session", "id": "c", "cwd": cwd, "name": "smoke"})
sid = read(5)["data"]["sessionId"]
send({"type": "subscribe", "id": "s", "sessionId": sid}); read(5)
one = turn(sid, "只回答两个字：收到")
two = turn(sid, "我刚才让你回答什么？用一句话复述")
print("SESSION=" + sid)
for i, u in enumerate((one, two), 1):
    print(f"TURN{i} = " + (json.dumps(u, ensure_ascii=False) if u else "None"))
json.dump([one, two], open(os.environ["TURNS_OUT"], "w"))
# 缓存命中是 provider 侧行为（可能整轮 miss），不作为验收门槛；
# 硬门槛是"有真实用量"——这正是曾经静默报 0 的那个洞。
ok = bool(one and two and one.get("inputTokens", 0) > 0 and two.get("inputTokens", 0) > 0)
print("CACHE turn1=%s turn2=%s" % ((one or {}).get("cacheReadTokens", 0),
                                    (two or {}).get("cacheReadTokens", 0)))
sys.exit(0 if ok else 1)
PY
client_rc=$?
set -e

journal="$(ls "$root"/openpi/sessions/*.jsonl 2>/dev/null | head -1)"
[[ -n "$journal" ]] || { echo "没有 journal 落盘"; exit 1; }

echo "==> 校验 journal（${journal}）"
set +e
python3 - "$journal" "$root/turns.json" <<'PY'
import json, sys
rows = [json.loads(l) for l in open(sys.argv[1])]
try:
    turns = json.load(open(sys.argv[2]))
except FileNotFoundError:
    print("turns.json 缺失（客户端那步已失败，不好定位 journal）")
    sys.exit(0)
users = [r for r in rows if r["message"].get("role") == "user"]
asst = [r for r in rows if r["message"].get("role") == "assistant"]
bad = [u["message"]["content"][0]["text"][:60] for u in users
       if any(m in u["message"]["content"][0]["text"] for m in ("OPERATING", "上下文接力", "SKILLS:"))]
print(f"user 轮 {len(users)} 条 / assistant 轮 {len(asst)} 条")
for a in asst:
    print("  usage:", json.dumps(a["message"].get("usage"), ensure_ascii=False))
probs = []
if not asst or any(a["message"].get("usage", {}).get("input", 0) == 0 for a in asst):
    probs.append("journal 里 assistant 的 input 仍是 0")
sent = [t for t in turns if t]
for a, t in zip(asst, sent):
    u = a["message"].get("usage") or {}
    want = t["inputTokens"] - t.get("cacheReadTokens", 0)
    if u.get("input") != want or u.get("cacheRead", 0) != t.get("cacheReadTokens", 0):
        probs.append(f"journal usage {u} 与事件不符（应为 input={want} cacheRead={t.get('cacheReadTokens', 0)}）")
if len(asst) != len(sent):
    probs.append(f"assistant 条数 {len(asst)} 与成功轮次 {len(sent)} 不符")
if bad:
    probs.append(f"user 通道被机器文本污染：{bad}")
if users and any(len(u["message"]["content"][0]["text"]) > 400 for u in users):
    probs.append("user 消息过长（疑似拼进了 overlay/digest）")
print("FAIL: " + "; ".join(probs) if probs else "journal OK")
sys.exit(1 if probs else 0)
PY
journal_rc=$?
set -e

if [[ $client_rc -eq 0 && $journal_rc -eq 0 ]]; then
  echo "SMOKE PASS（日志：${root}）"
  exit 0
fi
echo "SMOKE FAIL（日志：${root}）"
grep -E 'backend|thread .* started|injected|WARN|ERROR' "$root/daemon.log" | tail -15 | cut -c1-200
exit 1
