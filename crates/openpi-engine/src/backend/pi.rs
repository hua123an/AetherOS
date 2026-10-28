//! pi backend — a long-lived `pi --mode rpc` child per conversation.
//!
//! pi speaks JSONL on stdin/stdout: commands go in, `response` records and
//! session events come back (see `packages/coding-agent/docs/rpc.md`). Its
//! session events are already the vocabulary the desktop UI renders
//! (`message_update` + `assistantMessageEvent`, `tool_execution_*`), so the
//! adapter forwards them and only keeps the state OpenPI owns: the journal
//! (history + usage), cancellation, and the model selection.
//!
//! History lives in pi's own session file, pinned per OpenPI conversation in
//! `<openpi>/backends/pi/sessions.json`. That keeps multi-turn context exact
//! (tool calls, compaction, branch state) without replaying the journal — and
//! it survives a daemon restart, because the binding is on disk.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{mpsc, Mutex};
use tokio::task::JoinHandle;
use tracing::{debug, info, warn};

use super::{
    context_digest, emit, journal_pi_assistant, pi_tool_result_text, BackendRun, TurnReport,
    TurnRequest, TurnUsage,
};
use crate::backends::BackendPaths;
use crate::config::ModelConfig;
use crate::session_journal::SessionJournal;

/// How long pi gets to finish its own abort before the child is killed.
const ABORT_GRACE: Duration = Duration::from_secs(15);
/// How long a control command (`get_state`, `set_model`, …) may take.
const CONTROL_TIMEOUT: Duration = Duration::from_secs(30);
/// How long the *optional* thinking-level command may take.
///
/// Deliberately shorter than [`CONTROL_TIMEOUT`]: it carries no data the turn
/// needs, and a pi build that does not know `set_thinking_level` must not delay
/// a real prompt by the full control budget.
const THINKING_TIMEOUT: Duration = Duration::from_secs(5);
const STDERR_TAIL: usize = 4096;

static PROMPT_SEQ: AtomicU64 = AtomicU64::new(1);

pub struct PiRuntime {
    sessions: Mutex<HashMap<String, PiSession>>,
    bindings: Mutex<HashMap<String, String>>,
}

impl Default for PiRuntime {
    fn default() -> Self {
        Self::new()
    }
}

impl PiRuntime {
    pub fn new() -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
            bindings: Mutex::new(read_bindings()),
        }
    }

    pub async fn run_turn(&self, req: &TurnRequest) -> Result<BackendRun> {
        let paths = BackendPaths::resolve();
        let Some(bin) = paths.pi_bin.clone() else {
            return Ok(BackendRun::Unavailable(
                "pi backend binary not found (expected the bundled Resources/openpi/bin/pi \
                 or OPENPI_PI_BIN)"
                    .to_string(),
            ));
        };

        // One turn owns its session exclusively; a second prompt on the same
        // conversation is rejected up-front by the session manager.
        let cached = self.sessions.lock().await.remove(&req.session_id);
        let mut session = match cached {
            Some(session) if session.alive => session,
            _ => {
                let resume = self.bindings.lock().await.get(&req.session_id).cloned();
                match PiSession::spawn(&bin, &paths, req, resume.as_deref()).await {
                    Ok(session) => session,
                    Err(err) => {
                        return Ok(BackendRun::Unavailable(format!("spawn pi: {err:#}")));
                    }
                }
            }
        };

        let session_file = session.session_file.clone();
        let result = session.run(req).await;
        if session.alive {
            self.sessions
                .lock()
                .await
                .insert(req.session_id.clone(), session);
        }
        if let Some(file) = session_file {
            let mut bindings = self.bindings.lock().await;
            if bindings.get(&req.session_id) != Some(&file) {
                bindings.insert(req.session_id.clone(), file);
                let _ = write_bindings(&bindings);
            }
        }
        result
    }

    pub async fn abort(&self, session_id: &str) {
        let mut sessions = self.sessions.lock().await;
        if let Some(session) = sessions.get_mut(session_id) {
            if let Err(err) = session.send(json!({ "type": "abort" })).await {
                warn!("pi abort for {} failed: {err:#}", session_id);
            }
        }
    }

    pub async fn shutdown(&self) {
        let mut sessions = self.sessions.lock().await;
        for (id, mut session) in sessions.drain() {
            debug!("stopping pi session {id}");
            session.stop().await;
        }
    }
}

