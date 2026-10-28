//! End-to-end check of the codex adapter against a scripted "fake codex
//! app-server" (no model, no network, deterministic).
//!
//! The bundled `codex app-server --listen unix://…` speaks JSON-RPC inside
//! WebSocket Text frames after an HTTP upgrade — NOT newline-delimited lines
//! over the raw socket. This test pins that contract plus the unified
//! abstraction planes:
//!
//! * L1 model plane  — `config.toml` generated from the ModelSpec, credential
//!   only via env (`OPENPI_CODEX_API_KEY`), file never contains the key.
//! * L3 policy plane — sandbox level, tool/time budgets enforced mid-turn.
//! * skills          — the same directive native injects reaches the backend.

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

use openpi_engine::backend::{
    BackendKind, BackendRun, BackendRuntime, McpServerSpec, SandboxLevel, TurnPolicy, TurnRequest,
};
use openpi_engine::config::{ModelConfig, PromptCacheMode};
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;

fn sandbox(tag: &str) -> PathBuf {
    // AF_UNIX paths are capped at 104 bytes on macOS; the default temp_dir
    // (/var/folders/…) blows that budget once CODEX_HOME is appended. The real
    // runtime uses ~/.openpi/backends/codex (~46 bytes), so the test mirrors
    // that with a short /tmp prefix.
    let dir = PathBuf::from(format!("/tmp/ocx-{}-{}", tag, std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// Minimal codex app-server peer. Behaviour is driven by the prompt text:
/// `ABORT_ME` settles only after `turn/interrupt`, `TOOL_BREAK` emits two tool
/// items then waits for the client's tool-budget interrupt, `SKILLS:` echoes
/// `skills-ok` so the test can assert the skills directive reached the model.
const FAKE_CODEX: &str = r#"#!/usr/bin/env python3
import sys, os, socket, json, hashlib, base64, struct

def arg_value(name):
    for i, a in enumerate(sys.argv):
        if a == name:
            return sys.argv[i + 1]
    return None

listen = arg_value("--listen") or ""
path = listen[7:] if listen.startswith("unix://") else listen
if os.path.exists(path):
    os.remove(path)

srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
srv.bind(path)
srv.listen(4)

THREAD = "th-fake"
GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

def serve(conn):
    rbuf = bytearray()

    def fill():
        chunk = conn.recv(4096)
        if not chunk:
            return False
        rbuf.extend(chunk)
        return True

    while b"\r\n\r\n" not in rbuf:
        if not fill():
            return
    head, _, rest = bytes(rbuf).partition(b"\r\n\r\n")
    rbuf = bytearray(rest)
    key = ""
    for line in head.decode("latin1").split("\r\n"):
        if line.lower().startswith("sec-websocket-key:"):
            key = line.split(":", 1)[1].strip()
    accept = base64.b64encode(hashlib.sha1((key + GUID).encode()).digest()).decode()
    conn.sendall((
        "HTTP/1.1 101 Switching Protocols\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        "Sec-WebSocket-Accept: " + accept + "\r\n\r\n"
    ).encode())

    def send_text(payload):
        data = payload.encode()
        header = bytes([0x81])
        n = len(data)
        if n < 126:
            header += bytes([n])
        elif n < 65536:
            header += bytes([126]) + struct.pack(">H", n)
        else:
            header += bytes([127]) + struct.pack(">Q", n)
        conn.sendall(header + data)

    def read_exact(n):
        while len(rbuf) < n:
            if not fill():
                return None
        out = bytes(rbuf[:n])
        del rbuf[:n]
        return out

    def read_frame():
        hdr = read_exact(2)
        if hdr is None:
            return None
        opcode = hdr[0] & 0x0F
        masked = hdr[1] & 0x80
        n = hdr[1] & 0x7F
        if n == 126:
            ext = read_exact(2)
            if ext is None:
                return None
            n = struct.unpack(">H", ext)[0]
        elif n == 127:
            ext = read_exact(8)
            if ext is None:
                return None
            n = struct.unpack(">Q", ext)[0]
        mask = b""
        if masked:
            mask = read_exact(4)
            if mask is None:
                return None
        payload = read_exact(n)
        if payload is None:
            return None
        if masked:
            payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        return opcode, payload

    def reply(rid, result):
        send_text(json.dumps({"id": rid, "result": result}))

    # Every thread/start and turn/start is recorded so the test can assert
    # *which channel* the handoff digest travelled on (developer instructions
    # vs the user's own message).
    LOG = os.environ.get("FAKE_CODEX_LOG")

    def log_event(kind, data):
        if not LOG:
            return
        try:
            with open(LOG, "a") as fh:
                fh.write(json.dumps({"kind": kind, "data": data}) + "\n")
        except Exception:
            pass

    def notify(method, params):
        send_text(json.dumps({"method": method, "params": params}))

    def wait_interrupt_then_complete():
        # Settle only when the client interrupts (protocol: interrupt request
        # answered, then a turn/completed marked interrupted).
        while True:
            inner = read_frame()
            if inner is None:
                sys.exit(0)
            if inner[0] != 0x1:
                continue
            im = json.loads(inner[1])
            if im.get("method") == "turn/interrupt":
                reply(im.get("id"), {})
                notify("turn/completed", {
                    "threadId": THREAD,
                    "turn": {"id": "turn-1", "status": "interrupted", "items": []},
                })
                return

    while True:
        frame = read_frame()
        if frame is None:
            return
        opcode, payload = frame
        if opcode == 0x8:
            return
        if opcode == 0x9:
            send_text(bytes([0x8A]) + bytes([len(payload)]) + payload)
            continue
        if opcode != 0x1:
            continue
        try:
            msg = json.loads(payload)
        except Exception:
            continue
        method = msg.get("method")
        rid = msg.get("id")
        if method == "initialize":
            reply(rid, {})
        elif method == "thread/start":
            log_event("thread/start", msg.get("params") or {})
            reply(rid, {"thread": {"id": THREAD}})
        elif method == "thread/resume":
            # An empty `preview` means the thread exists but lost its history
            # (pruned rollout / rebuilt store) — the adapter must not trust it.
            tid = (msg.get("params") or {}).get("threadId", THREAD)
            log_event("thread/resume", {"threadId": tid})
            reply(rid, {"thread": {"id": tid, "preview": ""}})
        elif method == "thread/inject_items":
            # A developer-channel message the adapter injects before the turn
            # (runtime facts, persona, skills) instead of prepending it to the
            # user's text.
            params = msg.get("params") or {}
            items = params.get("items") or []
            texts = []
            for item in items:
                if not isinstance(item, dict):
                    continue
                for part in item.get("content") or []:
                    if isinstance(part, dict):
                        texts.append(part.get("text", ""))
            log_event("thread/inject_items", {
                "threadId": params.get("threadId"),
                "role": items[0].get("role") if items else None,
                "text": "\n".join(texts),
            })
            reply(rid, {})
        elif method == "turn/start":
            parts = (msg.get("params") or {}).get("input", [])
            prompt = "".join(
                p.get("text", "") for p in parts if isinstance(p, dict)
            )
            log_event("turn/start", {"text": prompt})
            reply(rid, {"turn": {"id": "turn-1"}})
            notify("turn/started", {"threadId": THREAD, "turn": {"id": "turn-1"}})
            if "ABORT_ME" in prompt:
                wait_interrupt_then_complete()
            elif "TOOL_BREAK" in prompt:
                notify("item/started", {"threadId": THREAD,
                                        "item": {"id": "c1", "type": "commandExecution",
                                                 "command": "echo 1"}})
                notify("item/started", {"threadId": THREAD,
                                        "item": {"id": "c2", "type": "commandExecution",
                                                 "command": "echo 2"}})
                wait_interrupt_then_complete()
            elif "SKILLS:" in prompt:
                notify("item/agentMessage/delta", {"threadId": THREAD, "delta": "skills-ok"})
                # codex sends accounting out-of-band; `turn/completed`'s turn
                # object has no usage field at all.
                notify("thread/tokenUsage/updated", {
                    "threadId": THREAD,
                    "turnId": "turn-1",
                    "tokenUsage": {
                        "total": {"totalTokens": 1230, "inputTokens": 1200,
                                  "cachedInputTokens": 200, "outputTokens": 30,
                                  "reasoningOutputTokens": 0},
                        "last": {"totalTokens": 1230, "inputTokens": 1200,
                                 "cachedInputTokens": 200, "outputTokens": 30,
                                 "reasoningOutputTokens": 0},
                    },
                })
                notify("turn/completed", {
                    "threadId": THREAD,
                    "turn": {
                        "id": "turn-1",
                        "status": "completed",
                        "items": [{"type": "agentMessage", "text": "skills-ok"}],
                    },
                })
            else:
                notify("item/agentMessage/delta", {"threadId": THREAD, "delta": "hi "})
                send_text(json.dumps({
                    "id": 900,
                    "method": "execCommandApproval",
                    "params": {"threadId": THREAD, "callId": "c1"},
                }))
                while True:
                    inner = read_frame()
                    if inner is None:
                        sys.exit(0)
                    if inner[0] != 0x1:
                        continue
                    im = json.loads(inner[1])
                    if im.get("id") == 900:
                        assert im.get("result", {}).get("decision") == "approved", im
                        break
                notify("item/agentMessage/delta", {"threadId": THREAD, "delta": "there"})
                notify("turn/completed", {
                    "threadId": THREAD,
                    "turn": {
                        "id": "turn-1",
                        "status": "completed",
                        "items": [{"type": "agentMessage", "text": "hi there"}],
                    },
                })
        # anything else (notifications like `initialized`) is ignored

while True:
    conn, _ = srv.accept()
    try:
        serve(conn)
    except Exception:
        pass
"#;

fn install_fake_codex(dir: &Path) -> PathBuf {
    let path = dir.join("codex");
    std::fs::write(&path, FAKE_CODEX).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}

fn test_spec() -> ModelConfig {
    ModelConfig {
        id: "gemini-3.8-flash-high".into(),
        name: None,
        provider: "selfhosted".into(),
        base_url: "https://relay.example.test/v1".into(),
        api_key: "sk-secret-do-not-leak".into(),
        context_window: 1_000_000,
        max_tokens: 8192,
        reasoning: true,
        sampling_params_by_thinking_level: None,
        prompt_cache: PromptCacheMode::Auto,
    }
}

fn make_request(session_id: &str, prompt: &str, policy: TurnPolicy) -> TurnRequest {
    let (event_tx, _) = broadcast::channel(1024);
    TurnRequest {
        session_id: session_id.to_string(),
        cwd: "/tmp".to_string(),
        prompt: prompt.to_string(),
        images: Vec::new(),
        provider: "selfhosted".to_string(),
        model: "gemini-3.8-flash-high".to_string(),
        spec: Some(test_spec()),
        policy,
        cancel: CancellationToken::new(),
        event_tx,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn codex_backend_speaks_websocket_and_honours_policy_planes() {
    let dir = sandbox("e2e");
    let codex_bin = install_fake_codex(&dir);
    std::env::set_var("OPENPI_DIR", dir.join("openpi"));
    std::env::set_var("OPENPI_CODEX_BIN", &codex_bin);
    // Records every thread/start + turn/start so the handoff test can prove
    // which channel the digest travelled on.
    let rpc_log = dir.join("rpc-log.jsonl");
    std::env::set_var("FAKE_CODEX_LOG", &rpc_log);

    let runtime = BackendRuntime::new();

    // --- L1 + skills + MCP: config.toml wired, directive reaches the model --
    let policy = TurnPolicy {
        sandbox: SandboxLevel::DangerFullAccess,
        max_tool_calls: 0,
        time_budget_secs: 0,
        skills_directive: Some("SKILLS: use the foo skill".to_string()),
        persona_directive: None,
        personal_directive: None,
        digest_budget_chars: openpi_engine::backend::DEFAULT_DIGEST_BUDGET,
        mcp_servers: vec![McpServerSpec {
            name: "foo".into(),
            command: "/usr/bin/foo-mcp".into(),
            args: vec!["serve".into()],
            env: Default::default(),
        }],
    };
    // L4 routing plane: routing.json overrides the configured backend. The
    // request is configured for "pi" — only the rule can route it to codex.
    std::fs::create_dir_all(dir.join("openpi")).unwrap();
    std::fs::write(
        dir.join("openpi/routing.json"),
        r#"{"rules": [{"backend": "codex", "promptContains": ["SKILLS:"]}]}"#,
    )
    .unwrap();
    let req = make_request("codex-ws-skills", "SKILLS: say hi", policy.clone());
    let (used_kind, run) = tokio::time::timeout(
        std::time::Duration::from_secs(30),
        runtime.run_turn_routed(&req, Some("pi")),
    )
    .await
    .expect("skills turn must finish well within the RPC budget")
    .expect("run_turn should not error on the happy path");
    assert_eq!(used_kind, BackendKind::Codex, "routing.json must win");
    match run {
        BackendRun::Completed(report) => {
            assert_eq!(report.text, "skills-ok");
            assert!(!report.aborted);
            // Usage must come from `thread/tokenUsage/updated`: absorbing the
            // `turn/completed` turn object alone reports 0/0/0/0 for every
            // codex turn, because that object has no usage field.
            assert_eq!(
                (
                    report.usage.input_tokens,
                    report.usage.output_tokens,
                    report.usage.cache_read_tokens
                ),
                (1200, 30, 200),
                "codex usage must survive the trip: {:?}",
                report.usage
            );
        }
        BackendRun::Unavailable(reason) => {
            panic!("expected Completed, backend unavailable: {reason}")
        }
    }

    // The journal is the authoritative context and the usage panel's source, so
    // a zeroed entry would hide codex turns from cost accounting even when
    // `TurnReport` looked right.
    let journal_path = dir.join("openpi/sessions/codex-ws-skills.jsonl");
    let journal = std::fs::read_to_string(&journal_path)
        .unwrap_or_else(|err| panic!("journal missing at {}: {err}", journal_path.display()));
    let assistant = journal
        .lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .rfind(|entry| entry["message"]["role"] == "assistant")
        .expect("the skills turn must be journaled");
    let usage = &assistant["message"]["usage"];
    assert_eq!(
        (
            usage["input"].as_u64(),
            usage["output"].as_u64(),
            usage["cacheRead"].as_u64(),
        ),
        // 1200 total input minus the 200 cached, so the panel's hit-rate is
        // not double-counted.
        (Some(1000), Some(30), Some(200)),
        "codex journal usage: {usage}"
    );

    // --- B1 blind spot: a *backend switch* must carry rules AND digest -------
    // `developerInstructions` is only set on `thread/start`, and that path is
    // only taken when the session has no codex thread yet — i.e. exactly when a
    // user switches to codex mid-conversation. Testing only the first turn of a
    // fresh session (no digest) leaves this branch uncovered, which is how the
    // rules silently got lost before.
    // Seed history the way production does: the daemon journals the user turn
    // and the backend journals the answer. A journal with only an assistant
    // message has no user instruction to hand over, and `build_digest`
    // deliberately returns `None` then.
    let sessions = dir.join("openpi/sessions");
    std::fs::copy(
        sessions.join("codex-ws-skills.jsonl"),
        sessions.join("codex-ws-handoff.jsonl"),
    )
    .expect("seed a journal that already has history");
    {
        let mut journal = openpi_engine::session_journal::SessionJournal::open("codex-ws-handoff");
        journal
            .append_user_message("请把索引改成增量更新")
            .expect("seed the user turn");
        journal
            .append_assistant_message(
                "已完成增量索引改造",
                "",
                &[],
                "openpi",
                "m",
                10,
                5,
                0,
                0,
                "stop",
            )
            .expect("seed the answer");
    }
    let req = make_request("codex-ws-handoff", "接着刚才的继续说", policy);
    let (_, run) = tokio::time::timeout(
        std::time::Duration::from_secs(30),
        runtime.run_turn_routed(&req, Some("codex")),
    )
    .await
    .expect("the handoff turn must settle")
    .expect("the handoff turn must not error");
    assert!(matches!(run, BackendRun::Completed(_)));

    let handoff_log = std::fs::read_to_string(&rpc_log).unwrap();
    let handoff = handoff_log
        .lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .filter(|event| event["kind"] == "thread/start")
        .filter_map(|event| {
            event["data"]["developerInstructions"]
                .as_str()
                .map(str::to_string)
        })
        .rfind(|text| text.contains("上下文接力"))
        .expect("a handoff thread/start must carry developerInstructions");
    assert!(
        handoff.contains("Answer the question that was asked"),
        "the operating rules must ride along: {handoff}"
    );
    assert!(
        handoff.contains("请把索引改成增量更新"),
        "the digest must carry the previous turn's user intent: {handoff}"
    );

    let config_path = dir.join("openpi/backends/codex/config.toml");
    let config = std::fs::read_to_string(&config_path).expect("config.toml must exist");
    assert!(config.contains("model = \"gemini-3.8-flash-high\""), "model wired: {config}");
    assert!(config.contains("model_provider = \"openpi\""));
    assert!(config.contains("base_url = \"https://relay.example.test/v1\""));
    assert!(config.contains("env_key = \"OPENPI_CODEX_API_KEY\""));
    // codex 0.160 dropped `wire_api = "chat"`; the provider must speak the
    // Responses API (codex discussion #7782).
    assert!(config.contains("wire_api = \"responses\""));
    // 操作守则必须进 config.toml 的 developer_instructions：没有它模型会把
    // 「现在用哪个底座」当成代码考古题（真机实测跑了 40 次工具调用）。
    assert!(
        config.contains("developer_instructions = "),
        "operating rules must be injected as developer instructions: {config}"
    );
    assert!(config.contains("Answer the question that was asked, first."));
    assert!(config.contains("[mcp_servers.foo]"), "mcp server materialised: {config}");
    assert!(config.contains("command = \"/usr/bin/foo-mcp\""));
    assert!(
        !config.contains("sk-secret-do-not-leak"),
        "the credential must never be written to config.toml"
    );
    let mode = std::fs::metadata(&config_path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600, "config.toml must be 0600");

    // --- L2 context plane: the journal survives a full cache wipe ---------
    // Demoting pi/codex session stores to disposable caches means the journal
    // alone must still reconstruct the conversation.
    let codex_home = dir.join("openpi/backends/codex");
    let session_journal = openpi_engine::session_journal::SessionJournal::open("codex-ws-skills");
    let before = session_journal.replay();
    assert!(
        before.usage.assistant_messages >= 1,
        "journal must hold the codex turn"
    );
    let before = before.messages.len();
    std::fs::remove_dir_all(&codex_home).unwrap();
    let after = session_journal.replay();
    assert_eq!(after.messages.len(), before, "cache wipe must not lose context");
    assert!(after.usage.assistant_messages >= 1);

    // The caller (agent_loop) is what records the user's own turn — this test
    // drives the backend directly, so rewrite the journal with one realistic
    // user turn + answer for the digest to carry.
    let journal_file = dir.join("openpi/sessions/codex-ws-skills.jsonl");
    std::fs::create_dir_all(journal_file.parent().unwrap()).unwrap();
    std::fs::write(
        &journal_file,
        concat!(
            r#"{"type":"message","id":"u1","message":{"role":"user","content":[{"type":"text","text":"SKILLS: say hi"}]}}"#,
            "\n",
            r#"{"type":"message","id":"a1","message":{"role":"assistant","content":[{"type":"text","text":"skills-ok"}]}}"#,
            "\n",
        ),
    )
    .unwrap();

    // --- L4 handoff: the digest rides the developer channel ------------------
    // The codex store was just wiped, so this turn must start a fresh thread and
    // hand the conversation over. The digest has to arrive as *developer
    // instructions*: prepending it to the prompt made the user's own message
    // read as if they had typed a wall of machine text themselves.
    let mark = std::fs::read_to_string(&rpc_log)
        .map(|log| log.lines().count())
        .unwrap_or(0);
    let handoff_policy = TurnPolicy {
        sandbox: SandboxLevel::DangerFullAccess,
        max_tool_calls: 0,
        time_budget_secs: 0,
        skills_directive: None,
        persona_directive: None,
        personal_directive: None,
        digest_budget_chars: openpi_engine::backend::DEFAULT_DIGEST_BUDGET,
        mcp_servers: Vec::new(),
    };
    let handoff = make_request("codex-ws-skills", "接着刚才的继续说", handoff_policy);
    let (_, run) = tokio::time::timeout(
        std::time::Duration::from_secs(30),
        runtime.run_turn_routed(&handoff, Some("codex")),
    )
    .await
    .expect("handoff turn must settle")
    .expect("handoff turn must not error");
    assert!(matches!(run, BackendRun::Completed(_)));

    let log = std::fs::read_to_string(&rpc_log).expect("fake codex must log its RPCs");
    let mut developer: Option<String> = None;
    let mut handoff_turn: Option<String> = None;
    let mut overlay: Option<String> = None;
    for line in log.lines().skip(mark) {
        let event: serde_json::Value = serde_json::from_str(line).unwrap();
        let data = &event["data"];
        match event["kind"].as_str().unwrap_or("") {
            "thread/start" => {
                if let Some(text) = data["developerInstructions"].as_str() {
                    developer = Some(text.to_string());
                }
            }
            // Runtime facts / persona / skills must reach codex as an injected
            // developer message, not as text glued onto the user's turn.
            "thread/inject_items" => {
                assert_eq!(
                    data["role"].as_str(),
                    Some("developer"),
                    "the overlay must be injected as a developer message"
                );
                overlay = data["text"].as_str().map(str::to_string);
            }
            "turn/start" => {
                let text = data["text"].as_str().unwrap_or("");
                if text.contains("接着刚才的继续说") {
                    handoff_turn = Some(text.to_string());
                }
            }
            _ => {}
        }
    }
    let developer =
        developer.expect("a fresh thread must carry the handoff on developerInstructions");
    assert!(
        developer.contains("[OpenPI 上下文接力]"),
        "the digest must travel as developer instructions: {developer}"
    );
    assert!(
        developer.contains("SKILLS: say hi"),
        "the user's earlier instruction must survive the handoff: {developer}"
    );
    assert!(
        developer.contains("Answer the question that was asked, first."),
        "the override must not drop the operating rules: {developer}"
    );
    let handoff_turn = handoff_turn.expect("the handoff turn must reach the backend");
    assert!(
        !handoff_turn.contains("上下文接力"),
        "the digest must never ride inside the user's message: {handoff_turn}"
    );
    assert!(
        !handoff_turn.contains("Runtime facts"),
        "runtime facts belong on the developer channel: {handoff_turn}"
    );
    assert_eq!(
        handoff_turn.trim(),
        "接着刚才的继续说",
        "the user's message must be exactly what they typed"
    );
    let overlay = overlay.expect("runtime facts must be injected before the turn");
    assert!(
        overlay.contains("Runtime facts for this turn"),
        "the overlay must carry the runtime facts: {overlay}"
    );

    // --- L3 policy: tool budget interrupts a runaway turn -------------------
    let policy = TurnPolicy {
        sandbox: SandboxLevel::DangerFullAccess,
        max_tool_calls: 1,
        time_budget_secs: 0,
        skills_directive: None,
        persona_directive: None,
        personal_directive: None,
        digest_budget_chars: openpi_engine::backend::DEFAULT_DIGEST_BUDGET,
        mcp_servers: Vec::new(),
    };
    let req = make_request("codex-ws-budget", "TOOL_BREAK", policy);
    let (used_kind, run) = tokio::time::timeout(
        std::time::Duration::from_secs(30),
        runtime.run_turn_routed(&req, Some("codex")),
    )
    .await
    .expect("budget turn must settle")
    .expect("run_turn should not error on the budget path");
    assert_eq!(used_kind, BackendKind::Codex);
    match run {
        BackendRun::Completed(report) => {
            assert!(report.aborted, "turn must be marked aborted");
            assert!(
                report.text.contains("[OpenPI Guard: tool budget of 1 reached]"),
                "guard note must surface: {}",
                report.text
            );
        }
        BackendRun::Unavailable(reason) => {
            panic!("expected Completed, backend unavailable: {reason}")
        }
    }

    // --- B1: one developer channel, written in a fixed order -----------------
    // codex has exactly three writes on this channel, and each one has broken
    // something at some point:
    //   1. `thread/start.developerInstructions` — operating rules (+ digest).
    //   2. `thread/inject_items` — this turn's runtime facts / persona / skills.
    //   3. `turn/start` — the user's own text and nothing else.
    // 1 must precede 2 (the thread has to exist), 2 must be admitted before 3
    // (the injected message belongs to the turn that follows it), and the rules
    // must arrive on 1 even when there is no digest to hand over — otherwise
    // which writer supplies them depends on the code path.
    let mark = std::fs::read_to_string(&rpc_log)
        .map(|log| log.lines().count())
        .unwrap_or(0);
    let fresh_policy = TurnPolicy {
        sandbox: SandboxLevel::DangerFullAccess,
        max_tool_calls: 0,
        time_budget_secs: 0,
        skills_directive: Some("SKILLS: fresh thread".to_string()),
        persona_directive: Some("PERSONA: be brief".to_string()),
        personal_directive: None,
        digest_budget_chars: openpi_engine::backend::DEFAULT_DIGEST_BUDGET,
        mcp_servers: Vec::new(),
    };
    // No journal exists for this session, so `context_digest` has nothing to
    // hand over: this is the plain "fresh thread" path.
    let fresh = make_request(
        "codex-ws-fresh-devchannel",
        "SKILLS: fresh thread",
        fresh_policy,
    );
    let (used_kind, run) = tokio::time::timeout(
        std::time::Duration::from_secs(30),
        runtime.run_turn_routed(&fresh, Some("codex")),
    )
    .await
    .expect("the fresh-thread turn must settle")
    .expect("the fresh-thread turn must not error");
    assert_eq!(used_kind, BackendKind::Codex, "a fresh thread must still run");
    assert!(matches!(run, BackendRun::Completed(_)));

    let log = std::fs::read_to_string(&rpc_log).unwrap();
    let events: Vec<serde_json::Value> = log
        .lines()
        .skip(mark)
        .filter_map(|line| serde_json::from_str(line).ok())
        .collect();
    let kinds: Vec<&str> = events
        .iter()
        .filter_map(|event| event["kind"].as_str())
        .collect();
    assert_eq!(
        kinds,
        ["thread/start", "thread/inject_items", "turn/start"],
        "the developer channel must be written in exactly this order: \
         thread/start (rules, +digest) → thread/inject_items (this turn's overlay) → \
         turn/start (the user's text)"
    );

    let fresh_rules = events
        .iter()
        .find(|event| event["kind"] == "thread/start")
        .and_then(|event| event["data"]["developerInstructions"].as_str())
        .expect("a fresh thread must still send developerInstructions");
    assert!(
        fresh_rules.contains("Answer the question that was asked, first."),
        "a thread with no digest must still carry OPERATING_RULES on the developer \
         channel — leaning on config.toml here is the second writer this test exists to \
         prevent: {fresh_rules}"
    );
    assert!(
        !fresh_rules.contains("[OpenPI 上下文接力]"),
        "a fresh thread has nothing to hand over: {fresh_rules}"
    );
    assert!(
        !fresh_rules.contains("PERSONA: be brief"),
        "per-turn prose must not be frozen into the thread-level payload: {fresh_rules}"
    );

    let injected = events
        .iter()
        .find(|event| event["kind"] == "thread/inject_items")
        .expect("the per-turn overlay must be injected before the turn");
    assert_eq!(
        injected["data"]["role"].as_str(),
        Some("developer"),
        "the overlay must ride the developer channel, not the user's message"
    );
    let overlay_text = injected["data"]["text"].as_str().unwrap_or("");
    assert!(
        overlay_text.contains("Runtime facts for this turn"),
        "the overlay must carry the runtime facts: {overlay_text}"
    );
    assert!(
        overlay_text.contains("PERSONA: be brief"),
        "the persona belongs to the per-turn channel: {overlay_text}"
    );

    let fresh_turn = events
        .iter()
        .find(|event| event["kind"] == "turn/start")
        .and_then(|event| event["data"]["text"].as_str())
        .unwrap_or("");
    assert_eq!(
        fresh_turn.trim(),
        "SKILLS: fresh thread",
        "the user's message must be exactly what they typed"
    );

    // --- Sweep: no user turn in the whole run carries machine text -----------
    // The overlay rides `thread/inject_items` and the digest rides
    // `developerInstructions`; neither may ever show up inside a turn's input,
    // because that is what makes a transcript read as if the user typed it.
    let log = std::fs::read_to_string(&rpc_log).unwrap();
    let mut turns = 0;
    for line in log.lines() {
        let event: serde_json::Value = serde_json::from_str(line).unwrap();
        if event["kind"] != "turn/start" {
            continue;
        }
        turns += 1;
        let text = event["data"]["text"].as_str().unwrap_or("");
        for leak in [
            "Runtime facts",
            "上下文接力",
            "Answer the question that was asked",
            "SKILLS: use the foo skill",
        ] {
            assert!(
                !text.contains(leak),
                "{leak:?} leaked into a user turn: {text}"
            );
        }
    }
    assert!(turns >= 3, "expected at least three turns, saw {turns}");
}

