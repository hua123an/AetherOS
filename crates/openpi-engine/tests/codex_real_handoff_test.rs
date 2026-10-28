//! Opt-in end-to-end check of the codex handoff against the **real** codex
//! app-server and a **real** OpenAI-compatible gateway.
//!
//! Unlike `codex_backend_ws_test` (scripted fake server, runs in CI), this test
//! answers the question the fake cannot: what does codex actually *persist* for
//! `thread/start.developerInstructions`? The digest must land as its own
//! developer message — if it were prepended to the prompt it would show up as
//! part of the user's message in the rollout, which is exactly the pollution
//! this fix is about.
//!
//! Ignored by default: needs the bundled `codex` binary and a live gateway.
//!
//! ```sh
//! OPENPI_REAL_API_KEY=$(cat ~/.openpi/gateway-key) \
//!   cargo test -p openpi-engine --test codex_real_handoff_test -- --ignored --nocapture
//! ```
//!
//! Overrides: `OPENPI_REAL_CODEX_BIN`, `OPENPI_REAL_BASE_URL`,
//! `OPENPI_REAL_MODEL`, `OPENPI_REAL_PROVIDER`.

use std::path::PathBuf;

use openpi_engine::backend::{BackendRun, BackendRuntime, SandboxLevel, TurnPolicy, TurnRequest};
use openpi_engine::config::{ModelConfig, PromptCacheMode};
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;

const EARLIER_USER_TURN: &str = "我们刚才在讨论把上下文接力改到开发者通道";
const EARLIER_ANSWER: &str = "好的，摘要会作为 developer instructions 注入，不再拼进用户消息。";
const THIS_TURN: &str = "那接着帮我确认一下结论";

fn env_or(name: &str, default: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| default.to_string())
}

