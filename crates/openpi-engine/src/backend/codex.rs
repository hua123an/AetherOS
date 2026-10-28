//! codex backend — the bundled `codex app-server`, spoken to over its unix
//! socket transport (`--listen unix://…`).
//!
//! Unlike the old `codex exec --json` bridge (one process per turn, no
//! history, no cancellation), app-server is a long-lived JSON-RPC 2.0 server:
//! a *thread* holds the conversation and each *turn* streams items. That gives
//! OpenPI durable context (`thread/resume`), real interruption
//! (`turn/interrupt`) and streaming tool output, all inside an isolated
//! `CODEX_HOME` so a terminal login never leaks in.
//!
//! Event mapping (`item/*`, `turn/*`) → the vocabulary the desktop UI already
//! renders (`message_update`/`assistantMessageEvent`, `tool_execution_*`).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc};
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, BufReader};
use tokio::net::UnixStream;
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, oneshot, Mutex};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tracing::{debug, info, warn};

/// The app-server unix socket is a WebSocket endpoint (codex-rs
/// `app-server-transport`): JSON-RPC messages travel inside Text frames after
/// a `client_async` upgrade, never as raw newline-delimited lines.
type WsSink = futures_util::stream::SplitSink<
    tokio_tungstenite::WebSocketStream<UnixStream>,
    WsMessage,
>;

use super::{
    context_digest, emit, BackendKind, BackendRun, TurnReport, TurnRequest, TurnUsage,
    OPERATING_RULES,
};
use crate::backends::BackendPaths;
use crate::config::ModelConfig;
use crate::session_journal::SessionJournal;

/// How long app-server may take to answer an RPC (thread start/resume loads a
/// store, so this is generous).
const RPC_TIMEOUT: Duration = Duration::from_secs(120);
/// How long the socket may take to appear after spawning app-server.
const SOCKET_WAIT: Duration = Duration::from_secs(20);
/// How long codex gets to honour `turn/interrupt` before we drop the link.
const ABORT_GRACE: Duration = Duration::from_secs(15);
const STDERR_TAIL: usize = 4096;

pub struct CodexRuntime {
    conn: Mutex<Option<Arc<CodexConn>>>,
    /// Provider signature the running app-server was wired with
    /// (`provider|base_url` from the latest ModelSpec). A turn carrying a
    /// different signature forces a reconnect so credentials follow the spec.
    wired: Mutex<Option<String>>,
    /// OpenPI conversation id → codex thread id (persisted).
    threads: Mutex<HashMap<String, String>>,
    /// OpenPI conversation id → the turn currently running.
    active_turns: Mutex<HashMap<String, String>>,
}

impl Default for CodexRuntime {
    fn default() -> Self {
        Self::new()
    }
}

impl CodexRuntime {
    pub fn new() -> Self {
        Self {
            conn: Mutex::new(None),
            wired: Mutex::new(None),
            threads: Mutex::new(read_bindings()),
            active_turns: Mutex::new(HashMap::new()),
        }
    }

    pub async fn run_turn(&self, req: &TurnRequest) -> Result<BackendRun> {
        let conn = match self.connect(req.spec.as_ref(), &req.policy).await {
            Ok(conn) => conn,
            Err(err) => return Ok(BackendRun::Unavailable(format!("codex app-server: {err:#}"))),
        };

        // --- thread bindings -------------------------------------------------
        let known = self.threads.lock().await.get(&req.session_id).cloned();
        // thread/start failures happen BEFORE any model call, so they are
        // safe to degrade on: surface them as Unavailable and let the routing
        // chain hand the turn to the next backend (pi) or native.
        let thread_id = match known {
            Some(id) => match conn
                .request("thread/resume", json!({ "threadId": id }))
                .await
            {
                Ok(response) => {
                    // A resume can *succeed* with an empty thread: the rollout
                    // was pruned, CODEX_HOME moved, or the thread store was
                    // rebuilt. Without this check the turn silently starts from
                    // nothing, which is exactly the "codex forgot the
                    // conversation" report.
                    if resume_lost_history(&response) {
                        warn!(
                            "codex thread {id} resumed with no history; starting a new thread with the journal digest"
                        );
                        match self.start_thread(&conn, req).await {
                            Ok(id) => id,
                            Err(err) => {
                                return Ok(BackendRun::Unavailable(format!(
                                    "codex thread/start failed: {err:#}"
                                )))
                            }
                        }
                    } else {
                        id
                    }
                }
                Err(err) => {
                    warn!("codex thread/resume for {id} failed ({err:#}); starting a new thread");
                    match self.start_thread(&conn, req).await {
                        Ok(id) => id,
                        Err(err) => {
                            return Ok(BackendRun::Unavailable(format!(
                                "codex thread/start failed: {err:#}"
                            )))
                        }
                    }
                }
            },
            None => match self.start_thread(&conn, req).await {
                Ok(id) => id,
                Err(err) => {
                    return Ok(BackendRun::Unavailable(format!(
                        "codex thread/start failed: {err:#}"
                    )))
                }
            },
        };
        if self.threads.lock().await.get(&req.session_id) != Some(&thread_id) {
            let mut threads = self.threads.lock().await;
            threads.insert(req.session_id.clone(), thread_id.clone());
            let _ = write_bindings(&threads);
        }

        // Subscribe before turn/start so no early delta is lost.
        let mut events = conn.subscribe(&thread_id).await;

        // The user's message stays the user's message. Everything machine-made —
        // runtime facts, persona, skills — rides the developer channel as its own
        // injected message (`thread/inject_items` appends raw Responses API items
        // to the model-visible history right before the turn is admitted), and
        // the handoff digest goes out from `start_thread` as developer
        // instructions. Nothing machine-generated is appended to what the user
        // typed.
        //
        // ORDER IS LOAD-BEARING: `thread/start` (rules + digest) →
        // `thread/inject_items` (this turn's overlay) → `turn/start` (the user's
        // text). The injected item has to be admitted *before* the turn it
        // belongs to and after the thread exists, so nothing but the `injected`
        // bookkeeping below may move in between; the fallback path keeps the
        // same order by folding the overlay into the prompt instead.
        let overlay = super::runtime_overlay(req, BackendKind::Codex);
        let mut prompt = req.prompt.clone();
        let mut injected = false;
        if !overlay.is_empty() {
            match conn
                .request(
                    "thread/inject_items",
                    json!({
                        "threadId": thread_id,
                        "items": [{
                            "type": "message",
                            "role": "developer",
                            "content": [{ "type": "input_text", "text": overlay }],
                        }],
                    }),
                )
                .await
            {
                Ok(_) => {
                    injected = true;
                    info!(
                        "codex injected a {} char runtime overlay on the developer channel",
                        overlay.chars().count()
                    );
                }
                Err(err) => {
                    // Dropping the facts is worse than a slightly noisy user
                    // message: without them the model re-derives (and
                    // re-explores) what we already knew. Degrade, don't drop.
                    warn!(
                        "codex refused the runtime overlay ({err:#}); \
                         prepending it to the user message instead"
                    );
                }
            }
        }
        if !overlay.is_empty() && !injected {
            prompt = format!("{overlay}\n\n---\n\n{}", req.prompt);
        }
        let started = match conn
            .request(
                "turn/start",
                json!({
                    "threadId": thread_id,
                    "input": [{ "type": "text", "text": prompt }],
                    "cwd": req.cwd,
                }),
            )
            .await
        {
            Ok(response) => response,
            Err(err) => bail!("codex refused the turn: {err:#}"),
        };
        let turn_id = started
            .get("turn")
            .and_then(|t| t.get("id"))
            .and_then(Value::as_str)
            .unwrap_or("turn")
            .to_string();
        self.active_turns
            .lock()
            .await
            .insert(req.session_id.clone(), turn_id.clone());

        let result = self
            .pump_turn(&conn, req, &thread_id, &turn_id, &mut events)
            .await;
        self.active_turns.lock().await.remove(&req.session_id);
        conn.unsubscribe(&thread_id).await;
        result
    }

