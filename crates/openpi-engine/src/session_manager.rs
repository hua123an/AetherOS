use anyhow::Result;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::{broadcast, Mutex};
use tokio_util::sync::CancellationToken;
use tracing::{info, warn};

use crate::agent_loop::AgentLoop;
use crate::backend::{BackendRuntime, TurnImage};
use crate::config::EngineConfig;
use crate::session_journal::SessionJournal;
use crate::tool_registry::ToolRegistry;

struct ActiveSessionState {
    cancel_token: CancellationToken,
    model: Option<String>,
    turn_id: u64,
}

/// The per-turn knobs that are not the message itself.
///
/// Bundled rather than passed one by one: `prompt` already takes the four
/// identifying arguments, and the knobs keep growing (images, read-only, tool
/// limit). `Default` is "an ordinary interactive turn".
#[derive(Default, Clone, Copy)]
pub struct PromptOptions<'a> {
    /// Images attached to this turn, in the order the user added them.
    ///
    /// They reach the model as `image_url` parts *and* are journaled by the
    /// loop (`SessionJournal::append_user_message_with_images`, capped), so a
    /// replay after a restart still has the pictures instead of a text-only
    /// ghost of the turn. Only a backend declaring
    /// `BackendCapabilities::image_attachments` consumes them; the text-only
    /// adapters report the drop (`backend::report_dropped_images`) instead of
    /// losing it silently.
    pub images: &'a [TurnImage],
    /// Subagent / sandboxed runs narrow the tool registry to read-only tools.
    pub read_only: bool,
    /// Caps this turn's tool budget below the configured limit.
    pub tool_limit: Option<usize>,
}

#[derive(Clone)]
pub struct EngineSessionManager {
    agent_loop: Arc<AgentLoop>,
    backends: Arc<BackendRuntime>,
    active_sessions: Arc<Mutex<HashMap<String, ActiveSessionState>>>,
    turn_counter: Arc<std::sync::atomic::AtomicU64>,
    shutting_down: Arc<std::sync::atomic::AtomicBool>,
}

impl EngineSessionManager {
    pub fn new(
        config: EngineConfig,
        tool_registry: ToolRegistry,
        event_tx: broadcast::Sender<(String, Value)>,
    ) -> Self {
        // One runtime for the whole daemon: backend child processes (pi RPC,
        // codex app-server) outlive a single turn, so their registry must be
        // shared with every per-turn `AgentLoop`.
        let backends = Arc::new(BackendRuntime::new());
        Self {
            agent_loop: Arc::new(AgentLoop::with_runtime(
                config,
                tool_registry,
                event_tx,
                backends.clone(),
            )),
            backends,
            active_sessions: Arc::new(Mutex::new(HashMap::new())),
            turn_counter: Arc::new(std::sync::atomic::AtomicU64::new(1)),
            shutting_down: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        }
    }

    pub async fn is_running(&self, session_id: &str) -> bool {
        self.active_sessions.lock().await.contains_key(session_id)
    }

    pub async fn cancellation_token(&self, session_id: &str) -> Option<CancellationToken> {
        self.active_sessions
            .lock()
            .await
            .get(session_id)
            .map(|s| s.cancel_token.clone())
    }

    pub async fn abort(&self, session_id: &str) -> Result<()> {
        if let Some(state) = self.active_sessions.lock().await.get(session_id) {
            info!("Aborting engine execution for session {}", session_id);
            state.cancel_token.cancel();
        }
        // Cancelling the token stops the native loop; an external backend needs
        // its own interrupt (pi `abort`, codex `turn/interrupt`).
        self.backends.abort(session_id).await;
        Ok(())
    }