/// Concatenated text of every `input_text`/`output_text` part in a rollout line.
fn message_text(payload: &serde_json::Value) -> String {
    payload["content"]
        .as_array()
        .map(|parts| {
            parts
                .iter()
                .filter_map(|p| p["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default()
}

fn walk_jsonl(root: &std::path::Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(root) else {
        return out;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            out.extend(walk_jsonl(&path));
        } else if path.extension().map(|e| e == "jsonl").unwrap_or(false) {
            out.push(path);
        }
    }
    out
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the bundled codex app-server and a live OpenAI-compatible gateway"]
async fn real_codex_keeps_the_handoff_off_the_user_message() {
    let codex_bin = env_or(
        "OPENPI_REAL_CODEX_BIN",
        "/Applications/OpenPI.app/Contents/Resources/openpi/bin/codex",
    );
    assert!(
        PathBuf::from(&codex_bin).exists(),
        "codex binary not found at {codex_bin}"
    );
    let api_key = std::env::var("OPENPI_REAL_API_KEY").expect(
        "OPENPI_REAL_API_KEY must carry the gateway credential, e.g. $(cat ~/.openpi/gateway-key)",
    );

    // Short /tmp prefix: AF_UNIX paths cap out at 104 bytes and CODEX_HOME is
    // appended to it.
    let dir = PathBuf::from(format!("/tmp/ocr-real-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::env::set_var("OPENPI_DIR", dir.join("openpi"));
    std::env::set_var("OPENPI_CODEX_BIN", &codex_bin);

    // The digest is built from the journal, so seed it with one realistic
    // exchange from "before the handoff".
    let journal_file = dir.join("openpi/sessions/real-handoff.jsonl");
    std::fs::create_dir_all(journal_file.parent().unwrap()).unwrap();
    std::fs::write(
        &journal_file,
        format!(
            "{}\n{}\n",
            serde_json::json!({
                "type": "message",
                "id": "u1",
                "message": { "role": "user", "content": [{ "type": "text", "text": EARLIER_USER_TURN }] }
            }),
            serde_json::json!({
                "type": "message",
                "id": "a1",
                "message": { "role": "assistant", "content": [{ "type": "text", "text": EARLIER_ANSWER }] }
            }),
        ),
    )
    .unwrap();

    let model = env_or("OPENPI_REAL_MODEL", "cline-pass/deepseek-v4.1-flash-1017");
    let provider = env_or("OPENPI_REAL_PROVIDER", "gateway");
    let (event_tx, _) = broadcast::channel(1024);
    let req = TurnRequest {
        session_id: "real-handoff".to_string(),
        cwd: dir.to_string_lossy().to_string(),
        prompt: THIS_TURN.to_string(),
        images: Vec::new(),
        provider,
        model: model.clone(),
        spec: Some(ModelConfig {
            id: model,
            name: None,
            provider: env_or("OPENPI_REAL_PROVIDER", "gateway"),
            base_url: env_or("OPENPI_REAL_BASE_URL", "http://127.0.0.1:8788/v1"),
            api_key,
            context_window: 128_000,
            max_tokens: 2048,
            reasoning: false,
            sampling_params_by_thinking_level: None,
            prompt_cache: PromptCacheMode::Auto,
        }),
        policy: TurnPolicy {
            sandbox: SandboxLevel::DangerFullAccess,
            max_tool_calls: 0,
            time_budget_secs: 0,
            skills_directive: None,
            persona_directive: None,
            personal_directive: None,
            digest_budget_chars: openpi_engine::backend::DEFAULT_DIGEST_BUDGET,
            mcp_servers: Vec::new(),
        },
        cancel: CancellationToken::new(),
        event_tx,
    };

    let runtime = BackendRuntime::new();
    let (_, run) = tokio::time::timeout(
        std::time::Duration::from_secs(240),
        runtime.run_turn_routed(&req, Some("codex")),
    )
    .await
    .expect("the real codex turn must settle")
    .expect("the real codex turn must not error");
    match run {
        BackendRun::Completed(report) => {
            eprintln!("codex answered: {}", report.text);
            // The real check behind `TurnUsage::absorb_codex_token_usage`: codex
            // reports accounting only through `thread/tokenUsage/updated`. If
            // that notification ever changes shape, this is what catches it —
            // every other test uses a fake peer and would keep passing.
            assert!(
                report.usage.input_tokens > 0,
                "codex reported no input tokens; the usage notification shape drifted: {:?}",
                report.usage
            );
            eprintln!("codex usage: {:?}", report.usage);
        }
        BackendRun::Unavailable(reason) => panic!("codex unavailable: {reason}"),
    }

    // What did codex persist? Walk every rollout it wrote under CODEX_HOME.
    // There are two developer messages by design: the thread/start override
    // (operating rules + handoff digest) and the per-turn injected overlay
    // (runtime facts). Neither belongs in the user's turn.
    let mut developers: Vec<String> = Vec::new();
    let mut users: Vec<String> = Vec::new();
    for path in walk_jsonl(&dir.join("openpi/backends/codex/sessions")) {
        for line in std::fs::read_to_string(&path).unwrap().lines() {
            let Ok(record) = serde_json::from_str::<serde_json::Value>(line) else {
                continue;
            };
            let payload = &record["payload"];
            if payload["type"] != "message" {
                continue;
            }
            match payload["role"].as_str().unwrap_or("") {
                "developer" => developers.push(message_text(payload)),
                "user" => users.push(message_text(payload)),
                _ => {}
            }
        }
    }
    assert!(!developers.is_empty(), "codex must persist developer messages");

    let digest_msg = developers
        .iter()
        .find(|text| text.contains("[OpenPI 上下文接力]"))
        .unwrap_or_else(|| {
            panic!(
                "the handoff digest must reach codex as developer instructions, saw {} developer messages: {:?}",
                developers.len(),
                developers.iter().map(|d| d.chars().take(80).collect::<String>()).collect::<Vec<_>>()
            )
        });
    assert!(
        digest_msg.contains(EARLIER_USER_TURN),
        "developer instructions must carry the earlier user turn:\n{digest_msg}"
    );
    assert!(
        digest_msg.contains("Answer the question that was asked, first."),
        "the developerInstructions override must not drop OPERATING_RULES"
    );
    assert!(
        developers
            .iter()
            .any(|text| text.contains("Runtime facts for this turn")),
        "runtime facts must ride their own developer message"
    );

    let user_turn = users
        .iter()
        .find(|text| text.contains(THIS_TURN))
        .unwrap_or_else(|| panic!("the user's turn must reach codex, saw: {users:?}"));
    assert!(
        !user_turn.contains("上下文接力"),
        "the digest must never ride inside the user's message:\n{user_turn}"
    );
    assert_eq!(
        user_turn.trim(),
        THIS_TURN,
        "the user's message must be exactly what they typed"
    );
    eprintln!("user message codex persisted:\n{user_turn}");
}