struct PiSession {
    child: Child,
    stdin: ChildStdin,
    rx: mpsc::Receiver<Value>,
    stderr_tail: Arc<Mutex<String>>,
    reader: JoinHandle<()>,
    stderr_task: JoinHandle<()>,
    /// `provider/model` pi currently has selected.
    model_key: String,
    /// Thinking level already applied to this pi process, so it is sent once per
    /// model selection instead of on every turn.
    thinking_level: Option<String>,
    session_file: Option<String>,
    alive: bool,
}

/// A dropped session must not leave the pi process running: it would keep
/// its session file locked and consume memory for a conversation nobody is
/// having any more.
impl Drop for PiSession {
    fn drop(&mut self) {
        self.alive = false;
        let _ = self.child.start_kill();
    }
}

impl PiSession {
    async fn spawn(
        bin: &Path,
        paths: &BackendPaths,
        req: &TurnRequest,
        resume_session_file: Option<&str>,
    ) -> Result<Self> {
        let sessions_dir = paths.pi_agent_dir.join("sessions");
        std::fs::create_dir_all(&sessions_dir)
            .with_context(|| format!("creating pi session dir {}", sessions_dir.display()))?;
        sync_pi_models(&paths.pi_agent_dir);

        let mut command = Command::new(bin);
        command
            .arg("--mode")
            .arg("rpc")
            .arg("--session-dir")
            .arg(&sessions_dir)
            .current_dir(&req.cwd)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        if !req.model.is_empty() {
            command.arg("--model").arg(&req.model);
            if !req.provider.is_empty() {
                command.arg("--provider").arg(&req.provider);
            }
        }
        // A freshly spawned pi has no history. Hand it the journal digest on the
        // *system* channel instead of prepending it to the user's message: the
        // transcript should show what the user typed, not a wall of machine
        // text attributed to them.
        if resume_session_file.is_none() {
            if let Some(digest) =
                context_digest(&req.session_id, req.policy.digest_budget_chars)
            {
                info!(
                    "pi joins session {} with a {} char digest on its system prompt",
                    req.session_id,
                    digest.chars().count()
                );
                command.arg("--append-system-prompt").arg(digest);
            }
        }
        for (key, value) in paths.pi_env() {
            command.env(key, value);
        }

        let mut child = command
            .spawn()
            .with_context(|| format!("spawning pi at {}", bin.display()))?;
        let stdin = child
            .stdin
            .take()
            .context("pi stdin was not captured (spawned without a pipe)")?;
        let stdout = child
            .stdout
            .take()
            .context("pi stdout was not captured (spawned without a pipe)")?;

        let (tx, rx) = mpsc::channel::<Value>(4096);
        let reader = tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if line.trim().is_empty() {
                    continue;
                }
                match serde_json::from_str::<Value>(&line) {
                    Ok(value) => {
                        if tx.send(value).await.is_err() {
                            break;
                        }
                    }
                    Err(_) => debug!("pi emitted a non-JSON line: {}", truncate(&line, 300)),
                }
            }
        });

        let mut session = Self {
            child,
            stdin,
            rx,
            stderr_tail: Arc::new(Mutex::new(String::new())),
            reader,
            stderr_task: tokio::spawn(async {}),
            // Deliberately empty: `--model`/`--provider` only pick the model,
            // they carry none of the spec's capability metadata. Starting
            // unselected guarantees the first turn pushes the whole
            // `set_model` payload (window, token budget, credentials) instead of
            // running one turn with whatever `~/.pi` happened to hold.
            model_key: String::new(),
            thinking_level: None,
            session_file: None,
            alive: true,
        };
        // Drain stderr so a chatty backend cannot fill the pipe; keep the tail
        // for error messages (a failed turn used to be unexplainable).
        session.attach_stderr();
        session
            .initialise(req, resume_session_file)
            .await
            .context("initialising pi rpc session")?;
        Ok(session)
    }

    fn attach_stderr(&mut self) {
        let Some(stderr) = self.child.stderr.take() else {
            return;
        };
        let tail = self.stderr_tail.clone();
        self.stderr_task = tokio::spawn(async move {
            let mut reader = BufReader::new(stderr);
            let mut chunk = [0u8; 2048];
            loop {
                match reader.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let text = String::from_utf8_lossy(&chunk[..n]).into_owned();
                        for line in text.lines() {
                            debug!("pi: {line}");
                        }
                        let mut guard = tail.lock().await;
                        guard.push_str(&text);
                        if guard.len() > STDERR_TAIL {
                            let cut = guard.len() - STDERR_TAIL;
                            let cut = next_char_boundary(&guard, cut);
                            *guard = guard[cut..].to_string();
                        }
                    }
                }
            }
        });
    }

    async fn initialise(&mut self, req: &TurnRequest, resume: Option<&str>) -> Result<()> {
        if let Some(path) = resume {
            if Path::new(path).exists() {
                match self.request(json!({ "type": "switch_session", "sessionPath": path })).await {
                    Ok(response) if response.get("success") == Some(&json!(true)) => {
                        info!("pi session resumed from {path}");
                    }
                    Ok(other) => warn!("pi refused to resume {path}: {other}"),
                    Err(err) => warn!("pi switch_session failed: {err:#}"),
                }
            }
        }
        if let Ok(state) = self.request(json!({ "type": "get_state" })).await {
            self.session_file = state
                .get("data")
                .and_then(|d| d.get("sessionFile"))
                .and_then(Value::as_str)
                .map(str::to_string);
        }
        // Keep the HUD's model label honest even when pi resolved a fuzzy id.
        let _ = req;
        Ok(())
    }

    /// Sends one command and waits for the `response` with the same id.
    async fn request(&mut self, command: Value) -> Result<Value> {
        self.request_with_timeout(command, CONTROL_TIMEOUT).await
    }

    /// Same, with an explicit deadline so an optional command cannot spend the
    /// whole control budget.
    async fn request_with_timeout(&mut self, mut command: Value, timeout: Duration) -> Result<Value> {
        let id = command
            .get("id")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| {
                let id = format!("openpi-ctl-{}", PROMPT_SEQ.fetch_add(1, Ordering::SeqCst));
                id
            });
        if let Some(obj) = command.as_object_mut() {
            obj.insert("id".into(), json!(id));
        }
        self.send(command).await?;
        let deadline = Instant::now() + timeout;
        loop {
            let Some(event) = self.recv_until(deadline).await? else {
                self.alive = false;
                bail!("pi exited while answering a control command: {}", self.stderr_snippet().await);
            };
            if event.get("type").and_then(Value::as_str) == Some("response")
                && event.get("id").and_then(Value::as_str) == Some(id.as_str())
            {
                if event.get("success").and_then(Value::as_bool) == Some(false) {
                    bail!(
                        "pi {} failed: {}",
                        event.get("command").and_then(Value::as_str).unwrap_or("command"),
                        event.get("error").and_then(Value::as_str).unwrap_or("unknown error")
                    );
                }
                return Ok(event);
            }
        }
    }

    async fn recv_until(&mut self, deadline: Instant) -> Result<Option<Value>> {
        match tokio::time::timeout_at(deadline.into(), self.rx.recv()).await {
            Ok(Some(value)) => Ok(Some(value)),
            Ok(None) => Ok(None),
            Err(_) => bail!("timed out waiting for a pi control response"),
        }
    }

    async fn send(&mut self, value: Value) -> Result<()> {
        let mut line = serde_json::to_vec(&value)?;
        line.push(b'\n');
        self.stdin.write_all(&line).await?;
        self.stdin.flush().await?;
        Ok(())
    }

    async fn stderr_snippet(&self) -> String {
        let tail = self.stderr_tail.lock().await;
        tail.trim().to_string()
    }

    async fn kill(&mut self) {
        self.alive = false;
        let _ = self.child.start_kill();
        let _ = self.child.wait().await;
        self.reader.abort();
        self.stderr_task.abort();
    }

    async fn stop(&mut self) {
        // Closing stdin is pi's orderly shutdown request.
        let _ = self.stdin.shutdown().await;
        match tokio::time::timeout(Duration::from_secs(5), self.child.wait()).await {
            Ok(_) => {}
            Err(_) => self.kill().await,
        }
        self.alive = false;
        self.reader.abort();
        self.stderr_task.abort();
    }

    async fn set_model(&mut self, req: &TurnRequest) -> Result<()> {
        let response = self.request(set_model_payload(req)).await?;
        self.model_key = req.model_label();
        // A different model may support different thinking levels, so the next
        // selection has to re-apply it instead of reusing the previous value.
        self.thinking_level = None;
        debug!("pi model selected: {}", summarize_model(&response));
        Ok(())
    }

    /// Best-effort: pi's thinking level follows the spec's `reasoning` flag.
    ///
    /// pi resolves nothing about reasoning from `set_model`, so the declared
    /// capability needs its own command (`set_thinking_level`). Failures are not
    /// worth failing the turn over — pi keeps whatever level it had — but they
    /// must not repeat every turn, so the attempted level is remembered either
    /// way and the warning fires once per selection.
    async fn apply_thinking_level(&mut self, req: &TurnRequest) {
        let Some(level) = thinking_level_for(req.spec.as_ref()) else {
            return;
        };
        if self.thinking_level.as_deref() == Some(level) {
            return;
        }
        self.thinking_level = Some(level.to_string());
        match self
            .request_with_timeout(set_thinking_level_payload(level), THINKING_TIMEOUT)
            .await
        {
            Ok(_) => debug!("pi thinking level set to {level}"),
            Err(err) => warn!(
                "pi refused the `{level}` thinking level ({err:#}); keeping pi's own setting \
                 — the model's declared `reasoning` flag has no effect on this build"
            ),
        }
    }

    /// Runs the prompt and pumps pi's session events into OpenPI's event bus.
    async fn run(&mut self, req: &TurnRequest) -> Result<BackendRun> {
        let mut journal = SessionJournal::open(&req.session_id);
        if self.model_key != req.model_label() && !req.model.is_empty() {
            match self.set_model(req).await {
                // The declared capabilities ride the same selection: window and
                // token budget in `set_model`, thinking level right after it.
                Ok(()) => self.apply_thinking_level(req).await,
                // A model mismatch is not worth failing the turn over: pi keeps
                // whatever it had selected.
                Err(err) => warn!("pi set_model failed, keeping previous model: {err:#}"),
            }
        }

        // A freshly spawned pi has no history; hand it the transcript so a
        // backend switch (or a lost session binding) does not silently forget
        // the conversation.
        // The handoff digest already rode out on pi's system prompt when the
        // process was spawned, so the user's message carries only what the user
        // typed plus the runtime facts.
        let prompt = super::prompt_for_backend(req, super::BackendKind::Pi);

        let prompt_id = format!("openpi-turn-{}", PROMPT_SEQ.fetch_add(1, Ordering::SeqCst));
        self.send(json!({
            "id": prompt_id,
            "type": "prompt",
            "message": prompt,
        }))
        .await?;

        let mut accepted = false;
        let mut aborted = false;
        let mut text = String::new();
        let mut abort_deadline: Option<Instant> = None;
        // L3 policy plane: TurnGuard's budgets now gate pi turns too.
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
                    "pi turn hit the {}s time budget for {}",
                    req.policy.time_budget_secs, req.session_id
                );
                aborted = true;
                budget_note = Some(format!(
                    "[OpenPI Guard: time budget of {}s reached]",
                    req.policy.time_budget_secs
                ));
                let _ = self.send(json!({ "type": "abort" })).await;
                abort_deadline = Some(Instant::now() + ABORT_GRACE);
            }
            if req.cancel.is_cancelled() && abort_deadline.is_none() {
                info!("pi turn cancelled for {}: sending abort", req.session_id);
                aborted = true;
                let _ = self.send(json!({ "type": "abort" })).await;
                abort_deadline = Some(Instant::now() + ABORT_GRACE);
            }

            let next = match abort_deadline {
                Some(deadline) => {
                    match tokio::time::timeout_at(deadline.into(), self.rx.recv()).await {
                        Ok(value) => value,
                        Err(_) => {
                            warn!(
                                "pi did not settle within {}s of abort; killing the child",
                                ABORT_GRACE.as_secs()
                            );
                            let _ = self.kill().await;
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
                    }
                }
                // Cancellation must interrupt the wait itself: the turn would
                // otherwise sit here until pi produced another event, and an
                // idle turn never does.
                None => tokio::select! {
                    _ = req.cancel.cancelled() => continue,
                    value = self.rx.recv() => value,
                },
            };

            let Some(event) = next else {
                self.alive = false;
                if !accepted {
                    return Ok(BackendRun::Unavailable(format!(
                        "pi exited before accepting the prompt: {}",
                        self.stderr_snippet().await
                    )));
                }
                bail!(
                    "pi exited mid-turn ({} chars produced): {}",
                    text.chars().count(),
                    self.stderr_snippet().await
                );
            };

            match event.get("type").and_then(Value::as_str).unwrap_or("") {
                "response" => {
                    if event.get("id").and_then(Value::as_str) == Some(prompt_id.as_str()) {
                        if event.get("success").and_then(Value::as_bool) == Some(false) {
                            bail!(
                                "pi rejected the prompt: {}",
                                event.get("error").and_then(Value::as_str).unwrap_or("unknown")
                            );
                        }
                        accepted = true;
                        let disposition = event
                            .get("data")
                            .and_then(|d| d.get("disposition"))
                            .and_then(Value::as_str)
                            .unwrap_or("started");
                        if disposition == "handled" {
                            // A slash command or extension consumed it; no run.
                            if let Some(note) = &budget_note {
                                text.push_str("\n\n");
                                text.push_str(note);
                            }
                            return Ok(BackendRun::Completed(TurnReport {
                                text,
                                aborted,
                                usage: TurnUsage {
                                    tool_calls,
                                    duration_ms: started.elapsed().as_millis() as u64,
                                    model: Some(req.model.clone()),
                                    ..usage
                                },
                            }));
                        }
                    }
                }
                "agent_settled" => {
                    aborted |= event
                        .get("aborted")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    if let Ok(state) = self.request(json!({ "type": "get_state" })).await {
                        if let Some(file) = state
                            .get("data")
                            .and_then(|d| d.get("sessionFile"))
                            .and_then(Value::as_str)
                        {
                            self.session_file = Some(file.to_string());
                        }
                    }
                    if let Some(note) = &budget_note {
                        if !text.is_empty() {
                            text.push_str("\n\n");
                        }
                        text.push_str(note);
                    }
                    return Ok(BackendRun::Completed(TurnReport {
                        text,
                        aborted,
                        usage: TurnUsage {
                            tool_calls,
                            duration_ms: started.elapsed().as_millis() as u64,
                            model: Some(req.model.clone()),
                            ..usage
                        },
                    }));
                }
                "message_end" => {
                    if let Some(message) = event.get("message") {
                        if message.get("role").and_then(Value::as_str) == Some("assistant") {
                            usage.absorb(message);
                            journal_pi_assistant(&mut journal, req, message);
                            if let Some(chunk) = assistant_text(message) {
                                if !chunk.is_empty() {
                                    if !text.is_empty() {
                                        text.push_str("\n\n");
                                    }
                                    text.push_str(&chunk);
                                }
                            }
                            emit(req, event);
                            continue;
                        }
                    }
                    emit(req, event);
                }
                "tool_execution_end" => {
                    let call_id = event
                        .get("toolCallId")
                        .and_then(Value::as_str)
                        .unwrap_or("call");
                    let tool_name = event
                        .get("toolName")
                        .and_then(Value::as_str)
                        .unwrap_or("tool");
                    let (output, is_error) = pi_tool_result_text(&event);
                    let _ = journal.append_tool_result(call_id, tool_name, &output, is_error);
                    emit(req, event);
                }
                "tool_execution_start" => {
                    tool_calls += 1;
                    if req.policy.max_tool_calls > 0
                        && tool_calls > req.policy.max_tool_calls
                        && abort_deadline.is_none()
                    {
                        warn!(
                            "pi turn hit the {}-tool budget for {}",
                            req.policy.max_tool_calls, req.session_id
                        );
                        aborted = true;
                        budget_note = Some(format!(
                            "[OpenPI Guard: tool budget of {} reached]",
                            req.policy.max_tool_calls
                        ));
                        let _ = self.send(json!({ "type": "abort" })).await;
                        abort_deadline = Some(Instant::now() + ABORT_GRACE);
                    }
                    emit(req, event);
                }
                // Turn/lifecycle records are OpenPI's to synthesise: forwarding
                // pi's would either double the HUD's turn or fake a settle.
                "turn_start" | "turn_end" | "agent_start" | "agent_end" => {}
                _ => emit(req, event),
            }
        }
    }
}