    pub async fn abort(&self, session_id: &str) {
        let turn = self.active_turns.lock().await.get(session_id).cloned();
        let thread = self.threads.lock().await.get(session_id).cloned();
        let (Some(turn), Some(thread)) = (turn, thread) else {
            return;
        };
        let conn = self.conn.lock().await.clone();
        if let Some(conn) = conn {
            if let Err(err) = conn
                .request(
                    "turn/interrupt",
                    json!({ "threadId": thread, "turnId": turn }),
                )
                .await
            {
                warn!("codex turn/interrupt failed: {err:#}");
            }
        }
    }

    pub async fn shutdown(&self) {
        let mut guard = self.conn.lock().await;
        if let Some(conn) = guard.take() {
            conn.stop().await;
        }
    }

    async fn connect(
        &self,
        spec: Option<&ModelConfig>,
        policy: &super::TurnPolicy,
    ) -> Result<Arc<CodexConn>> {
        let signature = provider_signature(spec, policy);
        let mut guard = self.conn.lock().await;
        if let Some(conn) = guard.as_ref() {
            let wired_match = self.wired.lock().await.as_deref() == Some(signature.as_str());
            if conn.alive() && wired_match {
                return Ok(conn.clone());
            }
            if !wired_match {
                info!("codex provider wiring changed; restarting app-server");
            } else {
                warn!("codex app-server link is gone; restarting it");
            }
            let dead = guard.take();
            if let Some(dead) = dead {
                dead.stop().await;
            }
        }
        let conn = Arc::new(CodexConn::spawn(spec, policy).await?);
        *self.wired.lock().await = Some(signature);
        *guard = Some(conn.clone());
        Ok(conn)
    }

    async fn start_thread(&self, conn: &CodexConn, req: &TurnRequest) -> Result<String> {
        let mut params = json!({
            "cwd": req.cwd,
            "model": if req.model.is_empty() { Value::Null } else { json!(req.model) },
            // OpenPI's own safety layer gates risky operations; codex
            // approvals would otherwise block a headless turn forever.
            "approvalPolicy": "never",
            "sandbox": req.policy.sandbox.as_codex_str(),
        });
        // The handoff belongs on the developer channel. codex injects
        // `developerInstructions` as a *separate developer message*, so the
        // user's own turn stays exactly what the user typed — prepending the
        // digest to the prompt instead made every handoff read as if the user
        // had said all that machine text themselves.
        //
        // This parameter *replaces* whatever `CODEX_HOME/config.toml` holds, so
        // it is set unconditionally through the one builder that always carries
        // the operating rules. Setting it only when a digest exists left the
        // channel with two writers and made "do the rules arrive?" depend on
        // which of them ran.
        let digest = context_digest(&req.session_id, req.policy.digest_budget_chars);
        params["developerInstructions"] = json!(thread_developer_instructions(digest.as_deref()));
        match digest.as_deref() {
            Some(digest) => info!(
                "codex joins session {} with a {} char digest on the developer channel",
                req.session_id,
                digest.chars().count()
            ),
            None => info!(
                "codex starts a fresh thread for {} with the operating rules on the developer channel",
                req.session_id
            ),
        }
        let response = conn.request("thread/start", params).await?;
        let id = response
            .get("thread")
            .and_then(|t| t.get("id"))
            .and_then(Value::as_str)
            .context("codex thread/start returned no thread id")?
            .to_string();
        info!("codex thread {id} started for session {}", req.session_id);
        Ok(id)
    }

