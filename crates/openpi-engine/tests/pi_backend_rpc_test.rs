//! End-to-end check of the pi adapter's RPC handling against a scripted
//! "fake pi" (no model, no network, deterministic).
//!
//! Lives in its own integration-test binary because it mutates process-global
//! env (`OPENPI_PI_BIN`, `OPENPI_DIR`); a single test keeps that from racing
//! other tests.

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

use openpi_engine::backend::{BackendKind, BackendRun, BackendRuntime, TurnRequest};
use serde_json::Value;
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;

fn sandbox(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "openpi-pi-backend-{}-{}",
        tag,
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// Minimal pi RPC peer. Behaviour is driven by the prompt text:
/// `ABORT_ME` waits for `abort` instead of finishing the turn.
const FAKE_PI: &str = r#"#!/usr/bin/env python3
import json
import sys


def out(payload):
    sys.stdout.write(json.dumps(payload) + "\n")
    sys.stdout.flush()


for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    try:
        cmd = json.loads(raw)
    except Exception:
        continue
    kind = cmd.get("type")
    rid = cmd.get("id")
    if kind == "get_state":
        out({"id": rid, "type": "response", "command": "get_state", "success": True,
             "data": {"sessionFile": "/tmp/fake-pi-session.jsonl", "sessionId": "fake",
                      "messageCount": 1, "isStreaming": False}})
    elif kind == "set_model":
        out({"id": rid, "type": "response", "command": "set_model", "success": True,
             "data": {"id": cmd.get("modelId", "model")}})
    elif kind == "switch_session":
        out({"id": rid, "type": "response", "command": "switch_session", "success": True,
             "data": {}})
    elif kind == "abort":
        out({"id": rid, "type": "response", "command": "abort", "success": True})
        out({"type": "agent_end", "messages": [], "willRetry": False})
        out({"type": "agent_settled", "aborted": True})
    elif kind == "prompt":
        message = cmd.get("message", "")
        out({"id": rid, "type": "response", "command": "prompt", "success": True,
             "data": {"disposition": "started"}})
        if "ABORT_ME" in message:
            continue
        out({"type": "turn_start"})
        out({"type": "message_start", "message": {"role": "assistant", "content": []}})
        out({"type": "message_update",
             "assistantMessageEvent": {"type": "text_delta", "delta": "hi "}})
        out({"type": "message_update",
             "assistantMessageEvent": {"type": "text_delta", "delta": "there"}})
        out({"type": "tool_execution_start", "toolCallId": "c1", "toolName": "bash",
             "args": {"command": "echo 1"}})
        out({"type": "tool_execution_end", "toolCallId": "c1", "toolName": "bash",
             "result": {"content": [{"type": "text", "text": "1"}]}, "isError": False})
        out({"type": "message_end", "message": {
            "role": "assistant",
            "content": [{"type": "thinking", "thinking": "plan"},
                        {"type": "text", "text": "hi there"}],
            "usage": {"input": 11, "output": 3, "cacheRead": 2, "cacheWrite": 0},
            "stopReason": "stop"}})
        out({"type": "turn_end", "message": {"role": "assistant", "content": []},
             "toolResults": []})
        out({"type": "agent_end", "messages": [], "willRetry": False})
        out({"type": "agent_settled", "aborted": False})
"#;

fn install_fake_pi(dir: &Path) -> PathBuf {
    let path = dir.join("pi");
    std::fs::write(&path, FAKE_PI).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}

fn journal_entries(session_id: &str) -> Vec<Value> {
    let path = openpi_engine::config::sessions_dir().join(format!("{session_id}.jsonl"));
    std::fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn pi_backend_streams_events_journals_and_honours_abort() {
    let dir = sandbox("e2e");
    let pi_bin = install_fake_pi(&dir);
    // A fresh OPENPI_DIR keeps the journal, session bindings and backend homes
    // out of the developer's real data.
    std::env::set_var("OPENPI_DIR", dir.join("openpi"));
    std::env::set_var("OPENPI_PI_BIN", &pi_bin);

    let runtime = BackendRuntime::new();

    // --- happy path -------------------------------------------------------
    let (tx, mut rx) = broadcast::channel::<(String, Value)>(1024);
    let session_id = "pi-backend-e2e";
    let request = TurnRequest {
        session_id: session_id.to_string(),
        cwd: dir.to_string_lossy().to_string(),
        prompt: "list the directory".to_string(),
        images: Vec::new(),
        provider: "gateway".to_string(),
        model: "test-model".to_string(),
        spec: None,
        policy: Default::default(),
        cancel: CancellationToken::new(),
        event_tx: tx.clone(),
    };

    let run = runtime.run_turn(BackendKind::Pi, &request).await.unwrap();
    let report = match run {
        BackendRun::Completed(report) => report,
        BackendRun::Unavailable(reason) => panic!("pi backend was unavailable: {reason}"),
    };
    assert_eq!(report.text, "hi there");
    assert!(!report.aborted);

    let mut deltas = String::new();
    let mut tool_starts = 0;
    let mut saw_turn_start = false;
    while let Ok((sid, event)) = rx.try_recv() {
        assert_eq!(sid, session_id);
        match event.get("type").and_then(Value::as_str) {
            Some("message_update") => {
                let inner = &event["assistantMessageEvent"];
                if inner.get("type").and_then(Value::as_str) == Some("text_delta") {
                    deltas.push_str(inner.get("delta").and_then(Value::as_str).unwrap_or(""));
                }
            }
            Some("tool_execution_start") => tool_starts += 1,
            // pi's own turn markers must not leak: OpenPI synthesises them.
            Some("turn_start") => saw_turn_start = true,
            _ => {}
        }
    }
    assert_eq!(deltas, "hi there");
    assert_eq!(tool_starts, 1);
    assert!(!saw_turn_start, "pi turn_start must not be forwarded");

    // Journal: one assistant message with text+thinking, one tool result.
    let entries = journal_entries(session_id);
    let assistant = entries
        .iter()
        .find(|e| e["message"]["role"] == "assistant")
        .expect("assistant message journalled");
    let content = assistant["message"]["content"].as_array().unwrap();
    assert!(content
        .iter()
        .any(|c| c["type"] == "text" && c["text"] == "hi there"));
    assert!(content.iter().any(|c| c["type"] == "thinking"));
    assert_eq!(assistant["message"]["usage"]["cacheRead"], 2);
    let tool_entry = entries
        .iter()
        .find(|e| e["message"]["role"] == "toolResult")
        .expect("tool result journalled");
    assert_eq!(tool_entry["message"]["toolCallId"], "c1");
    assert_eq!(tool_entry["message"]["toolName"], "bash");

    // --- abort path -------------------------------------------------------
    let (tx2, _rx2) = broadcast::channel::<(String, Value)>(1024);
    let cancel = CancellationToken::new();
    let abort_session = "pi-backend-abort";
    let abort_request = TurnRequest {
        session_id: abort_session.to_string(),
        cwd: dir.to_string_lossy().to_string(),
        prompt: "ABORT_ME".to_string(),
        images: Vec::new(),
        provider: "gateway".to_string(),
        model: "test-model".to_string(),
        spec: None,
        policy: Default::default(),
        cancel: cancel.clone(),
        event_tx: tx2,
    };
    let run = tokio::spawn({
        let runtime_kind = BackendKind::Pi;
        let req = abort_request;
        let runtime = std::sync::Arc::new(runtime);
        async move { runtime.run_turn(runtime_kind, &req).await }
    });
    tokio::time::sleep(std::time::Duration::from_millis(400)).await;
    cancel.cancel();
    let result = tokio::time::timeout(std::time::Duration::from_secs(20), run)
        .await
        .expect("abort settled without killing the child")
        .unwrap()
        .unwrap();
    match result {
        BackendRun::Completed(report) => assert!(report.aborted, "abort must be reported"),
        BackendRun::Unavailable(reason) => panic!("abort turn went unavailable: {reason}"),
    }

    let _ = std::fs::remove_dir_all(&dir);
}