fn assistant_text(message: &Value) -> Option<String> {
    let blocks = message.get("content")?.as_array()?;
    let text = blocks
        .iter()
        .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
        .filter_map(|b| b.get("text").and_then(Value::as_str))
        .collect::<Vec<_>>()
        .join("\n");
    Some(text)
}

fn summarize_model(response: &Value) -> String {
    response
        .get("data")
        .and_then(|d| d.get("id"))
        .and_then(Value::as_str)
        .unwrap_or("model")
        .to_string()
}

fn truncate(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    text.chars().take(max).collect::<String>() + "…"
}

fn next_char_boundary(text: &str, mut index: usize) -> usize {
    while index < text.len() && !text.is_char_boundary(index) {
        index += 1;
    }
    index
}

/// pi reads models from `PI_CODING_AGENT_DIR/models.json`. OpenPI already keeps
/// an OpenAI-compatible catalog in `<openpi>/agent/models.json`, so mirror it
/// instead of asking the user to configure the same providers twice.
fn sync_pi_models(pi_agent_dir: &Path) {
    let source = crate::config::agent_dir().join("models.json");
    let Ok(raw) = std::fs::read(&source) else {
        return;
    };
    let target = pi_agent_dir.join("models.json");
    if let Ok(existing) = std::fs::read(&target) {
        if existing == raw {
            return;
        }
    }
    if let Err(err) = std::fs::write(&target, &raw) {
        warn!(
            "could not mirror models.json into the pi home ({}): {err}",
            target.display()
        );
    } else {
        info!("mirrored OpenPI models.json into the pi backend home");
    }
}