    async fn pump_turn(
        &self,
        conn: &CodexConn,
        req: &TurnRequest,
        thread_id: &str,
        turn_id: &str,
        events: &mut mpsc::UnboundedReceiver<Value>,
    ) -> Result<BackendRun> {
        let mut journal = SessionJournal::open(&req.session_id);
        let mut text = String::new();
        let mut message_open = false;
        let mut thinking_open = false;
        let mut aborted = false;
        let mut abort_deadline: Option<Instant> = None;
        let mut logged_items: Vec<Value> = Vec::new();
        // L3 policy plane: the same budgets native's TurnGuard enforces now
        // apply to codex turns (tool count + wall clock).
        let started = Instant::now();
        let mut tool_calls = 0usize;
        let mut budget_note: Option<String> = None;
        let mut usage = TurnUsage::default();

        loop {
            if req.policy.time_budget_secs > 0
                && started.elapsed().as_secs() >= req.policy.time_budget_secs
                && abort_deadline.is_none()
            {
                warn!(
                    "codex turn hit the {}s time budget for {}",
                    req.policy.time_budget_secs, req.session_id
                );
                aborted = true;
                budget_note = Some(format!(
                    "[OpenPI Guard: time budget of {}s reached]",
                    req.policy.time_budget_secs
                ));
                let _ = conn
                    .request(
                        "turn/interrupt",
                        json!({ "threadId": thread_id, "turnId": turn_id }),
                    )
                    .await;
                abort_deadline = Some(Instant::now() + ABORT_GRACE);
            }
            if req.cancel.is_cancelled() && abort_deadline.is_none() {
                info!("codex turn cancelled for {}: interrupting", req.session_id);
                aborted = true;
                let _ = conn
                    .request(
                        "turn/interrupt",
                        json!({ "threadId": thread_id, "turnId": turn_id }),
                    )
                    .await;
                abort_deadline = Some(Instant::now() + ABORT_GRACE);
            }

            let next = match abort_deadline {
                Some(deadline) => match tokio::time::timeout_at(deadline.into(), events.recv()).await
                {
                    Ok(value) => value,
                    Err(_) => {
                        warn!(
                            "codex did not settle within {}s of interrupt",
                            ABORT_GRACE.as_secs()
                        );
                        return Ok(BackendRun::Completed(TurnReport {
                            text,
                            aborted: true,
                            usage: TurnUsage {
                                tool_calls,
                                duration_ms: started.elapsed().as_millis() as u64,
                                model: Some(req.model.clone()),
                                ..usage
                            },
                        }));
                    }
                },
                // Cancellation must interrupt the wait itself, not wait for the
                // next codex notification.
                None => tokio::select! {
                    _ = req.cancel.cancelled() => continue,
                    value = events.recv() => value,
                },
            };

            let Some(event) = next else {
                bail!(
                    "codex event stream closed mid-turn: {}",
                    conn.stderr_snippet().await
                );
            };
            let method = event.get("method").and_then(Value::as_str).unwrap_or("");
            let params = event.get("params").cloned().unwrap_or(Value::Null);

            match method {
                "turn/started" => {}
                "thread/tokenUsage/updated" => {
                    // codex reports accounting here, not on the turn object.
                    usage.absorb_codex_token_usage(&params);
                }
                "turn/completed" => {
                    if let Some(turn) = params.get("turn") {
                        usage.absorb(turn);
                    }
                    if let Some(items) = params.get("turn").and_then(|t| t.get("items")) {
                        if let Some(items) = items.as_array() {
                            logged_items = items.clone();
                        }
                    }
                    let status = params
                        .get("turn")
                        .and_then(|t| t.get("status"))
                        .and_then(Value::as_str)
                        .unwrap_or("completed");
                    aborted |= status == "interrupted";
                    break;
                }
                "item/agentMessage/delta" => {
                    if !message_open {
                        message_open = true;
                        emit(req, json!({ "type": "message_start", "message": { "role": "assistant" } }));
                        emit(
                            req,
                            json!({
                                "type": "message_update",
                                "assistantMessageEvent": { "type": "text_start" }
                            }),
                        );
                    }
                    let delta = params.get("delta").and_then(Value::as_str).unwrap_or("");
                    if !delta.is_empty() {
                        text.push_str(delta);
                        emit(
                            req,
                            json!({
                                "type": "message_update",
                                "assistantMessageEvent": { "type": "text_delta", "delta": delta }
                            }),
                        );
                    }
                }
                "item/reasoning/textDelta" | "item/reasoning/summaryTextDelta" => {
                    if !thinking_open {
                        thinking_open = true;
                        emit(
                            req,
                            json!({
                                "type": "message_update",
                                "assistantMessageEvent": { "type": "thinking_start" }
                            }),
                        );
                    }
                    let delta = params.get("delta").and_then(Value::as_str).unwrap_or("");
                    if !delta.is_empty() {
                        emit(
                            req,
                            json!({
                                "type": "message_update",
                                "assistantMessageEvent": { "type": "thinking_delta", "delta": delta }
                            }),
                        );
                    }
                }
                "item/started" => {
                    let item = params.get("item").cloned().unwrap_or(Value::Null);
                    if tool_start_event(&item).is_some() {
                        tool_calls += 1;
                        if req.policy.max_tool_calls > 0
                            && tool_calls > req.policy.max_tool_calls
                            && abort_deadline.is_none()
                        {
                            warn!(
                                "codex turn hit the {}-tool budget for {}",
                                req.policy.max_tool_calls, req.session_id
                            );
                            aborted = true;
                            budget_note = Some(format!(
                                "[OpenPI Guard: tool budget of {} reached]",
                                req.policy.max_tool_calls
                            ));
                            let _ = conn
                                .request(
                                    "turn/interrupt",
                                    json!({ "threadId": thread_id, "turnId": turn_id }),
                                )
                                .await;
                            abort_deadline = Some(Instant::now() + ABORT_GRACE);
                        }
                    }
                    let item = params.get("item").cloned().unwrap_or(Value::Null);
                    if let Some(tool) = tool_start_event(&item) {
                        emit(req, tool);
                    }
                }
                "item/completed" => {
                    let item = params.get("item").cloned().unwrap_or(Value::Null);
                    if let Some(tool) = tool_end_event(&item) {
                        let call_id = item
                            .get("id")
                            .and_then(Value::as_str)
                            .unwrap_or("call")
                            .to_string();
                        let (name, output, is_error) = tool_result_parts(&item);
                        let _ = journal.append_tool_result(&call_id, &name, &output, is_error);
                        emit(req, tool);
                    }
                }
                "item/commandExecution/outputDelta" => {
                    let delta = params
                        .get("delta")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    if !delta.is_empty() {
                        emit(
                            req,
                            json!({
                                "type": "tool_execution_update",
                                "toolCallId": params.get("itemId").cloned().unwrap_or(json!("call")),
                                "toolName": "bash",
                                "partialResult": { "content": [{ "type": "text", "text": delta }] }
                            }),
                        );
                    }
                }
                "error" => {
                    let message = params
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("codex reported an error");
                    emit(req, json!({ "type": "stream_error", "error": message }));
                }
                _ => {}
            }
        }

        if message_open {
            emit(
                req,
                json!({
                    "type": "message_update",
                    "assistantMessageEvent": { "type": "text_end", "content": text }
                }),
            );
        }
        if let Some(note) = budget_note {
            if !text.is_empty() {
                text.push_str("\n\n");
            }
            text.push_str(&note);
        }
        let usage = TurnUsage {
            tool_calls,
            duration_ms: started.elapsed().as_millis() as u64,
            model: Some(req.model.clone()),
            ..usage
        };
        journal_turn_items(&mut journal, req, &logged_items, &text, &usage);
        Ok(BackendRun::Completed(TurnReport {
            text,
            aborted,
            usage,
        }))
    }
}