    pub async fn abort_and_wait(&self, session_id: &str) -> Result<()> {
        self.abort(session_id).await?;
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while self.is_running(session_id).await {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .map_err(|_| anyhow::anyhow!("previous turn did not stop; refusing overlapping execution"))
    }

    /// Cancelling a token is not a cleanup barrier: wait for tool futures to
    /// unwind (and their process-group guards to run) before process exit.
    pub async fn shutdown_and_wait(&self) -> Result<()> {
        {
            let active = self.active_sessions.lock().await;
            self.shutting_down
                .store(true, std::sync::atomic::Ordering::SeqCst);
            for state in active.values() {
                state.cancel_token.cancel();
            }
        }
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while !self.active_sessions.lock().await.is_empty() {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .map_err(|_| anyhow::anyhow!("timed out waiting for Agent shutdown cleanup"))?;
        // Stop backend child processes (pi RPC children, codex app-server).
        self.backends.shutdown().await;
        Ok(())
    }

    pub async fn set_model(&self, session_id: &str, provider: &str, model: &str, name: &str) {
        let model_str = if provider.is_empty() {
            model.to_string()
        } else {
            format!("{}/{}", provider, model)
        };
        if let Some(state) = self.active_sessions.lock().await.get_mut(session_id) {
            state.model = Some(model_str);
        }
        let _ = SessionJournal::open(session_id).append_model_change(provider, model, name);
    }

    pub fn reload_config(&self) -> Result<()> {
        self.agent_loop.reload_config()
    }

    pub async fn prompt(
        &self,
        session_id: &str,
        message: &str,
        cwd: &str,
        model_override: Option<&str>,
    ) -> Result<()> {
        self.prompt_with(session_id, message, cwd, model_override, PromptOptions::default())
            .await
    }

    /// `prompt` for a multimodal turn. Images are dropped by the text-only
    /// adapters (pi / codex) and reported there, never silently.
    pub async fn prompt_with_images(
        &self,
        session_id: &str,
        message: &str,
        images: &[TurnImage],
        cwd: &str,
        model_override: Option<&str>,
    ) -> Result<()> {
        self.prompt_with(
            session_id,
            message,
            cwd,
            model_override,
            PromptOptions {
                images,
                ..PromptOptions::default()
            },
        )
        .await
    }

    pub async fn prompt_with_policy(
        &self,
        session_id: &str,
        message: &str,
        cwd: &str,
        model_override: Option<&str>,
        read_only: bool,
        tool_limit: Option<usize>,
    ) -> Result<()> {
        self.prompt_with(
            session_id,
            message,
            cwd,
            model_override,
            PromptOptions {
                read_only,
                tool_limit,
                ..PromptOptions::default()
            },
        )
        .await
    }

    pub async fn prompt_with(
        &self,
        session_id: &str,
        message: &str,
        cwd: &str,
        model_override: Option<&str>,
        options: PromptOptions<'_>,
    ) -> Result<()> {
        let PromptOptions {
            images,
            read_only,
            tool_limit,
        } = options;
        if self.shutting_down.load(std::sync::atomic::Ordering::SeqCst) {
            anyhow::bail!("engine is shutting down; refusing new execution");
        }
        let mut config = EngineConfig::load()?;
        if config.global_kill_switch {
            anyhow::bail!("global kill switch is enabled");
        }
        if let Some(limit) = tool_limit {
            config.tool_call_limit = if config.tool_call_limit == 0 {
                limit
            } else {
                config.tool_call_limit.min(limit)
            };
        }
        let cancel_token = CancellationToken::new();
        let turn_id = self
            .turn_counter
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        {
            let mut active = self.active_sessions.lock().await;
            if self.shutting_down.load(std::sync::atomic::Ordering::SeqCst) {
                anyhow::bail!("engine is shutting down; refusing new execution");
            }
            if active.contains_key(session_id) {
                anyhow::bail!("session '{}' already has a running turn; abort it before sending another prompt", session_id);
            }
            active.insert(
                session_id.to_string(),
                ActiveSessionState {
                    cancel_token: cancel_token.clone(),
                    model: model_override.map(str::to_string),
                    turn_id,
                },
            );
        }
        // A per-turn event channel makes stale/background events identifiable and
        // gives this manager sole ownership of terminal events, including early errors.
        let (turn_tx, mut turn_rx) = broadcast::channel::<(String, Value)>(16384);
        let loop_runner = AgentLoop::with_runtime(
            config,
            self.agent_loop
                .tool_registry
                .clone()
                .with_read_only(read_only),
            turn_tx,
            self.backends.clone(),
        );
        let public_tx = self.agent_loop.event_tx.clone();
        let public_forward = public_tx.clone();
        let (done_tx, mut done_rx) = tokio::sync::oneshot::channel::<()>();
        let forward = tokio::spawn(async move {
            loop {
                let event = tokio::select! {
                    biased;
                    ev = turn_rx.recv() => match ev { Ok(ev) => Some(ev), Err(broadcast::error::RecvError::Lagged(_)) => continue, Err(_) => None },
                    _ = &mut done_rx => None,
                };
                let Some((sid, mut ev)) = event else {
                    break;
                };
                if matches!(
                    ev.get("type").and_then(Value::as_str),
                    Some("turn_end" | "agent_settled")
                ) {
                    continue;
                }
                if let Some(obj) = ev.as_object_mut() {
                    obj.insert("turnId".into(), json!(turn_id));
                }
                let _ = public_forward.send((sid, ev));
            }
        });
        let sid = session_id.to_string();
        let msg = message.to_string();
        let images = images.to_vec();
        let cwd_str = cwd.to_string();
        let model = model_override.map(str::to_string);
        let active_map = self.active_sessions.clone();
        tokio::spawn(async move {
            let future = loop_runner.run_turn(
                &sid,
                &msg,
                &images,
                &cwd_str,
                model.as_deref(),
                cancel_token.clone(),
            );
            tokio::pin!(future);
            let mut watchdog = tokio::time::interval(std::time::Duration::from_millis(100));
            let res = loop {
                tokio::select! {
                    res = &mut future => break res,
                    _ = watchdog.tick() => {
                        if EngineConfig::load().map(|c| c.global_kill_switch).unwrap_or(true) { cancel_token.cancel(); }
                    }
                }
            };
            let _ = done_tx.send(());
            let _ = forward.await;
            let failed = res.is_err();
            if let Err(e) = res {
                warn!("Native engine error during turn for {}: {}", sid, e);
                let _ = public_tx.send((
                    sid.clone(),
                    json!({"type":"stream_error", "error":e.to_string(), "turnId":turn_id}),
                ));
            }
            let status = if cancel_token.is_cancelled() {
                "cancelled"
            } else if failed {
                "failed"
            } else {
                "succeeded"
            };
            // Keep the slot reserved until terminal events have been published.
            // A waiter/new prompt must not race ahead of the previous turn's result.
            let mut active = active_map.lock().await;
            let _ = public_tx.send((
                sid.clone(),
                json!({"type":"turn_end", "turnId":turn_id, "status":status}),
            ));
            let _ = public_tx.send((
                sid.clone(),
                json!({"type":"agent_settled", "turnId":turn_id, "status":status}),
            ));
            if active.get(&sid).map(|s| s.turn_id) == Some(turn_id) {
                active.remove(&sid);
            }
        });
        Ok(())
    }
}