fn bindings_path() -> PathBuf {
    crate::config::openpi_dir()
        .join("backends")
        .join("pi")
        .join("sessions.json")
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

/// The `set_model` payload for this turn's spec — pi's half of the model plane.
///
/// pi's canonical `set_model` takes `provider`/`modelId` only; OpenPI extends it
/// with the resolved `ModelConfig` (L1 model plane, docs/unified-abstraction-plan.md
/// §P1) so pi never needs its own credential store. The capability metadata is
/// part of that extension and is what makes the *same* `models.json` entry budget
/// and window identically here and in native (docs/backend-abstraction-gaps.md A4):
///
/// * `contextWindow` → pi's own auto-compaction threshold,
/// * `maxTokens` → the output cap of every request this turn issues.
///
/// Older pi builds ignore the additive fields, which is why
/// [`super::ModelCapabilities::for_kind`] names this payload as the channel.
pub(crate) fn set_model_payload(req: &TurnRequest) -> Value {
    let mut payload = json!({
        "type": "set_model",
        "provider": req.provider,
        "modelId": req.model,
    });
    if let Some(spec) = &req.spec {
        payload["baseUrl"] = json!(spec.base_url);
        payload["apiKey"] = json!(spec.api_key);
        // A zero window/budget is not a declaration, it is a hole in the
        // config: sending it would let pi cap the output at nothing.
        if spec.context_window > 0 {
            payload["contextWindow"] = json!(spec.context_window);
        }
        if spec.max_tokens > 0 {
            payload["maxTokens"] = json!(spec.max_tokens);
        }
    }
    payload
}

/// The thinking level OpenPI asks pi for, given the declared model.
///
/// `ModelConfig.reasoning` is a switch, not a level: `true` asks for pi's
/// `high` level (the same name native's reasoning sampling preset uses, see
/// `llm_client::is_reasoning_model`), `false` asks for `off`. `None` — a turn
/// with no resolved spec — leaves pi's own setting alone, which keeps callers
/// that declare nothing on exactly the behaviour they had before.
pub(crate) fn thinking_level_for(spec: Option<&ModelConfig>) -> Option<&'static str> {
    spec.map(|spec| if spec.reasoning { "high" } else { "off" })
}