/// Journals a finished codex turn from its item list, so OpenPI's history,
/// usage panel and memory worker see the same conversation the UI streamed.
///
/// `usage` is turn-level (one `thread/tokenUsage/updated` per turn) while a turn
/// can hold several `agentMessage` items, so the numbers are attached to the
/// message that closes the turn — writing them on every item would multiply the
/// turn's cost by the number of messages in it.
fn journal_turn_items(
    journal: &mut SessionJournal,
    req: &TurnRequest,
    items: &[Value],
    streamed_text: &str,
    usage: &super::TurnUsage,
) {
    let closes_turn = items.iter().rposition(|item| {
        item.get("type").and_then(Value::as_str) == Some("agentMessage")
            && item
                .get("text")
                .and_then(Value::as_str)
                .is_some_and(|text| !text.is_empty())
    });
    let mut wrote_text = false;
    for (index, item) in items.iter().enumerate() {
        let kind = item.get("type").and_then(Value::as_str).unwrap_or("");
        match kind {
            "agentMessage" => {
                let text = item.get("text").and_then(Value::as_str).unwrap_or("");
                if text.is_empty() {
                    continue;
                }
                wrote_text = true;
                let billed = Some(index) == closes_turn;
                let _ = journal.append_assistant_message(
                    text,
                    "",
                    &[],
                    &req.provider,
                    &req.model,
                    if billed { usage.input_tokens } else { 0 },
                    if billed { usage.output_tokens } else { 0 },
                    if billed { usage.cache_read_tokens } else { 0 },
                    if billed { usage.cache_write_tokens } else { 0 },
                    "stop",
                );
            }
            "commandExecution" | "fileChange" => {
                let call_id = item.get("id").and_then(Value::as_str).unwrap_or("call");
                let (name, output, is_error) = tool_result_parts(item);
                let _ = journal.append_tool_result(call_id, &name, &output, is_error);
            }
            _ => {}
        }
    }
    // Some turns only arrive as deltas (no item list); keep the streamed text.
    if !wrote_text && !streamed_text.is_empty() {
        let _ = journal.append_assistant_message(
            streamed_text,
            "",
            &[],
            &req.provider,
            &req.model,
            usage.input_tokens,
            usage.output_tokens,
            usage.cache_read_tokens,
            usage.cache_write_tokens,
            "stop",
        );
    }
}

fn tool_start_event(item: &Value) -> Option<Value> {
    match item.get("type").and_then(Value::as_str)? {
        "commandExecution" => Some(json!({
            "type": "tool_execution_start",
            "toolCallId": item.get("id").cloned().unwrap_or(json!("call")),
            "toolName": "bash",
            "args": { "command": item.get("command").cloned().unwrap_or(Value::Null) }
        })),
        "fileChange" => Some(json!({
            "type": "tool_execution_start",
            "toolCallId": item.get("id").cloned().unwrap_or(json!("call")),
            "toolName": "apply_patch",
            "args": { "changes": item.get("changes").cloned().unwrap_or(Value::Null) }
        })),
        "mcpToolCall" | "dynamicToolCall" => Some(json!({
            "type": "tool_execution_start",
            "toolCallId": item.get("id").cloned().unwrap_or(json!("call")),
            "toolName": item
                .get("tool")
                .or_else(|| item.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("mcp"),
            "args": item.get("arguments").cloned().unwrap_or(Value::Null)
        })),
        _ => None,
    }
}

fn tool_end_event(item: &Value) -> Option<Value> {
    let (name, output, is_error) = tool_result_parts(item);
    match item.get("type").and_then(Value::as_str)? {
        "commandExecution" | "fileChange" | "mcpToolCall" | "dynamicToolCall" => Some(json!({
            "type": "tool_execution_end",
            "toolCallId": item.get("id").cloned().unwrap_or(json!("call")),
            "toolName": name,
            "result": { "content": [{ "type": "text", "text": output }] },
            "isError": is_error
        })),
        _ => None,
    }
}

fn tool_result_parts(item: &Value) -> (String, String, bool) {
    match item.get("type").and_then(Value::as_str).unwrap_or("") {
        "commandExecution" => {
            let command = item
                .get("command")
                .and_then(Value::as_str)
                .unwrap_or("command");
            let output = item
                .get("aggregatedOutput")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let failed = item
                .get("exitCode")
                .and_then(Value::as_i64)
                .map(|code| code != 0)
                .unwrap_or_else(|| {
                    item.get("status").and_then(Value::as_str) == Some("failed")
                });
            (
                "bash".to_string(),
                format!("$ {command}\n{output}").trim_end().to_string(),
                failed,
            )
        }
        "fileChange" => {
            let changes = item
                .get("changes")
                .and_then(Value::as_array)
                .map(|changes| {
                    changes
                        .iter()
                        .filter_map(|c| c.get("path").and_then(Value::as_str))
                        .collect::<Vec<_>>()
                        .join("\n")
                })
                .unwrap_or_default();
            let failed = item.get("status").and_then(Value::as_str) == Some("failed");
            ("apply_patch".to_string(), changes, failed)
        }
        _ => {
            let output = item
                .get("result")
                .map(|r| r.to_string())
                .or_else(|| item.get("error").map(|e| e.to_string()))
                .unwrap_or_default();
            let is_error = item.get("error").is_some_and(|e| !e.is_null());
            let name = item
                .get("tool")
                .or_else(|| item.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_string();
            (name, output, is_error)
        }
    }
}

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

struct CodexConn {
    child: Mutex<Child>,
    stdin: Arc<Mutex<WsSink>>,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>,
    sinks: Arc<Mutex<HashMap<String, mpsc::UnboundedSender<Value>>>>,
    next_id: AtomicU64,
    stderr_tail: Arc<Mutex<String>>,
    alive: Arc<std::sync::atomic::AtomicBool>,
    socket: PathBuf,
    reader: JoinHandle<()>,
    stderr_task: JoinHandle<()>,
}

impl CodexConn {
    async fn spawn(spec: Option<&ModelConfig>, policy: &super::TurnPolicy) -> Result<Self> {
        let paths = BackendPaths::resolve();
        let bin = paths
            .codex_bin
            .clone()
            .context("codex backend binary not found (expected Resources/openpi/bin/codex or OPENPI_CODEX_BIN)")?;
        std::fs::create_dir_all(&paths.codex_home)
            .with_context(|| format!("creating CODEX_HOME {}", paths.codex_home.display()))?;
        write_provider_config(&paths.codex_home, spec, policy)
            .with_context(|| "writing codex provider config.toml".to_string())?;
        // One socket per instance. A fixed name means the second runtime on the
    // machine cannot bind it ("control socket is already in use") — which is
    // exactly what happened when the desktop app and the benchmark harness
    // were both running.
    let socket = paths.codex_home.join(format!("app-server-{}.sock", instance_id()));
        let _ = std::fs::remove_file(&socket);

        let mut command = Command::new(&bin);
        command
            .arg("app-server")
            .arg("--listen")
            .arg(format!("unix://{}", socket.display()))
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        for (key, value) in paths.codex_env() {
            command.env(key, value);
        }
        // The API key travels via env (config.toml only carries `env_key`),
        // so no credential is ever written next to the socket.
        if let Some(spec) = spec {
            command.env("OPENPI_CODEX_API_KEY", &spec.api_key);
        }
        let mut child = command
            .spawn()
            .with_context(|| format!("spawning codex app-server at {}", bin.display()))?;

        // Drain stderr from the start: startup failures are only visible there.
        let stderr_tail = Arc::new(Mutex::new(String::new()));
        let stderr_task = {
            let tail = stderr_tail.clone();
            let stderr = child.stderr.take();
            tokio::spawn(async move {
                let Some(stderr) = stderr else { return };
                let mut reader = BufReader::new(stderr);
                let mut chunk = [0u8; 2048];
                loop {
                    match reader.read(&mut chunk).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let text = String::from_utf8_lossy(&chunk[..n]).into_owned();
                            for line in text.lines() {
                                debug!("codex app-server: {line}");
                            }
                            let mut guard = tail.lock().await;
                            guard.push_str(&text);
                            if guard.len() > STDERR_TAIL {
                                // Byte-slicing a String at a non-char-boundary
                                // panics (codex stderr carries multibyte text,
                                // e.g. "µs" timings) — walk to a boundary.
                                let mut start = guard.len() - STDERR_TAIL;
                                while !guard.is_char_boundary(start) {
                                    start += 1;
                                }
                                *guard = guard[start..].to_string();
                            }
                        }
                    }
                }
            })
        };

        // Wait for the socket, then connect.
        let deadline = Instant::now() + SOCKET_WAIT;
        let stream = loop {
            if let Ok(stream) = UnixStream::connect(&socket).await {
                break stream;
            }
            if Instant::now() >= deadline {
                let tail = stderr_tail.lock().await.clone();
                let _ = child.start_kill();
                bail!(
                    "codex app-server never opened {}: {}",
                    socket.display(),
                    tail.trim()
                );
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        };

        // The socket is a WebSocket endpoint: upgrade before any JSON-RPC
        // traffic (codex-rs app-server-transport, websocket acceptor).
        let (websocket, _upgrade) = tokio_tungstenite::client_async("ws://localhost/rpc", stream)
            .await
            .context("codex app-server websocket upgrade failed")?;
        let (ws_write, mut ws_read) = websocket.split();
        let stdin = Arc::new(Mutex::new(ws_write));
        let pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let sinks: Arc<Mutex<HashMap<String, mpsc::UnboundedSender<Value>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let alive = Arc::new(std::sync::atomic::AtomicBool::new(true));

        let reader = {
            let pending = pending.clone();
            let sinks = sinks.clone();
            let stdin = stdin.clone();
            let alive = alive.clone();
            tokio::spawn(async move {
                while let Some(frame) = ws_read.next().await {
                    let message = match frame {
                        Ok(message) => message,
                        Err(_) => break,
                    };
                    let line = match message {
                        WsMessage::Text(text) => text,
                        WsMessage::Ping(payload) => {
                            let mut guard = stdin.lock().await;
                            let _ = guard.send(WsMessage::Pong(payload)).await;
                            continue;
                        }
                        WsMessage::Close(_) => break,
                        _ => continue,
                    };
                    let Ok(value) = serde_json::from_str::<Value>(&line) else {
                        continue;
                    };
                    let id = value.get("id").and_then(Value::as_u64);
                    // Requests carry an id; notifications (method without id)
                    // must NEVER be answered — replying with id:null deadlocks
                    // the real approval round trip (caught by the ws test).
                    let is_request = value.get("method").is_some() && id.is_some();
                    if let (Some(id), false) = (id, is_request) {
                        if let Some(tx) = pending.lock().await.remove(&id) {
                            let _ = tx.send(value);
                        }
                        continue;
                    }
                    if is_request {
                        // Server→client requests are approvals/elicitations. A
                        // headless OpenPI turn cannot ask a human, and codex is
                        // started with approvalPolicy=never, so approve
                        // defensively instead of stalling forever.
                        let method = value.get("method").and_then(Value::as_str).unwrap_or("");
                        debug!("codex server request: {method}");
                        let reply = json!({
                            "id": value.get("id").cloned().unwrap_or(Value::Null),
                            "result": approval_result(method),
                        });
                        let mut guard = stdin.lock().await;
                        let _ = guard.send(WsMessage::text(reply.to_string())).await;
                        continue;
                    }
                    let thread = value
                        .get("params")
                        .and_then(|p| p.get("threadId"))
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    if let Some(thread) = thread {
                        let sink = sinks.lock().await.get(&thread).cloned();
                        if let Some(sink) = sink {
                            let _ = sink.send(value);
                        }
                    }
                }
                alive.store(false, Ordering::SeqCst);
            })
        };

        let conn = Self {
            child: Mutex::new(child),
            stdin,
            pending,
            sinks,
            next_id: AtomicU64::new(1),
            stderr_tail,
            alive,
            socket,
            reader,
            stderr_task,
        };
        conn.handshake().await?;
        Ok(conn)
    }

    async fn handshake(&self) -> Result<()> {
        self.request(
            "initialize",
            json!({
                "clientInfo": {
                    "name": "openpi",
                    "title": "OpenPI",
                    "version": env!("CARGO_PKG_VERSION"),
                },
                "capabilities": {}
            }),
        )
        .await?;
        self.notify("initialized", json!({})).await?;
        Ok(())
    }

    async fn stderr_snippet(&self) -> String {
        self.stderr_tail.lock().await.trim().to_string()
    }

    fn alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    async fn request(&self, method: &str, params: Value) -> Result<Value> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);
        let payload = json!({ "id": id, "method": method, "params": params });
        self.write(&payload).await?;
        match tokio::time::timeout(RPC_TIMEOUT, rx).await {
            Ok(Ok(value)) => {
                if let Some(err) = value.get("error") {
                    bail!("{method} failed: {err}");
                }
                Ok(value.get("result").cloned().unwrap_or(Value::Null))
            }
            Ok(Err(_)) => bail!(
                "{method}: app-server link closed before responding: {}",
                self.stderr_snippet().await
            ),
            Err(_) => {
                self.pending.lock().await.remove(&id);
                bail!("{method} timed out after {}s", RPC_TIMEOUT.as_secs())
            }
        }
    }

    async fn notify(&self, method: &str, params: Value) -> Result<()> {
        self.write(&json!({ "method": method, "params": params }))
            .await
    }

    async fn write(&self, value: &Value) -> Result<()> {
        let mut guard = self.stdin.lock().await;
        let line = serde_json::to_string(value)?;
        guard.send(WsMessage::text(line)).await?;
        Ok(())
    }

    async fn subscribe(&self, thread_id: &str) -> mpsc::UnboundedReceiver<Value> {
        let (tx, rx) = mpsc::unbounded_channel();
        self.sinks
            .lock()
            .await
            .insert(thread_id.to_string(), tx);
        rx
    }

    async fn unsubscribe(&self, thread_id: &str) {
        self.sinks.lock().await.remove(thread_id);
    }

    async fn stop(&self) {
        self.alive.store(false, Ordering::SeqCst);
        let _ = std::fs::remove_file(&self.socket);
        let mut child = self.child.lock().await;
        let _ = child.start_kill();
        let _ = child.wait().await;
        drop(child);
        self.reader.abort();
        self.stderr_task.abort();
    }
}