fn set_thinking_level_payload(level: &str) -> Value {
    json!({ "type": "set_thinking_level", "level": level })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backend::TurnPolicy;

    fn spec_with(context_window: usize, max_tokens: usize, reasoning: bool) -> ModelConfig {
        ModelConfig {
            id: "claude-sonnet-4".into(),
            name: None,
            provider: "gateway".into(),
            base_url: "https://relay.example.test/v1".into(),
            api_key: "sk-secret-do-not-leak".into(),
            context_window,
            max_tokens,
            reasoning,
            sampling_params_by_thinking_level: None,
            prompt_cache: crate::config::PromptCacheMode::Auto,
        }
    }

    fn request_for(spec: Option<ModelConfig>) -> TurnRequest {
        let (tx, _rx) = tokio::sync::broadcast::channel(8);
        TurnRequest {
            session_id: "s".into(),
            cwd: ".".into(),
            prompt: "hi".into(),
            images: Vec::new(),
            provider: "gateway".into(),
            model: "claude-sonnet-4".into(),
            spec,
            policy: TurnPolicy::default(),
            cancel: tokio_util::sync::CancellationToken::new(),
            event_tx: tx,
        }
    }

    /// A4: the declared token budget and window have to reach pi, not just the
    /// model id — otherwise the same `models.json` entry caps output differently
    /// here than in native.
    #[test]
    fn set_model_payload_carries_the_spec_budget_and_window() {
        let req = request_for(Some(spec_with(200_000, 16_384, true)));
        let payload = set_model_payload(&req);
        assert_eq!(payload["type"], "set_model");
        assert_eq!(payload["provider"], "gateway");
        assert_eq!(payload["modelId"], "claude-sonnet-4");
        assert_eq!(payload["maxTokens"], 16_384);
        assert_eq!(payload["contextWindow"], 200_000);
        // The credential rides the same payload (L1 plane); it must never be an
        // empty-string placeholder that would wipe pi's own auth setup.
        assert_eq!(payload["apiKey"], "sk-secret-do-not-leak");
    }

    /// A turn with no resolved spec declares nothing: no zeroed cap, no zeroed
    /// window, so pi keeps its own numbers (the pre-A4 behaviour).
    #[test]
    fn set_model_payload_without_a_spec_forwards_only_the_ids() {
        let payload = set_model_payload(&request_for(None));
        assert_eq!(payload["type"], "set_model");
        assert!(payload.get("maxTokens").is_none(), "{payload}");
        assert!(payload.get("contextWindow").is_none(), "{payload}");
        assert!(payload.get("apiKey").is_none(), "{payload}");
    }

    /// A declared `0` is a config hole, not a declaration.
    #[test]
    fn set_model_payload_never_sends_a_zero_budget() {
        let payload = set_model_payload(&request_for(Some(spec_with(0, 0, false))));
        assert!(payload.get("maxTokens").is_none(), "{payload}");
        assert!(payload.get("contextWindow").is_none(), "{payload}");
    }

    /// A4: the reasoning switch needs its own command — pi resolves nothing
    /// about thinking from `set_model`.
    #[test]
    fn thinking_level_follows_the_declared_reasoning_flag() {
        assert_eq!(thinking_level_for(Some(&spec_with(200_000, 8_192, true))), Some("high"));
        assert_eq!(thinking_level_for(Some(&spec_with(200_000, 8_192, false))), Some("off"));
        // Nothing declared → leave pi's own setting alone (no behaviour change
        // for callers that were fine before).
        assert_eq!(thinking_level_for(None), None);
        assert_eq!(set_thinking_level_payload("high")["type"], "set_thinking_level");
        assert_eq!(set_thinking_level_payload("high")["level"], "high");
    }

    #[test]
    fn assistant_text_joins_text_blocks_only() {
        let message = json!({
            "role": "assistant",
            "content": [
                {"type": "thinking", "thinking": "hmm"},
                {"type": "text", "text": "hello"},
                {"type": "toolCall", "id": "t", "name": "bash", "arguments": {}}
            ]
        });
        assert_eq!(assistant_text(&message).unwrap(), "hello");
        assert_eq!(assistant_text(&json!({"content": []})).unwrap(), "");
    }

    #[test]
    fn truncate_respects_characters() {
        assert_eq!(truncate("abc", 5), "abc");
        assert_eq!(truncate("错误错误", 2), "错误…");
    }

    #[test]
    fn next_char_boundary_never_splits_a_character() {
        let text = "错误";
        let idx = next_char_boundary(text, 1);
        assert!(text.is_char_boundary(idx));
        assert_eq!(&text[idx..], "误");
    }
}