/// A per-process, per-instance identifier for socket names.
fn instance_id() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{}-{}", std::process::id(), nanos)
}

/// The app-server is a child process, and it owns `CODEX_HOME/app-server.sock`.
///
/// Without this, dropping the runtime leaves the process alive: the next
/// backend start then fails with *"control socket is already in use"*, the
/// degradation chain quietly hands the turn to a different backend, and the
/// symptom looks like "the backend got slow" rather than "the socket was
/// taken". Measured in the three-backend benchmark: every codex cell after
/// the first one silently ran on pi.
impl Drop for CodexConn {
    fn drop(&mut self) {
        self.alive.store(false, Ordering::SeqCst);
        let _ = std::fs::remove_file(&self.socket);
        if let Ok(mut child) = self.child.try_lock() {
            let _ = child.start_kill();
        }
    }
}

/// Stable identity of the provider wiring a spec implies. Any change forces
/// the app-server to be restarted with a fresh `config.toml`.
fn provider_signature(spec: Option<&ModelConfig>, policy: &super::TurnPolicy) -> String {
    let mut sig = match spec {
        Some(spec) => format!(
            "{}\u{1}{}",
            spec.provider,
            spec.base_url
        ),
        None => String::new(),
    };
    // The capability metadata is written into the same config.toml, so changing
    // it (a different model's window/budget, or flipping `reasoning`) has to
    // force the app-server to restart — otherwise the running process keeps
    // consuming the previous model's numbers and the difference is invisible.
    if let Some(spec) = spec {
        sig.push_str(&format!(
            "\u{1}cap:{}/{}/{}",
            spec.context_window, spec.max_tokens, spec.reasoning
        ));
    }
    for server in &policy.mcp_servers {
        sig.push_str(&format!("\u{1}{}|{}|{:?}", server.name, server.command, server.args));
    }
    // The operating rules are written into config.toml (the `thread/resume`
    // path reads them from there); if they change, the running app-server must
    // be restarted so its config is regenerated.
    sig.push_str(&format!("\u{1}rules:{}", super::OPERATING_RULES.len()));
    sig
}

/// The **single** writer of codex's thread-level developer channel.
///
/// codex treats `thread/start.developerInstructions` as an override: when the
/// parameter is present it replaces `CODEX_HOME/config.toml`'s
/// `developer_instructions` wholesale (verified against real codex — the
/// config.toml copy stops appearing in the rollout). Two writers on one channel
/// is exactly how the operating rules got dropped, so every `thread/start`
/// routes through here and the rules are unconditional:
///
/// * fresh thread (nothing to hand over) → the rules alone,
/// * backend switch mid-conversation → the rules followed by the digest.
///
/// Prose that changes every turn — runtime facts, persona, skills — must NOT be
/// added here: `run_turn` sends it as its own `thread/inject_items` developer
/// message immediately before `turn/start`, and folding it into this string
/// would both freeze it at thread-start time and duplicate it.
///
/// `config.toml` keeps its copy of the rules for the *other* path: a successful
/// `thread/resume` never sets `developerInstructions`, so there codex's own
/// config is the writer, and it must stay in place.
fn thread_developer_instructions(digest: Option<&str>) -> String {
    match digest {
        Some(digest) if !digest.is_empty() => format!("{OPERATING_RULES}\n\n{digest}"),
        _ => OPERATING_RULES.to_string(),
    }
}

/// codex's half of the model plane: the declared capability metadata, written
/// into the generated `config.toml`.
///
/// codex's app-server turn (`turn/start`) has no field for a context window or
/// an output budget — its config file is the only channel, which is why
/// `config.toml` is already the single writer for the model plane (provider,
/// base URL, developer instructions). Without these keys codex ignored the
/// `ModelSpec` entirely, so the same model auto-compacted at codex's own guess
/// and ran with codex's own output cap while native honoured both
/// (docs/backend-abstraction-gaps.md A4).
///
/// * `model_context_window` → codex's auto-compaction threshold,
/// * `model_max_output_tokens` → the Responses request's `max_output_tokens`
///   (which the gateway adapter maps back onto chat `max_tokens`),
/// * `model_reasoning_effort`/`model_reasoning_summary` → only when the model
///   declares `reasoning`; `false` writes nothing so codex's own default stands.
///   `ModelConfig.reasoning` is a switch, not a level, and `high` is the same
///   name native's reasoning sampling preset uses.
fn model_capability_toml(spec: &ModelConfig) -> String {
    let mut out = String::from(
        "\n# Capability metadata from the active ModelSpec (OpenPI model plane).\n",
    );
    if spec.context_window > 0 {
        out.push_str(&format!("model_context_window = {}\n", spec.context_window));
    }
    if spec.max_tokens > 0 {
        out.push_str(&format!(
            "model_max_output_tokens = {}\n",
            spec.max_tokens
        ));
    }
    if spec.reasoning {
        out.push_str("model_reasoning_effort = \"high\"\n");
        out.push_str("model_reasoning_summary = \"auto\"\n");
    }
    out
}

/// Generates the isolated `CODEX_HOME/config.toml` from the ModelSpec (L1
/// model plane): the model provider points at OpenPI's configured relay with
/// the key resolved from `OPENPI_CODEX_API_KEY` — the credential itself never
/// touches the file (0600 regardless).
fn provider_config_toml(spec: &ModelConfig, policy: &super::TurnPolicy) -> String {
    let base_url = spec.base_url.trim_end_matches('/');
    // Top-level keys first, then the capability metadata, then the tables: TOML
    // places every key after a `[table]` header *inside* that table, so the
    // order here is load-bearing.
    let mut toml = format!(
        "# Generated by OpenPI from the active ModelSpec. Rewritten on provider change.\n\
         model = \"{model}\"\n\
         model_provider = \"openpi\"\n\
         \n\
         # OpenPI operating rules: injected as a `developer` message by codex.\n\
         # Without them a status question turns into 40 tool calls of code\n\
         # archaeology (the model re-derives facts OpenPI already gave it).\n\
         developer_instructions = \"\"\"\n{rules}\n\"\"\"\n",
        model = spec.id,
        // TOML literal multi-line strings would be safer, but the rules carry
        // no backslashes; escaping quotes keeps a single format! path.
        rules = super::OPERATING_RULES.replace('\\', "\\\\").replace('"', "\\\""),
    );
    toml.push_str(&model_capability_toml(spec));
    toml.push_str(&format!(
        "\n[model_providers.openpi]\n\
         name = \"OpenPI\"\n\
         base_url = \"{base_url}\"\n\
         env_key = \"OPENPI_CODEX_API_KEY\"\n\
         wire_api = \"responses\"\n"
    ));
    // Unified MCP plane: every server OpenPI knows about is materialised into
    // codex's own config so the backend's tools match the native loop's.
    for server in &policy.mcp_servers {
        let args = server
            .args
            .iter()
            .map(|a| format!("\"{}\"", a.replace('\\', "\\\\").replace('"', "\\\"")))
            .collect::<Vec<_>>()
            .join(", ");
        toml.push_str(&format!("\n[mcp_servers.{}]\n", server.name));
        toml.push_str(&format!("command = \"{}\"\n", server.command));
        toml.push_str(&format!("args = [{}]\n", args));
        if !server.env.is_empty() {
            let env = server
                .env
                .iter()
                .map(|(k, v)| format!("\"{}\" = \"{}\"", k, v.replace('"', "\\\"")))
                .collect::<Vec<_>>()
                .join(", ");
            toml.push_str(&format!("env = {{ {env} }}\n"));
        }
    }
    toml
}

fn write_provider_config(
    codex_home: &Path,
    spec: Option<&ModelConfig>,
    policy: &super::TurnPolicy,
) -> Result<()> {
    use std::io::Write;
    let path = codex_home.join("config.toml");
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(&path)
        .with_context(|| format!("opening {}", path.display()))?;
    if let Some(spec) = spec {
        file.write_all(provider_config_toml(spec, policy).as_bytes())?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}

fn approval_result(method: &str) -> Value {
    match method {
        "execCommandApproval" | "applyPatchApproval" => json!({ "decision": "approved" }),
        _ => json!({ "decision": "approved" }),
    }
}

/// Whether a successful `thread/resume` actually carries history.
///
/// Codex reports the thread's first user message in `thread.preview`. A
/// *missing* field means this build does not publish it — trust the resume. An
/// empty string means the thread really is empty (pruned rollout, moved
/// CODEX_HOME, rebuilt thread store), and continuing on it would silently start
/// from nothing.
fn resume_lost_history(response: &Value) -> bool {
    matches!(
        response.get("thread").and_then(|t| t.get("preview")),
        Some(Value::String(preview)) if preview.is_empty()
    )
}

fn bindings_path() -> PathBuf {
    crate::config::openpi_dir()
        .join("backends")
        .join("codex")
        .join("threads.json")
}

fn read_bindings() -> HashMap<String, String> {
    std::fs::read_to_string(bindings_path())
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn write_bindings(bindings: &HashMap<String, String>) -> Result<()> {
    let path = bindings_path();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    std::fs::write(&path, serde_json::to_vec_pretty(bindings)?)
        .with_context(|| format!("writing {}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resume_is_trusted_unless_the_thread_is_provably_empty() {
        // Real codex: the thread's first user message is reported here.
        assert!(!resume_lost_history(&json!({
            "thread": { "id": "t1", "preview": "帮我把索引改成增量更新" }
        })));
        // Pruned rollout / rebuilt store: a thread that exists but has nothing.
        assert!(resume_lost_history(&json!({
            "thread": { "id": "t1", "preview": "" }
        })));
        // Builds that do not publish `preview` must not be mistaken for empty,
        // otherwise every turn would start a fresh thread.
        assert!(!resume_lost_history(&json!({ "thread": { "id": "t1" } })));
        assert!(!resume_lost_history(&json!({})));
    }

    fn test_spec_for_config() -> ModelConfig {
        ModelConfig {
            id: "gemini-3.8-flash-high".into(),
            name: None,
            provider: "selfhosted".into(),
            base_url: "https://relay.example.test/v1/".into(),
            api_key: "sk-secret-do-not-leak".into(),
            context_window: 1_000_000,
            max_tokens: 8192,
            reasoning: true,
            sampling_params_by_thinking_level: None,
            prompt_cache: crate::config::PromptCacheMode::Auto,
        }
    }

    /// B1: one builder, and the operating rules are unconditional. A fresh
    /// thread has no digest — it must still arrive with OPERATING_RULES on the
    /// developer channel, because `developerInstructions` *replaces* codex's
    /// config.toml copy and a second writer is how the rules went missing.
    #[test]
    fn thread_developer_instructions_always_carry_the_operating_rules() {
        let fresh = thread_developer_instructions(None);
        assert_eq!(fresh, OPERATING_RULES);
        assert!(fresh.contains("Answer the question that was asked, first."));

        let digest = "[OpenPI 上下文接力]\n用户: 帮我把索引改成增量更新";
        let handoff = thread_developer_instructions(Some(digest));
        assert!(
            handoff.starts_with(OPERATING_RULES),
            "the rules must stay the prefix of the payload: {handoff}"
        );
        assert!(handoff.ends_with(digest));

        // An empty digest must not produce a rules-free payload either.
        assert_eq!(thread_developer_instructions(Some("")), OPERATING_RULES);
    }

    /// 生成的 config.toml 必须是**合法 TOML**：写坏一个引号，codex 直接起不来，
    /// 而这条路径只在真机上才会被走到（fake server 不读配置）。
    #[test]
    fn generated_config_is_valid_toml_with_operating_rules() {
        let policy = super::super::TurnPolicy {
            mcp_servers: vec![super::super::McpServerSpec {
                name: "foo".into(),
                command: "/usr/bin/foo-mcp".into(),
                args: vec!["serve".into(), "a\"b".into()],
                env: Default::default(),
            }],
            ..Default::default()
        };
        let raw = provider_config_toml(&test_spec_for_config(), &policy);
        let parsed: toml::Value = toml::from_str(&raw).expect("config.toml must parse");
        assert_eq!(parsed["model"].as_str(), Some("gemini-3.8-flash-high"));
        assert_eq!(parsed["model_provider"].as_str(), Some("openpi"));
        assert_eq!(
            parsed["model_providers"]["openpi"]["base_url"].as_str(),
            Some("https://relay.example.test/v1")
        );
        let rules = parsed["developer_instructions"]
            .as_str()
            .expect("developer_instructions must be a string");
        assert!(rules.contains("Answer the question that was asked, first."));
        assert!(rules.contains("at most 3 tool"));
        assert_eq!(parsed["mcp_servers"]["foo"]["command"].as_str(), Some("/usr/bin/foo-mcp"));
        assert!(!raw.contains("sk-secret-do-not-leak"));
    }

    /// A4: codex used to ignore the ModelSpec entirely, so the same model
    /// auto-compacted at codex's own guess and ran with codex's own output cap
    /// while native honoured both. The metadata now rides the one channel codex
    /// offers — the generated config — and has to be top-level (a key after a
    /// `[table]` header silently belongs to that table).
    #[test]
    fn generated_config_carries_the_specs_capability_metadata() {
        let policy = super::super::TurnPolicy::default();
        let spec = test_spec_for_config();
        let raw = provider_config_toml(&spec, &policy);
        let parsed: toml::Value = toml::from_str(&raw).expect("config.toml must parse");

        assert_eq!(parsed["model_context_window"].as_integer(), Some(1_000_000));
        assert_eq!(parsed["model_max_output_tokens"].as_integer(), Some(8192));
        assert_eq!(parsed["model_reasoning_effort"].as_str(), Some("high"));
        assert_eq!(parsed["model_reasoning_summary"].as_str(), Some("auto"));
        // Top-level, not swallowed by the provider table.
        assert!(parsed["model_providers"]["openpi"]
            .get("model_context_window")
            .is_none(), "capability keys must not land inside [model_providers.openpi]: {raw}");
    }

    /// A model that declares no reasoning gets codex's own default rather than a
    /// forced effort level — the switch has three states, not two.
    #[test]
    fn a_model_without_reasoning_leaves_codex_defaults_alone() {
        let policy = super::super::TurnPolicy::default();
        let mut spec = test_spec_for_config();
        spec.reasoning = false;
        let parsed: toml::Value =
            toml::from_str(&provider_config_toml(&spec, &policy)).expect("config.toml must parse");
        assert!(parsed.get("model_reasoning_effort").is_none());
        assert!(parsed.get("model_reasoning_summary").is_none());
        assert_eq!(parsed["model_context_window"].as_integer(), Some(1_000_000));
    }

    /// A changed window/budget must restart the app-server, or the running
    /// process keeps using the previous model's numbers.
    #[test]
    fn provider_signature_tracks_the_capability_metadata() {
        let policy = super::super::TurnPolicy::default();
        let base = test_spec_for_config();
        let mut wider = base.clone();
        wider.context_window = 200_000;
        let mut cheaper = base.clone();
        cheaper.max_tokens = 4096;
        let mut thinking = base.clone();
        thinking.reasoning = false;

        let sig = provider_signature(Some(&base), &policy);
        assert_ne!(sig, provider_signature(Some(&wider), &policy));
        assert_ne!(sig, provider_signature(Some(&cheaper), &policy));
        assert_ne!(sig, provider_signature(Some(&thinking), &policy));
        assert_eq!(sig, provider_signature(Some(&base), &policy));
    }

    #[test]
    fn command_item_maps_to_bash_tool_events() {
        let item = json!({
            "type": "commandExecution",
            "id": "item-1",
            "command": "ls -la",
            "aggregatedOutput": "total 0",
            "exitCode": 0,
            "status": "completed"
        });
        let start = tool_start_event(&item).unwrap();
        assert_eq!(start["type"], "tool_execution_start");
        assert_eq!(start["toolName"], "bash");
        assert_eq!(start["args"]["command"], "ls -la");

        let end = tool_end_event(&item).unwrap();
        assert_eq!(end["type"], "tool_execution_end");
        assert_eq!(end["isError"], false);
        assert!(end["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("total 0"));
    }

    #[test]
    fn failed_command_marks_the_tool_result_as_error() {
        let item = json!({
            "type": "commandExecution",
            "id": "i",
            "command": "false",
            "aggregatedOutput": "",
            "exitCode": 1
        });
        assert_eq!(tool_end_event(&item).unwrap()["isError"], true);
    }

    #[test]
    fn file_change_maps_to_apply_patch() {
        let item = json!({
            "type": "fileChange",
            "id": "p1",
            "changes": [{"path": "src/main.rs"}],
            "status": "completed"
        });
        assert_eq!(tool_start_event(&item).unwrap()["toolName"], "apply_patch");
        let (name, output, is_error) = tool_result_parts(&item);
        assert_eq!(name, "apply_patch");
        assert_eq!(output, "src/main.rs");
        assert!(!is_error);
    }

    #[test]
    fn non_tool_items_do_not_emit_tool_events() {
        let item = json!({"type": "agentMessage", "id": "m", "text": "hi"});
        assert!(tool_start_event(&item).is_none());
        assert!(tool_end_event(&item).is_none());
    }
}
