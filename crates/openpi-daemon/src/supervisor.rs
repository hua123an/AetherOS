use openpi_engine::config::{default_project_workspace, is_forbidden_workspace_dir};
use openpi_proto::{SessionInfo, SessionMode};
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, Mutex};
use tokio_util::sync::CancellationToken;

use crate::follow_up_queue::{
    plan_follow_up, EnqueueOutcome, FollowUpAction, FollowUpQueue, QueuedTurn,
    MAX_PENDING_FOLLOW_UPS,
};
use crate::follow_up_store::FollowUpStore;

pub fn openpi_dir() -> PathBuf {
    if let Ok(p) = std::env::var("OPENPI_DIR") {
        PathBuf::from(p)
    } else {
        let home = std::env::var("HOME")
            .or_else(|_| std::env::var("USERPROFILE"))
            .unwrap_or_else(|_| ".".into());
        PathBuf::from(home).join(".openpi")
    }
}

pub fn instances_path() -> PathBuf {
    openpi_dir().join("instances.json")
}

pub fn sessions_dir() -> PathBuf {
    openpi_dir().join("sessions")
}

pub fn find_session_file(sid: &str) -> PathBuf {
    let direct = sessions_dir().join(format!("{}.jsonl", sid));
    if direct.exists() {
        return direct;
    }
    let agent_sessions = openpi_dir().join("agent").join("sessions");
    if agent_sessions.exists() {
        if let Ok(entries) = std::fs::read_dir(&agent_sessions) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    if let Ok(files) = std::fs::read_dir(&p) {
                        for f in files.flatten() {
                            let fp = f.path();
                            if let Some(name) = fp.file_name().and_then(|n| n.to_str()) {
                                if name.contains(sid) && name.ends_with(".jsonl") {
                                    return fp;
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    direct
}

type PendingMap = Arc<Mutex<HashMap<String, tokio::sync::oneshot::Sender<Result<Value, String>>>>>;

/// One error message for both ways a full follow-up queue is reached (the
/// planner's pre-check and the enqueue itself), because a caller must never have
/// to read two different phrasings of "your 追问 was not accepted".
fn full_follow_up_queue_error(session_id: &str, capacity: usize) -> anyhow::Error {
    anyhow::anyhow!(
        "follow-up queue for session {} is full ({} pending); wait for the running turn to finish, or abort it",
        session_id,
        capacity
    )
}

/// How often the follow-up safety net looks at the queues (gap D4, item 2).
///
/// Settle events are the fast path: when a turn ends normally the drain starts
/// the next 追问 immediately, so this interval is on no latency-critical path —
/// it only bounds how long a follow-up can sit when the settle never arrives
/// (backend process crash, a `Lagged` broadcast, a turn that dies before
/// `agent_settled`).
///
/// 30 seconds because:
/// - it is well under the time a user needs to notice that a 追问 "never ran"
///   (a minute or two of staring at the chat), so the safety net still feels
///   like a correction rather than a lost message;
/// - it is longer than a healthy turn spends between "queue non-empty" and its
///   own settle, so a sweep practically never competes with the fast path;
/// - two passes a minute cost one mutex acquisition and one map walk each, and
///   nothing at all while every queue is empty — cheap enough to keep for the
///   lifetime of the daemon.
const FOLLOW_UP_SWEEP_INTERVAL: Duration = Duration::from_secs(30);

/// How long the sweep waits before retrying a session whose parked follow-up it
/// could not start (missing provider, kill switch, config being rewritten…).
///
/// Retrying every tick would turn one broken session into a `warn!` plus a
/// `follow_up_failed` event twice a minute, forever. Ten minutes still lets a
/// config fix take effect without restarting the daemon.
const STALLED_FOLLOW_UP_RETRY: Duration = Duration::from_secs(600);

/// How long a session may keep refusing to start its parked follow-ups before
/// the sweep says something about it. Said once per stuck episode, with the
/// pending count and the elapsed time, so a stuck session is visible without
/// being noisy.
const STALLED_FOLLOW_UP_WARN_AFTER: Duration = Duration::from_secs(300);

/// Bookkeeping for a session the sweep has not managed to start yet.
///
/// `warned` makes the "this session is stuck" report one-shot: it exists so a
/// user finds out, and so the log does not.
#[derive(Debug)]
struct StalledFollowUps {
    /// When the sweep first failed to start this session's queue.
    since: Instant,
    /// Last start attempt, which paces [`STALLED_FOLLOW_UP_RETRY`].
    last_attempt: Instant,
    /// Whether the one-shot `warn!` for this episode already went out.
    warned: bool,
}

impl StalledFollowUps {
    fn new(now: Instant) -> Self {
        Self {
            since: now,
            last_attempt: now,
            warned: false,
        }
    }

    fn ready_to_retry(&self) -> bool {
        self.last_attempt.elapsed() >= STALLED_FOLLOW_UP_RETRY
    }
}

/// What one drain attempt did.
///
/// The callers need to tell "started" apart from "tried and failed" for exactly
/// one reason: a settle-driven drain must warn on every failure (a turn the
/// user is waiting for did not run), while the sweep retries the same failure
/// every tick and would otherwise repeat that warning — and its
/// `follow_up_failed` event — until someone notices. Nothing about the drain
/// itself changes: the queue, the locks and the hand-off stay in one place.
#[derive(Debug)]
enum DrainOutcome {
    /// Nothing was parked any more by the time the queue lock was taken.
    Idle,
    /// The head of the queue was handed to the engine.
    Started,
    /// A turn is still running, so the queue stays parked.
    StillRunning,
    /// The engine refused the turn; it is back at the head of the queue (and
    /// back on disk). Carries the reason for whichever caller logs it.
    StartFailed(anyhow::Error),
}

pub struct ManagedSession {
    pub info: SessionInfo,
    pub pending: PendingMap,
}

#[derive(Clone)]
pub struct Supervisor {
    sessions: Arc<Mutex<HashMap<String, ManagedSession>>>,
    /// Gap D4: `follow_up` frames that arrived while their session was busy.
    /// Keyed by session, bounded per session by
    /// [`crate::follow_up_queue::MAX_PENDING_FOLLOW_UPS`], drained when the
    /// running turn settles.
    follow_ups: Arc<Mutex<HashMap<String, FollowUpQueue>>>,
    /// Gap D4c: the disk mirror of `follow_ups`. A restart inside the parking
    /// window used to delete 追问 the RPC had already answered "queued" for.
    follow_up_store: FollowUpStore,
    /// Cancels [`Supervisor::run_follow_up_sweep`]. `shutdown_all` fires it so
    /// the safety net cannot outlive the daemon (or a finished test).
    follow_up_sweep_cancel: CancellationToken,
    /// Handle of the sweep task `new()` started, so shutdown can wait for it
    /// instead of asserting it stopped.
    follow_up_sweep_task: Arc<std::sync::Mutex<Option<tokio::task::JoinHandle<()>>>>,
    /// Sessions the sweep has not managed to start, keyed by session. Bounded by
    /// "sessions that currently refuse to start", and cleared the moment one
    /// progresses again (see `StalledFollowUps`).
    stalled_follow_ups: Arc<Mutex<HashMap<String, StalledFollowUps>>>,
    pub event_tx: broadcast::Sender<(String, Value)>,
    pub jev: Arc<openpi_jev::JevCoordinator>,
    pub memory: Arc<openpi_memory::CodebaseMemoryManager>,
    pub pi_cli_path: Arc<tokio::sync::RwLock<String>>,
    pub engine: Arc<openpi_engine::EngineSessionManager>,
    pub gateway: Arc<crate::gateway::ExecutionGateway>,
    pub event_bus: Arc<crate::event_bus::EventBus>,
    pub attribution: Arc<openpi_safety::attribution::PreferenceManager>,
}

impl Supervisor {
    pub fn new() -> Self {
        let (event_tx, _) = broadcast::channel(16384);
        let mut map = HashMap::new();
        let path = instances_path();
        if path.exists() {
            if let Ok(content) = std::fs::read_to_string(&path) {
                if let Ok(records) = serde_json::from_str::<Vec<SessionInfo>>(&content) {
                    for mut r in records {
                        if r.in_memory == Some(true) {
                            continue;
                        }
                        r.running = false;
                        map.insert(
                            r.session_id.clone(),
                            ManagedSession {
                                info: r,
                                pending: Arc::new(Mutex::new(HashMap::new())),
                            },
                        );
                    }
                }
            }
        }

        // Auto-discover session files in ~/.openpi/sessions and ~/.openpi/agent/sessions/**
        let scan_dirs = vec![sessions_dir(), openpi_dir().join("agent").join("sessions")];
        for base_dir in scan_dirs {
            if !base_dir.exists() {
                continue;
            }
            let mut stack = vec![base_dir];
            while let Some(dir) = stack.pop() {
                if let Ok(entries) = std::fs::read_dir(&dir) {
                    for entry in entries.flatten() {
                        let p = entry.path();
                        if p.is_dir() {
                            stack.push(p);
                        } else if p.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                            if let Some(stem) = p.file_stem().and_then(|s| s.to_str()) {
                                let sid = if let Some((_, uuid_part)) = stem.split_once('_') {
                                    uuid_part.to_string()
                                } else {
                                    stem.to_string()
                                };
                                if !map.contains_key(&sid) {
                                    if let Some(info) = Self::inspect_session_file(&p, &sid) {
                                        map.insert(
                                            sid.clone(),
                                            ManagedSession {
                                                info,
                                                pending: Arc::new(Mutex::new(HashMap::new())),
                                            },
                                        );
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        // Auto-summarize any session that has no name or has generic "新对话"
        for (sid, sess) in map.iter_mut() {
            let needs_name = sess.info.name.is_none()
                || sess.info.name.as_deref().unwrap_or("").trim().is_empty()
                || sess.info.name.as_deref() == Some("新对话");
            if needs_name {
                let file_path = find_session_file(sid);
                if let Some(derived) = openpi_engine::title_summarizer::extract_title_from_jsonl(
                    &file_path,
                    &sess.info.cwd,
                ) {
                    sess.info.name = Some(derived);
                }
            }
        }

        let jev = Arc::new(openpi_jev::JevCoordinator::new());
        jev.spawn_async_warmup();
        let memory = Arc::new(openpi_memory::CodebaseMemoryManager::new());
        let pi_cli_path = Arc::new(tokio::sync::RwLock::new(String::new()));

        let engine_cfg =
            openpi_engine::EngineConfig::load().unwrap_or_else(|_| openpi_engine::EngineConfig {
                default_provider: None,
                default_model: None,
                default_thinking_level: None,
                backend: None,
                reviewer: openpi_engine::ReviewerConfig::default(),
                max_steps: 200,
                models: HashMap::new(),
                providers: HashMap::new(),
                global_kill_switch: false,
                tool_call_limit: 0,
            });
        let tool_reg = openpi_engine::ToolRegistry::new(jev.clone(), memory.clone());
        let engine = Arc::new(openpi_engine::EngineSessionManager::new(
            engine_cfg,
            tool_reg,
            event_tx.clone(),
        ));

        let cb = Arc::new(openpi_safety::circuit_breaker::CircuitBreaker::with_default_config());
        let budget = Arc::new(openpi_safety::budget::ResourceBudgetManager::new(100_000));
        let gateway = Arc::new(crate::gateway::ExecutionGateway::new(cb, budget));
        let event_bus = Arc::new(crate::event_bus::EventBus::new(1024));
        let attribution = Arc::new(openpi_safety::attribution::PreferenceManager::new());

        let supervisor = Self {
            sessions: Arc::new(Mutex::new(map)),
            follow_ups: Arc::new(Mutex::new(HashMap::new())),
            // Resolved from OPENPI_DIR / OPENPI_DB_PATH, i.e. this instance's own
            // data dir: two daemons on different dirs never share the file.
            follow_up_store: FollowUpStore::from_env(),
            follow_up_sweep_cancel: CancellationToken::new(),
            follow_up_sweep_task: Arc::new(std::sync::Mutex::new(None)),
            stalled_follow_ups: Arc::new(Mutex::new(HashMap::new())),
            event_tx,
            jev,
            memory,
            pi_cli_path,
            engine,
            gateway,
            event_bus,
            attribution,
        };

        // Save consolidated records in background
        let s_clone = supervisor.clone();
        tokio::spawn(async move {
            s_clone.save_records().await;
        });

        // 自动触发：守护进程启动时在后台静默做梦，初始化自适应探索参数
        let jev_init = supervisor.jev.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(600)).await;
            let dir = sessions_dir();
            if let Ok(res) = jev_init.trigger_offline_dreaming(&dir).await {
                tracing::info!(
                    "🌌 [Jev Dream-RSI] 启动自适应做梦完成: beta*={:?}",
                    res.get("optimal_beta")
                );
            }
        });

        // 监听会话重命名事件并实时持久化 records
        let sup_rename = supervisor.clone();
        let mut rename_rx = supervisor.subscribe_events();
        tokio::spawn(async move {
            while let Ok((sid, val)) = rename_rx.recv().await {
                if val.get("type").and_then(|v| v.as_str()) == Some("session_renamed") {
                    if let Some(new_name) = val.get("name").and_then(|v| v.as_str()) {
                        let _ = sup_rename
                            .rename_session(&sid, Some(new_name.to_string()))
                            .await;
                    }
                }
            }
        });

        // D4: queued follow-ups have to be started by someone, and the only
        // signal that a turn is over is a settle event.
        let sup_follow_up = supervisor.clone();
        tokio::spawn(async move {
            sup_follow_up.run_follow_up_drain_loop().await;
        });

        // D4 item 2: a settle that never arrives (crashed backend, lagged
        // broadcast) would park a 追问 until the *next* settle, i.e. possibly
        // forever on a quiet session. This sweep is the bounded safety net; the
        // loop above stays the fast path.
        let sup_sweep = supervisor.clone();
        let sweep_task = tokio::spawn(async move {
            sup_sweep.run_follow_up_sweep(FOLLOW_UP_SWEEP_INTERVAL).await;
        });
        // `new()` is synchronous and often called from inside a runtime, so the
        // slot is a `std` mutex held for one assignment (never across an await).
        if let Ok(mut slot) = supervisor.follow_up_sweep_task.lock() {
            *slot = Some(sweep_task);
        }

        // D4c: a previous process may have died holding parked 追问. They were
        // acknowledged as "queued", so they are loaded and started here instead
        // of being silently forgotten by the restart.
        let sup_recover = supervisor.clone();
        tokio::spawn(async move {
            sup_recover.recover_parked_follow_ups().await;
        });

        supervisor
    }

    fn inspect_session_file(path: &Path, session_id: &str) -> Option<SessionInfo> {
        let file = std::fs::File::open(path).ok()?;
        use std::io::{BufRead, BufReader as StdBufReader};
        let reader = StdBufReader::new(file);

        let mut cwd = String::new();
        let mut name: Option<String> = None;
        let mut created_at = chrono::Utc::now().to_rfc3339();
        let mut model: Option<String> = None;

        if let Ok(meta) = std::fs::metadata(path) {
            if let Ok(mtime) = meta.modified() {
                let dt: chrono::DateTime<chrono::Utc> = mtime.into();
                created_at = dt.to_rfc3339();
            }
        }

        for (idx, line) in reader.lines().enumerate() {
            if idx > 80 {
                break;
            }
            if let Ok(l) = line {
                if l.trim().is_empty() {
                    continue;
                }
                if let Ok(val) = serde_json::from_str::<Value>(&l) {
                    if val.get("type").and_then(|v| v.as_str()) == Some("session") {
                        if let Some(c) = val.get("cwd").and_then(|v| v.as_str()) {
                            cwd = c.to_string();
                        }
                        if let Some(ts) = val.get("timestamp").and_then(|v| v.as_str()) {
                            created_at = ts.to_string();
                        }
                    } else if val.get("type").and_then(|v| v.as_str()) == Some("session_info") {
                        if let Some(n) = val.get("name").and_then(|v| v.as_str()) {
                            if !n.is_empty() {
                                name = Some(n.to_string());
                            }
                        }
                    } else if val.get("type").and_then(|v| v.as_str()) == Some("model_change") {
                        if let Some(mid) = val.get("modelId").and_then(|v| v.as_str()) {
                            model = Some(mid.to_string());
                        }
                    } else if val.get("type").and_then(|v| v.as_str()) == Some("message")
                        && name.is_none()
                    {
                        if let Some(msg) = val.get("message") {
                            if msg.get("role").and_then(|v| v.as_str()) == Some("user") {
                                if let Some(contents) =
                                    msg.get("content").and_then(|v| v.as_array())
                                {
                                    for c in contents {
                                        if c.get("type").and_then(|v| v.as_str()) == Some("text") {
                                            if let Some(txt) =
                                                c.get("text").and_then(|v| v.as_str())
                                            {
                                                let t = openpi_engine::title_summarizer::summarize_title_heuristic(txt, &cwd);
                                                if !t.is_empty() && t != "新对话" {
                                                    name = Some(t);
                                                    break;
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        if cwd.is_empty() || is_forbidden_workspace_dir(Path::new(&cwd)).is_err() {
            cwd = default_project_workspace().to_string_lossy().to_string();
        }

        Some(SessionInfo {
            session_id: session_id.to_string(),
            cwd,
            mode: SessionMode::Code,
            name,
            model,
            in_memory: Some(false),
            running: false,
            created_at: created_at.clone(),
            updated_at: created_at,
        })
    }

    pub fn subscribe_events(&self) -> broadcast::Receiver<(String, Value)> {
        self.event_tx.subscribe()
    }

    pub async fn save_records(&self) {
        let path = instances_path();
        let _ = std::fs::create_dir_all(openpi_dir());
        let sessions = self.sessions.lock().await;
        let mut records: Vec<SessionInfo> = Vec::with_capacity(sessions.len());
        for s in sessions.values() {
            let mut info = s.info.clone();
            info.running = self.engine.is_running(&info.session_id).await;
            records.push(info);
        }
        records.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        let tmp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
        if let Ok(json) = serde_json::to_string_pretty(&records) {
            if std::fs::write(&tmp, json).is_ok() {
                let _ = std::fs::rename(&tmp, &path);
            }
        }
    }

    pub async fn list_sessions(&self) -> Vec<SessionInfo> {
        let sessions = self.sessions.lock().await;
        let mut list: Vec<SessionInfo> = Vec::with_capacity(sessions.len());
        for s in sessions.values() {
            let mut info = s.info.clone();
            info.running = self.engine.is_running(&info.session_id).await;
            list.push(info);
        }
        list.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        list
    }

    pub async fn get_session(&self, id: &str) -> Option<SessionInfo> {
        let sessions = self.sessions.lock().await;
        if let Some(s) = sessions.get(id) {
            let mut info = s.info.clone();
            info.running = self.engine.is_running(&info.session_id).await;
            Some(info)
        } else {
            None
        }
    }

    pub async fn set_pi_cli_path(&self, path: &str) {
        let mut p = self.pi_cli_path.write().await;
        *p = path.to_string();
    }

    pub async fn get_pi_cli_path(&self) -> String {
        self.pi_cli_path.read().await.clone()
    }

    pub fn reload_engine_config(&self) -> anyhow::Result<()> {
        self.engine.reload_config()
    }

    pub async fn run_ephemeral_subagent(
        &self,
        goal: &str,
        role: &str,
        cwd: &str,
        timeout_secs: u64,
    ) -> anyhow::Result<String> {
        self.run_ephemeral_subagent_with_policy(goal, role, cwd, timeout_secs, true, None)
            .await
    }

    pub async fn run_ephemeral_subagent_with_policy(
        &self,
        goal: &str,
        role: &str,
        cwd: &str,
        timeout_secs: u64,
        read_only: bool,
        tool_limit: Option<usize>,
    ) -> anyhow::Result<String> {
        let sid = format!("subagent-{}", uuid::Uuid::new_v4());
        self.create_session(
            sid.clone(),
            cwd.to_string(),
            SessionMode::Code,
            None,
            Some(format!("Subagent: {}", role)),
            Some(true),
        )
        .await?;
        let mut rx = self.subscribe_events();
        let directive = format!(
            "Role: {}\nObjective: {}\nReturn factual findings and a concise final answer.",
            role, goal
        );
        if let Err(e) = self
            .engine
            .prompt_with_policy(&sid, &directive, cwd, None, read_only, tool_limit)
            .await
        {
            let _ = self.delete_session(&sid).await;
            return Err(e);
        }
        struct CancelOnDrop(Option<tokio_util::sync::CancellationToken>);
        impl Drop for CancelOnDrop {
            fn drop(&mut self) {
                if let Some(token) = &self.0 {
                    token.cancel();
                }
            }
        }
        let _cancel_guard = CancelOnDrop(self.engine.cancellation_token(&sid).await);
        let wait = async {
            let mut text = String::new();
            let mut error = None;
            loop {
                let (event_sid, ev) = match rx.recv().await {
                    Ok(ev) => ev,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        anyhow::bail!("subagent event stream lost events")
                    }
                    Err(e) => return Err(anyhow::anyhow!("subagent stream closed: {}", e)),
                };
                if event_sid != sid {
                    continue;
                }
                match ev.get("type").and_then(Value::as_str).unwrap_or("") {
                    "stream_error" => {
                        error = Some(
                            ev.get("error")
                                .and_then(Value::as_str)
                                .unwrap_or("subagent failed")
                                .to_string(),
                        )
                    }
                    "message_end" => {
                        if ev.pointer("/message/role").and_then(Value::as_str) != Some("assistant")
                        {
                            continue;
                        }
                        if let Some(parts) =
                            ev.pointer("/message/content").and_then(Value::as_array)
                        {
                            text = parts
                                .iter()
                                .filter_map(|p| p.get("text").and_then(Value::as_str))
                                .collect::<Vec<_>>()
                                .join("");
                        }
                    }
                    "agent_settled" => {
                        if let Some(e) = error {
                            anyhow::bail!("{}", e);
                        }
                        if ev.get("status").and_then(Value::as_str) != Some("succeeded") {
                            anyhow::bail!("subagent did not succeed");
                        }
                        if text.trim().is_empty() {
                            anyhow::bail!("subagent returned no final answer");
                        }
                        return Ok(text);
                    }
                    _ => {}
                }
            }
        };
        let result =
            tokio::time::timeout(std::time::Duration::from_secs(timeout_secs.max(1)), wait).await;
        let _ = self.engine.abort_and_wait(&sid).await;
        let _ = self.delete_session(&sid).await;
        result.map_err(|_| anyhow::anyhow!("subagent timed out"))?
    }

    pub async fn create_session(
        &self,
        id: String,
        cwd: String,
        mode: SessionMode,
        model: Option<String>,
        name: Option<String>,
        in_memory: Option<bool>,
    ) -> anyhow::Result<SessionInfo> {
        let now = chrono::Utc::now().to_rfc3339();
        let safe_cwd = if cwd.is_empty() || is_forbidden_workspace_dir(Path::new(&cwd)).is_err() {
            default_project_workspace().to_string_lossy().to_string()
        } else {
            cwd.clone()
        };
        let info = SessionInfo {
            session_id: id.clone(),
            cwd: safe_cwd,
            mode,
            name,
            model,
            in_memory,
            running: false,
            created_at: now.clone(),
            updated_at: now,
        };

        {
            let mut sessions = self.sessions.lock().await;
            sessions.insert(
                id.clone(),
                ManagedSession {
                    info: info.clone(),
                    pending: Arc::new(Mutex::new(HashMap::new())),
                },
            );
        }

        self.save_records().await;
        Ok(info)
    }

    pub async fn delete_session(&self, id: &str) -> anyhow::Result<()> {
        self.stop_session(id).await?;
        {
            let mut sessions = self.sessions.lock().await;
            sessions.remove(id);
        }
        self.save_records().await;
        Ok(())
    }

    pub async fn rename_session(&self, id: &str, name: Option<String>) -> anyhow::Result<()> {
        {
            let mut sessions = self.sessions.lock().await;
            if let Some(s) = sessions.get_mut(id) {
                s.info.name = name;
                s.info.updated_at = chrono::Utc::now().to_rfc3339();
            }
        }
        self.save_records().await;
        Ok(())
    }

    pub async fn update_session_workspace(&self, id: &str, cwd: String) -> anyhow::Result<()> {
        if let Err(err_msg) = is_forbidden_workspace_dir(Path::new(&cwd)) {
            anyhow::bail!("拒绝将工作区变更为非法或敏感目录: {}", err_msg);
        }
        self.stop_session(id).await?;
        {
            let mut sessions = self.sessions.lock().await;
            if let Some(s) = sessions.get_mut(id) {
                s.info.cwd = cwd;
                s.info.updated_at = chrono::Utc::now().to_rfc3339();
            }
        }
        self.save_records().await;
        Ok(())
    }

    pub async fn update_session_model(&self, id: &str, model: String) -> anyhow::Result<()> {
        {
            let mut sessions = self.sessions.lock().await;
            if let Some(s) = sessions.get_mut(id) {
                s.info.model = Some(model);
                s.info.updated_at = chrono::Utc::now().to_rfc3339();
            }
        }
        self.save_records().await;
        Ok(())
    }

    pub async fn is_session_running(&self, session_id: &str) -> bool {
        self.engine.is_running(session_id).await
    }

    pub async fn ensure_process(&self, session_id: &str, _pi_cli_path: &str) -> anyhow::Result<()> {
        let mut sessions = self.sessions.lock().await;
        if !sessions.contains_key(session_id) {
            let session_file = find_session_file(session_id);
            let info = if session_file.exists() {
                Self::inspect_session_file(&session_file, session_id).unwrap_or_else(|| {
                    let now = chrono::Utc::now().to_rfc3339();
                    SessionInfo {
                        session_id: session_id.to_string(),
                        cwd: default_project_workspace().to_string_lossy().to_string(),
                        mode: SessionMode::Code,
                        name: None,
                        model: None,
                        in_memory: None,
                        running: false,
                        created_at: now.clone(),
                        updated_at: now,
                    }
                })
            } else {
                let now = chrono::Utc::now().to_rfc3339();
                SessionInfo {
                    session_id: session_id.to_string(),
                    cwd: default_project_workspace().to_string_lossy().to_string(),
                    mode: SessionMode::Code,
                    name: None,
                    model: None,
                    in_memory: None,
                    running: false,
                    created_at: now.clone(),
                    updated_at: now,
                }
            };
            sessions.insert(
                session_id.to_string(),
                ManagedSession {
                    info,
                    pending: Arc::new(Mutex::new(HashMap::new())),
                },
            );
        }

        let _ = self.event_tx.send((
            session_id.to_string(),
            serde_json::json!({ "type": "rpc_ready" }),
        ));
        Ok(())
    }

    /// The session fields a turn needs, read together so a turn never mixes a
    /// stale cwd with a fresh model.
    async fn turn_context(&self, session_id: &str) -> (String, Option<String>) {
        let sessions = self.sessions.lock().await;
        match sessions.get(session_id) {
            Some(s) => (s.info.cwd.clone(), s.info.model.clone()),
            None => (".".into(), None),
        }
    }

    /// Names a brand-new session from its first user message.
    ///
    /// Shared by `prompt` and `follow_up` so the two entry points for a turn
    /// cannot drift apart (a follow-up on an unnamed session used to be
    /// impossible because the frame went nowhere at all).
    async fn maybe_autoname(&self, session_id: &str, msg: &str, cwd: &str) {
        let needs_name = {
            let sessions = self.sessions.lock().await;
            sessions
                .get(session_id)
                .map(|s| {
                    s.info.name.is_none()
                        || s.info.name.as_deref().unwrap_or("").trim().is_empty()
                        || s.info.name.as_deref() == Some("新对话")
                })
                .unwrap_or(false)
        };
        if !needs_name || msg.trim().is_empty() {
            return;
        }
        let fast_title = openpi_engine::title_summarizer::summarize_title_heuristic(msg, cwd);
        if !fast_title.is_empty() && fast_title != "新对话" {
            let _ = self
                .rename_session(session_id, Some(fast_title.clone()))
                .await;
            let _ = self.event_tx.send((
                session_id.to_string(),
                serde_json::json!({
                    "type": "session_renamed",
                    "sessionId": session_id,
                    "name": fast_title,
                }),
            ));
        }
    }

    /// Starts one turn from a [`QueuedTurn`].
    ///
    /// The single place that turns a parsed frame into execution, so the `prompt`
    /// arm, the immediate `follow_up` path and the drained path all do the same
    /// thing: name the session if needed, then hand message + parsed images to
    /// the engine.
    async fn start_turn(
        &self,
        session_id: &str,
        turn: &QueuedTurn,
        cwd: &str,
        model_override: Option<&str>,
    ) -> anyhow::Result<()> {
        self.maybe_autoname(session_id, &turn.message, cwd).await;
        self.engine
            .prompt_with_images(
                session_id,
                &turn.message,
                &turn.images,
                cwd,
                model_override,
            )
            .await?;
        Ok(())
    }

    /// Number of follow-ups parked for this session.
    async fn pending_follow_ups(&self, session_id: &str) -> usize {
        let queues = self.follow_ups.lock().await;
        queues.get(session_id).map(|q| q.len()).unwrap_or(0)
    }

    /// Parks a follow-up. The position comes back from the queue itself, not
    /// from a planner that could have been overtaken by a concurrent frame.
    ///
    /// D4c: the same call writes the turn to the sidecar, so the "queued"
    /// position the RPC is about to report survives a restart. The write happens
    /// before the turn is visible in memory, and only when the queue really has
    /// room (a rejected frame was never acknowledged, so it must not be
    /// persisted).
    async fn enqueue_follow_up(&self, session_id: &str, turn: QueuedTurn) -> EnqueueOutcome {
        let mut queues = self.follow_ups.lock().await;
        let queue = queues.entry(session_id.to_string()).or_default();
        if queue.len() >= MAX_PENDING_FOLLOW_UPS {
            // Let `enqueue` produce the authoritative rejection.
            return queue.enqueue(turn);
        }
        queue.enqueue(self.park_on_disk(session_id, turn))
    }

    /// Persists a turn that is about to wait and attaches its sidecar ticket.
    ///
    /// Failure is loud but not fatal: the turn still parks in memory for this
    /// process; only a restart would lose it.
    fn park_on_disk(&self, session_id: &str, mut turn: QueuedTurn) -> QueuedTurn {
        turn.parked_id = self.follow_up_store.park(session_id, &turn);
        turn
    }

    /// Loads everything a previous process left parked and starts those turns.
    ///
    /// `warn!`, not `info!`: recovery means a user is about to see a turn they
    /// thought had been lost, and a daemon that "restarted cleanly" while
    /// silently replaying 追问 would be just as untruthful as one that dropped
    /// them.
    async fn recover_parked_follow_ups(&self) {
        // One small read at startup; no point paying for a blocking task.
        let restored = {
            let mut queues = self.follow_ups.lock().await;
            self.follow_up_store.restore_into(&mut queues)
        };
        if restored.is_empty() {
            return;
        }
        tracing::warn!(
            "Recovered {} parked follow-up(s) across {} session(s) from {} after a restart; starting them in the order they were sent",
            restored.total,
            restored.sessions.len(),
            self.follow_up_store.path().display()
        );
        for session_id in restored.sessions {
            if let DrainOutcome::StartFailed(error) = self.drain_follow_up(&session_id).await {
                Self::warn_follow_up_start_failed(&session_id, &error);
            }
        }
    }

    /// Removes the next follow-up, dropping the map entry once it is empty so a
    /// finished session leaves nothing behind.
    async fn take_next_follow_up(&self, session_id: &str) -> Option<QueuedTurn> {
        let mut queues = self.follow_ups.lock().await;
        let turn = queues.get_mut(session_id)?.pop_front();
        if queues
            .get(session_id)
            .map(FollowUpQueue::is_empty)
            .unwrap_or(false)
        {
            queues.remove(session_id);
        }
        turn
    }

    /// Puts a follow-up back at the head after the engine turned out to still
    /// be busy. Dropping it here would be the same silent loss D4 was.
    async fn requeue_follow_up(&self, session_id: &str, turn: QueuedTurn) {
        let mut queues = self.follow_ups.lock().await;
        queues
            .entry(session_id.to_string())
            .or_default()
            .push_front(turn);
    }

    /// Drops every parked follow-up for a session and reports how many died.
    ///
    /// Called when the session is stopped: an abort means "stop", so replaying
    /// queued turns afterwards would be the opposite of what the user asked.
    /// The count goes into the log and an event because the RPC already told the
    /// client those turns were "queued".
    async fn clear_follow_ups(&self, session_id: &str) -> usize {
        let dropped = {
            let mut queues = self.follow_ups.lock().await;
            queues.remove(session_id).map(|q| q.len()).unwrap_or(0)
        };
        // D4c: an abort also drops the on-disk mirror, otherwise a restart would
        // replay exactly the turns the user just cancelled.
        let from_disk = self.follow_up_store.forget_session(session_id);
        if from_disk != dropped {
            tracing::warn!(
                "session {} dropped {} queued follow-up(s) in memory and {} on disk",
                session_id,
                dropped,
                from_disk
            );
        }
        dropped
    }

    /// Drains queued follow-ups when sessions settle (gap D4).
    ///
    /// `agent_settled` is the one event every backend publishes when a turn is
    /// over: pi and codex emit their own, and `session_manager::prompt_with`
    /// re-emits an authoritative one for all three. `turn_end` rides along
    /// because it arrives first and the wait below is cheap.
    ///
    /// Each settle starts at most one follow-up, so the next settle triggers the
    /// next turn and the FIFO order is preserved without any ordering logic.
    async fn run_follow_up_drain_loop(&self) {
        let mut rx = self.subscribe_events();
        loop {
            match rx.recv().await {
                Ok((session_id, event)) => {
                    if matches!(
                        event.get("type").and_then(Value::as_str),
                        Some("turn_end") | Some("agent_settled")
                    ) {
                        if let DrainOutcome::StartFailed(error) =
                            self.drain_follow_up(&session_id).await
                        {
                            Self::warn_follow_up_start_failed(&session_id, &error);
                        }
                    }
                }
                Err(broadcast::error::RecvError::Lagged(missed)) => {
                    // A lost settle event would strand a queued follow-up until
                    // the user happened to send another prompt, so sweep instead
                    // of waiting for a signal that already went by.
                    tracing::warn!(
                        "follow-up drain missed {} events; sweeping queued follow-ups",
                        missed
                    );
                    self.drain_all_pending_follow_ups().await;
                }
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    }

    /// Starts the next parked follow-up for one session, if any.
    ///
    /// The one and only drain implementation: the settle loop, the `Lagged`
    /// sweep, restart recovery and `sweep_parked_follow_ups` all call it, so the
    /// queue order, the "one turn per session" checks and the on-disk hand-off
    /// cannot drift between triggers.
    async fn drain_follow_up(&self, session_id: &str) -> DrainOutcome {
        if self.pending_follow_ups(session_id).await == 0 {
            return DrainOutcome::Idle;
        }
        // The settle event is published while the engine still holds the
        // session's slot and the slot is cleared before that lock is released,
        // so this wait normally lasts microseconds — it exists so a settle that
        // races a still-running turn cannot cost the user a turn.
        for _ in 0..100 {
            if !self.engine.is_running(session_id).await {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        if self.engine.is_running(session_id).await {
            tracing::warn!(
                "Session {} still has a running turn; queued follow-ups stay parked until the next settle",
                session_id
            );
            return DrainOutcome::StillRunning;
        }
        let (cwd, model_override) = self.turn_context(session_id).await;
        let Some(turn) = self.take_next_follow_up(session_id).await else {
            return DrainOutcome::Idle;
        };
        // Last check before committing the turn: an RPC may have started one in
        // the gap. Put it back rather than dropping it — a lost frame here would
        // be exactly the bug this queue exists for.
        //
        // This is the *narrowest* window in the whole drain and it is not closed
        // here: between this check and `EngineSessionManager::prompt_with`
        // inserting the session into `active_sessions`, another trigger (a
        // `prompt` RPC, a settle, the sweep) can start a turn. The engine owns
        // the authoritative per-session start lock and refuses the second start
        // ("session … already has a running turn"), so the loser ends up in the
        // `StartFailed` arm below and re-parks instead of double-running; a real
        // double run is impossible, only one stray failure event is.
        if self.engine.is_running(session_id).await {
            self.requeue_follow_up(session_id, turn).await;
            return DrainOutcome::StillRunning;
        }
        // D4c: hand-off point. The sidecar entry is deleted *here*, before the
        // engine is asked to run the turn — not when the turn settles. A crash
        // in the middle of a turn must not make recovery start it again: the
        // engine already began, and replaying it would run the user's message
        // twice (and journal the second copy as a fresh turn). Dropping it before
        // `start_turn` can at worst lose a turn whose start then fails, which the
        // error arm below re-parks instead of accepting.
        self.follow_up_store.forget_turn(&turn);
        match self
            .start_turn(session_id, &turn, &cwd, model_override.as_deref())
            .await
        {
            Ok(()) => {
                let _ = self.event_tx.send((
                    session_id.to_string(),
                    serde_json::json!({
                        "type": "follow_up_started",
                        "sessionId": session_id,
                        "message": turn.message,
                    }),
                ));
                DrainOutcome::Started
            }
            Err(error) => {
                // The RPC already told the client "queued", so the failure has to
                // be visible somewhere other than a `true` — through the event
                // below, and through whichever caller logs the outcome.
                //
                // D4c: the sidecar entry was dropped at hand-off, and this turn
                // never actually reached the engine. Put it back at the head (and
                // back on disk) so neither a retry nor a restart can lose it.
                let restored = self.park_on_disk(session_id, turn.clone());
                self.requeue_follow_up(session_id, restored).await;
                let _ = self.event_tx.send((
                    session_id.to_string(),
                    serde_json::json!({
                        "type": "follow_up_failed",
                        "sessionId": session_id,
                        "message": turn.message,
                        "error": error.to_string(),
                    }),
                ));
                DrainOutcome::StartFailed(error)
            }
        }
    }

    /// The one wording for "a queued 追问 did not run", shared by every
    /// settle-driven caller. The sweep deliberately does *not* call this on
    /// every attempt — it retries on a timer and would repeat the line forever
    /// (see `note_stalled_follow_up`).
    fn warn_follow_up_start_failed(session_id: &str, error: &anyhow::Error) {
        tracing::warn!(
            "Queued follow-up for session {} failed to start: {}",
            session_id,
            error
        );
    }

    /// Background sweep used when settle events were lost.
    async fn drain_all_pending_follow_ups(&self) {
        let session_ids: Vec<String> = {
            let queues = self.follow_ups.lock().await;
            queues
                .iter()
                .filter(|(_, q)| !q.is_empty())
                .map(|(sid, _)| sid.clone())
                .collect()
        };
        for sid in session_ids {
            if let DrainOutcome::StartFailed(error) = self.drain_follow_up(&sid).await {
                Self::warn_follow_up_start_failed(&sid, &error);
            }
        }
    }

    /// The bounded safety net for gap D4, item 2: a periodic pass that starts
    /// the next parked follow-up for every session that has one waiting and no
    /// turn running.
    ///
    /// Runs until [`Supervisor::stop_follow_up_sweep`] is called (`shutdown_all`
    /// does it), so neither the daemon nor a test leaves the task behind.
    async fn run_follow_up_sweep(self, interval: Duration) {
        let mut ticker = tokio::time::interval(interval);
        // `Delay`, not the default `Burst`: after a long stall (laptop asleep,
        // engine blocked) the point is one sweep now, not a burst of catch-up
        // sweeps that could start several turns back-to-back.
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                _ = self.follow_up_sweep_cancel.cancelled() => break,
                _ = ticker.tick() => self.sweep_parked_follow_ups().await,
            }
        }
        tracing::debug!("follow-up sweep stopped");
    }

    /// One sweep pass over the sessions that still have parked follow-ups.
    ///
    /// Silent by design: an empty queue costs one lock and one early return, and
    /// a session that is simply busy is skipped without a word — the settle path
    /// owns it.
    async fn sweep_parked_follow_ups(&self) {
        let parked: Vec<(String, usize)> = {
            let queues = self.follow_ups.lock().await;
            queues
                .iter()
                .filter(|(_, queue)| !queue.is_empty())
                .map(|(sid, queue)| (sid.clone(), queue.len()))
                .collect()
        };
        for (session_id, pending) in parked {
            self.sweep_session(session_id, pending).await;
        }
    }

    /// The per-session half of a sweep pass.
    ///
    /// Window this closes: a turn that died before publishing `turn_end` /
    /// `agent_settled` (backend crash, `Lagged` broadcast) left its queue parked
    /// until the next settle — which on a quiet session never comes.
    ///
    /// Window it does not close: the gap between [`Supervisor::drain_follow_up`]'s
    /// last `is_running` check and the engine registering the turn. The engine's
    /// per-session start guard (`prompt_with` refuses a session that already has
    /// an active turn) is what makes a double *execution* impossible there; the
    /// loser arm re-parks the turn, so the worst case is one stray
    /// `follow_up_failed` event, never a lost 追问 and never two turns running.
    ///
    /// The pre-check is not redundant with the drain's own check: without it a
    /// session with a healthy long-running turn would make the drain wait its
    /// full second and log "still has a running turn" twice a minute.
    async fn sweep_session(&self, session_id: String, pending: usize) {
        if self.engine.is_running(&session_id).await {
            self.forget_stalled_follow_ups(&session_id).await;
            return;
        }
        // A session that keeps refusing to start is retried, but not on every
        // tick: a missing API key must not produce a warning and a
        // `follow_up_failed` event every 30s for the lifetime of the daemon.
        let ready = {
            let stalled = self.stalled_follow_ups.lock().await;
            stalled
                .get(&session_id)
                .map(StalledFollowUps::ready_to_retry)
                .unwrap_or(true)
        };
        if !ready {
            return;
        }
        match self.drain_follow_up(&session_id).await {
            DrainOutcome::Started => {
                self.forget_stalled_follow_ups(&session_id).await;
                // The one line this task is allowed to print when it works: a
                // turn the user was promised ("queued") just started late.
                tracing::info!(
                    "Follow-up sweep started the next queued turn for session {} ({} still parked); no settle event came back, so the safety net took over",
                    session_id,
                    pending.saturating_sub(1)
                );
            }
            DrainOutcome::Idle | DrainOutcome::StillRunning => {
                // Idle: another trigger drained the queue first. StillRunning: a
                // turn appeared between the check and the drain, and that turn's
                // own settle will carry the rest of the queue.
                self.forget_stalled_follow_ups(&session_id).await;
            }
            DrainOutcome::StartFailed(error) => {
                self.note_stalled_follow_up(&session_id, pending, &error)
                    .await;
            }
        }
    }

    /// Records a failed sweep attempt, and reports a stuck session exactly once
    /// per episode — with the pending count, how long it has been stuck and the
    /// last reason — instead of repeating that warning on every tick.
    async fn note_stalled_follow_up(
        &self,
        session_id: &str,
        pending: usize,
        error: &anyhow::Error,
    ) {
        let now = Instant::now();
        let mut stalled = self.stalled_follow_ups.lock().await;
        let entry = stalled
            .entry(session_id.to_string())
            .or_insert_with(|| StalledFollowUps::new(now));
        entry.last_attempt = now;
        let stuck_for = entry.since.elapsed();
        if entry.warned || stuck_for < STALLED_FOLLOW_UP_WARN_AFTER {
            tracing::debug!(
                "Follow-up sweep could not start {} parked turn(s) for session {} ({:?} stuck): {}",
                pending,
                session_id,
                stuck_for,
                error
            );
            return;
        }
        entry.warned = true;
        tracing::warn!(
            "Session {} has had {} follow-up(s) parked for {:?} with no turn running, and the sweep cannot start them: {}. Retrying every {:?}.",
            session_id,
            pending,
            stuck_for,
            error,
            STALLED_FOLLOW_UP_RETRY
        );
    }

    /// Drops the stuck bookkeeping for a session that progressed again (or
    /// emptied its queue), so a later episode can warn once more.
    async fn forget_stalled_follow_ups(&self, session_id: &str) {
        let mut stalled = self.stalled_follow_ups.lock().await;
        stalled.remove(session_id);
    }

    /// Stops the sweep started by [`Supervisor::new`]. Idempotent.
    fn stop_follow_up_sweep(&self) {
        self.follow_up_sweep_cancel.cancel();
    }

    /// Waits for the sweep task to finish, returning whether it did.
    ///
    /// Called from `shutdown_all` so "the daemon stopped" also means "no
    /// background task is still touching the follow-up queues"; the timeout only
    /// exists so a drain caught mid-start cannot hang process exit.
    async fn await_follow_up_sweep_stop(&self) -> bool {
        self.stop_follow_up_sweep();
        let handle = {
            let mut slot = match self.follow_up_sweep_task.lock() {
                Ok(slot) => slot,
                Err(poisoned) => poisoned.into_inner(),
            };
            slot.take()
        };
        let Some(handle) = handle else {
            return true;
        };
        match tokio::time::timeout(Duration::from_secs(5), handle).await {
            Ok(Ok(())) => true,
            Ok(Err(error)) => {
                tracing::warn!("Follow-up sweep task ended abnormally: {}", error);
                true
            }
            Err(_) => {
                tracing::warn!("Follow-up sweep did not stop within 5s; leaving it to process exit");
                false
            }
        }
    }

    pub async fn send_rpc(&self, session_id: &str, command: &Value) -> anyhow::Result<Value> {
        let cmd_type = command.get("type").and_then(|v| v.as_str()).unwrap_or("");
        match cmd_type {
            "prompt" => {
                let msg = command
                    .get("message")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                // D1b: the desktop puts the turn's images on this command, and
                // reading only `message` dropped them without a word.
                let images = crate::prompt_images::parse_images(command.get("images"));
                let (cwd, model_override) = self.turn_context(session_id).await;
                let turn = QueuedTurn::new(msg, images);
                self.start_turn(session_id, &turn, &cwd, model_override.as_deref())
                    .await?;
                Ok(serde_json::json!(true))
            }
            // D4: a 追问. The desktop sends this while the previous turn is
            // still running, which is why it is not just `prompt`: the frame has
            // to either start a turn or wait for one, and it must say which.
            "follow_up" => {
                let msg = command
                    .get("message")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                // Parsed here, at enqueue time: the client is gone by the time a
                // queued turn finally runs, and the image parser is the one place
                // that decides what is usable.
                let images = crate::prompt_images::parse_images(command.get("images"));
                let turn = QueuedTurn::new(msg, images);
                let image_count = turn.images.len();
                let (cwd, model_override) = self.turn_context(session_id).await;
                let running = self.engine.is_running(session_id).await;
                let pending = self.pending_follow_ups(session_id).await;
                match plan_follow_up(running, pending) {
                    FollowUpAction::Start => {
                        self.start_turn(session_id, &turn, &cwd, model_override.as_deref())
                            .await?;
                        Ok(serde_json::json!({
                            "type": "follow_up",
                            "status": "started",
                            "sessionId": session_id,
                            "images": image_count,
                        }))
                    }
                    // The planner's `position` is only an estimate — a concurrent
                    // frame can slip in before the enqueue — so the reply carries
                    // the position the queue itself assigned.
                    FollowUpAction::Queue { .. } => {
                        match self.enqueue_follow_up(session_id, turn).await {
                            EnqueueOutcome::Queued { position } => {
                                let _ = self.event_tx.send((
                                    session_id.to_string(),
                                    serde_json::json!({
                                        "type": "follow_up_queued",
                                        "sessionId": session_id,
                                        "position": position,
                                    }),
                                ));
                                // Nothing is running but the line was not empty:
                                // kick the drain instead of waiting for a settle
                                // event that may never come.
                                if !running {
                                    if let DrainOutcome::StartFailed(error) =
                                        self.drain_follow_up(session_id).await
                                    {
                                        Self::warn_follow_up_start_failed(session_id, &error);
                                    }
                                }
                                Ok(serde_json::json!({
                                    "type": "follow_up",
                                    "status": "queued",
                                    "position": position,
                                    "sessionId": session_id,
                                    "images": image_count,
                                }))
                            }
                            EnqueueOutcome::Full { capacity } => {
                                Err(full_follow_up_queue_error(session_id, capacity))
                            }
                        }
                    }
                    FollowUpAction::QueueFull { capacity } => {
                        Err(full_follow_up_queue_error(session_id, capacity))
                    }
                }
            }
            "abort" => {
                self.stop_session(session_id).await?;
                Ok(serde_json::json!(true))
            }
            "set_model" => {
                if let Some(m) = command.get("modelId").and_then(|v| v.as_str()) {
                    let prov = command
                        .get("provider")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let name = command.get("name").and_then(|v| v.as_str()).unwrap_or(m);
                    let model_str = if prov.is_empty() {
                        m.to_string()
                    } else {
                        format!("{}/{}", prov, m)
                    };
                    self.engine.set_model(session_id, prov, m, name).await;
                    let _ = self.update_session_model(session_id, model_str).await;

                    return Ok(serde_json::json!({
                        "model": {
                            "id": m,
                            "name": name,
                            "provider": prov
                        },
                        "sessionId": session_id,
                        "isStreaming": false,
                        "isCompacting": false
                    }));
                }
                Ok(serde_json::json!(true))
            }
            "set_thinking_level" => {
                let level = command
                    .get("level")
                    .and_then(|v| v.as_str())
                    .unwrap_or("medium");
                let mut journal = openpi_engine::session_journal::SessionJournal::open(session_id);
                let _ = journal.append_thinking_level_change(level);
                Ok(serde_json::json!({
                    "thinkingLevel": level,
                    "sessionId": session_id
                }))
            }
            "steer" => {
                let msg = command
                    .get("message")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let images = crate::prompt_images::parse_images(command.get("images"));
                let cwd = {
                    let sessions = self.sessions.lock().await;
                    sessions
                        .get(session_id)
                        .map(|s| s.info.cwd.clone())
                        .unwrap_or_else(|| ".".into())
                };
                let model_override = {
                    let sessions = self.sessions.lock().await;
                    sessions.get(session_id).and_then(|s| s.info.model.clone())
                };
                self.engine.abort_and_wait(session_id).await?;
                self.engine
                    .prompt_with_images(
                        session_id,
                        msg,
                        &images,
                        &cwd,
                        model_override.as_deref(),
                    )
                    .await?;
                Ok(serde_json::json!(true))
            }
            "get_commands" => {
                Ok(serde_json::json!({ "commands": ["/help", "/compact", "/reset", "/model"] }))
            }
            "extension_ui_response" => Ok(serde_json::json!(true)),
            other => {
                // Returning `Ok` keeps old clients working, but silence is what
                // hid the missing `follow_up` arm (D4) for as long as it did.
                tracing::warn!(
                    "Unknown daemon RPC command {:?} for session {}; acknowledging without doing anything",
                    other,
                    session_id
                );
                Ok(serde_json::json!(true))
            }
        }
    }

    pub async fn stop_session(&self, session_id: &str) -> anyhow::Result<()> {
        self.engine.abort_and_wait(session_id).await?;
        let mut sessions = self.sessions.lock().await;
        if let Some(session) = sessions.get_mut(session_id) {
            session.info.running = false;
            let mut p = session.pending.lock().await;
            for (_, tx) in p.drain() {
                let _ = tx.send(Err("Session stopped".into()));
            }
        }
        drop(sessions);
        // An abort means stop: replaying parked follow-ups afterwards would be
        // the opposite of the request, but they were already acknowledged as
        // "queued", so say how many died instead of dropping them in silence.
        let dropped = self.clear_follow_ups(session_id).await;
        if dropped > 0 {
            tracing::warn!(
                "Dropped {} queued follow-up(s) for session {} because the session was stopped",
                dropped,
                session_id
            );
            let _ = self.event_tx.send((
                session_id.to_string(),
                serde_json::json!({
                    "type": "follow_up_dropped",
                    "sessionId": session_id,
                    "count": dropped,
                }),
            ));
        }
        Ok(())
    }

    pub async fn shutdown_all(&self) {
        // Stop the safety net first: it starts turns, and starting one while the
        // engine is being torn down would only produce a `follow_up_failed`.
        self.await_follow_up_sweep_stop().await;
        if let Err(error) = self.engine.shutdown_and_wait().await {
            tracing::error!("Agent shutdown cleanup failed: {}", error);
        }
        let mut sessions = self.sessions.lock().await;
        for session in sessions.values_mut() {
            session.info.running = false;
            let mut p = session.pending.lock().await;
            for (_, tx) in p.drain() {
                let _ = tx.send(Err("Daemon shutting down".into()));
            }
        }
        drop(sessions);
        let dropped = {
            let mut queues = self.follow_ups.lock().await;
            let total: usize = queues.values().map(|q| q.len()).sum();
            queues.clear();
            total
        };
        if dropped > 0 {
            tracing::warn!("Dropped {} queued follow-up(s) on shutdown", dropped);
        }
        tracing::info!("All managed sessions stopped.");
    }
}

impl Default for Supervisor {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod follow_up_sweep_tests {
    use super::*;
    use openpi_proto::SessionMode;
    use std::sync::Mutex as StdMutex;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    /// One isolated data dir for the whole test binary.
    ///
    /// `OPENPI_DIR` is process-global while lib tests run on several threads, so
    /// every test shares this root and separates itself with unique session ids
    /// instead of its own directory — the same trade `tests/daemon_ipc_test.rs`
    /// makes, and the reason nothing here touches the real `~/.openpi`.
    fn isolated_openpi_dir() -> PathBuf {
        static ROOT: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
        ROOT.get_or_init(|| {
            let root = std::env::temp_dir()
                .join(format!("openpi-sweep-{}", uuid::Uuid::new_v4().simple()));
            std::fs::create_dir_all(root.join("agent")).unwrap();
            std::env::set_var("OPENPI_DIR", &root);
            std::env::set_var("OPENPI_DB_PATH", root.join("openpi.db"));
            root
        })
        .clone()
    }

    /// A fake OpenAI-compatible endpoint: records what the model was asked to
    /// answer, and never answers messages starting with `HOLD` — which is how a
    /// "turn is still running" state is produced without a real provider.
    #[derive(Clone)]
    struct FakeModel {
        seen: Arc<StdMutex<Vec<String>>>,
    }

    impl FakeModel {
        /// How many turns were actually started for exactly this message.
        ///
        /// Equality, not substring: the engine's memory-extraction and
        /// title-summary side calls quote the user's text inside a longer prompt,
        /// and counting those would make one turn look like three.
        fn turns_started(&self, message: &str) -> usize {
            self.seen
                .lock()
                .unwrap()
                .iter()
                .filter(|seen| seen.trim() == message)
                .count()
        }
    }

    /// One fake model for the whole binary, on its own thread and runtime.
    ///
    /// Per-test endpoints are impossible: `models.json` lives in the shared
    /// `OPENPI_DIR`, so concurrent tests would overwrite each other's port. The
    /// thread matters too — `#[tokio::test]` tears its runtime down at the end
    /// of the test that created the endpoint.
    fn fake_model() -> FakeModel {
        static MODEL: std::sync::OnceLock<FakeModel> = std::sync::OnceLock::new();
        MODEL
            .get_or_init(|| {
                let root = isolated_openpi_dir();
                let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
                listener.set_nonblocking(true).unwrap();
                let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
                let seen: Arc<StdMutex<Vec<String>>> = Arc::new(StdMutex::new(Vec::new()));
                // The two files the real daemon reads, so the turn path's
                // `EngineConfig::load()` finds a provider that exists and never
                // reaches a network the test does not own.
                std::fs::write(
                    root.join("agent/models.json"),
                    serde_json::to_vec(&serde_json::json!({
                        "providers": {"sweep": {
                            "baseUrl": base_url,
                            "apiKey": "local-fixture-only",
                            "promptCache": "off",
                            "models": [{"id": "fixture", "contextWindow": 16000, "maxTokens": 2000}]
                        }}
                    }))
                    .unwrap(),
                )
                .unwrap();
                std::fs::write(
                    root.join("agent/settings.json"),
                    br#"{"defaultProvider":"sweep","defaultModel":"fixture","maxSteps":5}"#,
                )
                .unwrap();
                let state = seen.clone();
                std::thread::spawn(move || {
                    let runtime = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                        .expect("fake model runtime");
                    runtime.block_on(async move {
                        let listener = TcpListener::from_std(listener).expect("fake model listener");
                        loop {
                            let Ok((stream, _)) = listener.accept().await else {
                                return;
                            };
                            tokio::spawn(handle_fake_model(stream, state.clone()));
                        }
                    });
                });
                FakeModel { seen }
            })
            .clone()
    }

    async fn handle_fake_model(mut stream: TcpStream, seen: Arc<StdMutex<Vec<String>>>) {
        let mut header = Vec::new();
        while !header.ends_with(b"\r\n\r\n") {
            let mut byte = [0u8; 1];
            if stream.read_exact(&mut byte).await.is_err() {
                return;
            }
            header.push(byte[0]);
            assert!(header.len() < 65536, "request header never ended");
        }
        let size = String::from_utf8_lossy(&header)
            .lines()
            .find_map(|line| {
                line.to_ascii_lowercase()
                    .strip_prefix("content-length:")
                    .and_then(|value| value.trim().parse::<usize>().ok())
            })
            .unwrap_or(0);
        let mut body = vec![0u8; size];
        if stream.read_exact(&mut body).await.is_err() {
            return;
        }
        let request: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
        let messages = request["messages"].as_array().cloned().unwrap_or_default();
        let latest = messages
            .iter()
            .rposition(|message| message["role"] == "user")
            .map(|index| user_text(&messages[index]))
            .unwrap_or_default();
        seen.lock().unwrap().push(latest.clone());
        if latest.starts_with("HOLD") {
            // Never answers while the test is alive: the engine keeps this
            // session's turn "running", which is the state the sweep must skip.
            tokio::time::sleep(Duration::from_secs(3600)).await;
        }
        let chunk = serde_json::json!({"id":"sweep","choices":[{"index":0,"delta":{"content":"done"},"finish_reason":null}]});
        let end =
            serde_json::json!({"id":"sweep","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]});
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {chunk}\n\ndata: {end}\n\ndata: [DONE]\n\n"
        );
        let _ = stream.write_all(response.as_bytes()).await;
        let _ = stream.flush().await;
    }

    fn user_text(message: &Value) -> String {
        match &message["content"] {
            Value::String(text) => text.clone(),
            Value::Array(parts) => parts
                .iter()
                .filter_map(|part| part["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n"),
            _ => String::new(),
        }
    }

    /// A live supervisor, one isolated session, the shared fake model and a
    /// sweep the test drives itself with a short interval.
    struct Fixture {
        supervisor: Supervisor,
        session_id: String,
        model: FakeModel,
    }

    impl Fixture {
        async fn new() -> Self {
            let model = fake_model();
            let root = isolated_openpi_dir();
            let work = root.join(format!("work-{}", uuid::Uuid::new_v4().simple()));
            std::fs::create_dir_all(&work).unwrap();
            let mut supervisor = Supervisor::new();
            let session_id = uuid::Uuid::new_v4().to_string();
            // Every test owns its sidecar. The env-resolved store is
            // process-global, so a turn one test parked would be found by
            // another test's `Supervisor::new()` and "recovered" into a
            // supervisor that never accepted it — the parked turn would then run
            // twice. Recovery already ran above against the env store, which
            // nothing parks into any more, so it restored nothing.
            supervisor.follow_up_store =
                FollowUpStore::at(root.join(format!("follow-ups-{session_id}.json")));
            supervisor
                .create_session(
                    session_id.clone(),
                    work.to_string_lossy().into_owned(),
                    SessionMode::Code,
                    Some("sweep/fixture".into()),
                    Some("sweep-test".into()),
                    Some(true),
                )
                .await
                .unwrap();
            Self {
                supervisor,
                session_id,
                model,
            }
        }

        /// Runs the safety net at a test interval — the product interval is 30s
        /// and no test should ever wait it out.
        fn spawn_sweep(&self, interval: Duration) -> tokio::task::JoinHandle<()> {
            let supervisor = self.supervisor.clone();
            tokio::spawn(async move { supervisor.run_follow_up_sweep(interval).await })
        }

        async fn stop_sweep(&self, handle: tokio::task::JoinHandle<()>) {
            self.supervisor.stop_follow_up_sweep();
            tokio::time::timeout(Duration::from_secs(5), handle)
                .await
                .expect("the sweep task outlived its cancellation")
                .expect("the sweep task panicked");
        }

        /// Parks a 追问 exactly the way a "queued" RPC reply leaves it: in the
        /// queue and on disk, with nothing running for the session.
        async fn park(&self, message: &str) {
            let outcome = self
                .supervisor
                .enqueue_follow_up(&self.session_id, QueuedTurn::new(message, Vec::new()))
                .await;
            assert!(
                matches!(outcome, EnqueueOutcome::Queued { .. }),
                "parking was refused: {outcome:?}"
            );
        }

        async fn pending(&self) -> usize {
            self.supervisor.pending_follow_ups(&self.session_id).await
        }

        async fn wait_for_seen(&self, needle: &str) {
            tokio::time::timeout(Duration::from_secs(15), async {
                while self.model.turns_started(needle) == 0 {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap_or_else(|_| panic!("the fake model was never asked to answer {needle}"));
        }
    }

    /// Waits for one event kind for one session.
    async fn wait_for_event(
        events: &mut broadcast::Receiver<(String, Value)>,
        session_id: &str,
        kind: &str,
    ) -> Value {
        tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                match events.recv().await {
                    Ok((sid, event)) if sid == session_id && event["type"] == kind => return event,
                    Ok(_) => continue,
                    Err(error) => panic!("event channel failed before {kind} arrived: {error}"),
                }
            }
        })
        .await
        .unwrap_or_else(|_| panic!("no {kind} event for session {session_id} within 15s"))
    }

    /// Collects this session's event kinds for `window`, so a test can assert
    /// both what arrived and what did not.
    async fn collect_events(
        events: &mut broadcast::Receiver<(String, Value)>,
        session_id: &str,
        window: Duration,
    ) -> Vec<String> {
        let mut kinds = Vec::new();
        let deadline = tokio::time::Instant::now() + window;
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return kinds;
            }
            match tokio::time::timeout(remaining, events.recv()).await {
                Ok(Ok((sid, event))) if sid == session_id => {
                    if let Some(kind) = event["type"].as_str() {
                        kinds.push(kind.to_string());
                    }
                }
                Ok(Ok(_)) => continue,
                Ok(Err(error)) => panic!("event channel closed: {error}"),
                Err(_) => return kinds,
            }
        }
    }
    #[tokio::test]
    async fn sweep_starts_a_parked_follow_up_no_settle_event_can_reach() {
        let fixture = Fixture::new().await;
        let marker = format!("SWEEP-ONLY-{}", uuid::Uuid::new_v4().simple());
        // Exactly the state a "queued" reply leaves behind — but no turn ever ran
        // for this session, so no settle event can ever come back for it. Before
        // the sweep, this 追问 waited for a signal that does not exist.
        fixture.park(&marker).await;
        assert_eq!(fixture.pending().await, 1);
        assert!(!fixture
            .supervisor
            .is_session_running(&fixture.session_id)
            .await);

        let mut events = fixture.supervisor.subscribe_events();
        let sweep = fixture.spawn_sweep(Duration::from_millis(10));
        let started = wait_for_event(&mut events, &fixture.session_id, "follow_up_started").await;
        assert_eq!(started["message"], marker);

        assert_eq!(fixture.pending().await, 0, "the sweep left the queue behind");
        fixture.stop_sweep(sweep).await;
        // Not just a queue bookkeeping change: the turn really reached the model.
        fixture.wait_for_seen(&marker).await;
        assert_eq!(fixture.model.turns_started(&marker), 1);
    }

    #[tokio::test]
    async fn sweep_leaves_a_session_with_a_running_turn_alone() {
        let fixture = Fixture::new().await;
        let hold = format!("HOLD-{}", uuid::Uuid::new_v4().simple());
        fixture
            .supervisor
            .send_rpc(
                &fixture.session_id,
                &serde_json::json!({"type": "prompt", "message": hold}),
            )
            .await
            .unwrap();
        // The fake model never answers this one, so the turn stays running.
        fixture.wait_for_seen(&hold).await;
        let parked = format!("WAIT-IN-LINE-{}", uuid::Uuid::new_v4().simple());
        fixture.park(&parked).await;
        assert_eq!(fixture.pending().await, 1);

        let mut events = fixture.supervisor.subscribe_events();
        let sweep = fixture.spawn_sweep(Duration::from_millis(10));
        let kinds =
            collect_events(&mut events, &fixture.session_id, Duration::from_millis(300)).await;
        assert!(
            !kinds
                .iter()
                .any(|kind| kind == "follow_up_started" || kind == "follow_up_failed"),
            "the sweep touched a busy session: {kinds:?}"
        );
        assert_eq!(
            fixture.pending().await,
            1,
            "the parked follow-up was taken or dropped"
        );
        assert!(fixture
            .supervisor
            .is_session_running(&fixture.session_id)
            .await);
        assert_eq!(
            fixture.model.turns_started(&parked),
            0,
            "the parked follow-up ran while the session was busy"
        );
        fixture.stop_sweep(sweep).await;
    }

    #[tokio::test]
    async fn concurrent_sweeps_never_start_the_same_follow_up_twice() {
        let fixture = Fixture::new().await;
        let markers: Vec<String> = (0..3)
            .map(|index| format!("DUP-{}-{index}", uuid::Uuid::new_v4().simple()))
            .collect();
        for marker in &markers {
            fixture.park(marker).await;
        }
        assert_eq!(fixture.pending().await, 3);

        // Four sweeps racing each other, which is what a settle event racing a
        // tick looks like from the queue's point of view.
        let sweeps: Vec<_> = (0..4)
            .map(|_| fixture.spawn_sweep(Duration::from_millis(5)))
            .collect();
        for marker in &markers {
            fixture.wait_for_seen(marker).await;
        }
        for sweep in sweeps {
            fixture.stop_sweep(sweep).await;
        }
        for marker in &markers {
            assert_eq!(
                fixture.model.turns_started(marker),
                1,
                "{marker} ran more than once"
            );
        }
        assert_eq!(fixture.pending().await, 0);
    }

    #[tokio::test]
    async fn shutdown_stops_the_sweep_task() {
        let fixture = Fixture::new().await;
        // The sweep `new()` started runs at the 30s product interval; shutdown
        // has to cancel it, not wait for its next tick.
        tokio::time::timeout(Duration::from_secs(3), fixture.supervisor.shutdown_all())
            .await
            .expect("shutdown_all waited for the sweep's next tick instead of cancelling it");
        assert!(
            fixture.supervisor.await_follow_up_sweep_stop().await,
            "the sweep task did not stop on shutdown"
        );

        // And nothing is left to pick a follow-up up behind the shutdown's back.
        let marker = format!("AFTER-SHUTDOWN-{}", uuid::Uuid::new_v4().simple());
        fixture.park(&marker).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(fixture.model.turns_started(&marker), 0);
        assert_eq!(fixture.pending().await, 1);
    }

    #[tokio::test]
    async fn a_session_that_cannot_start_is_retried_on_a_backoff_not_every_tick() {
        let fixture = Fixture::new().await;
        // A shut-down engine refuses every new turn ("engine is shutting down"),
        // a deterministic stand-in for a missing provider or an active kill
        // switch.
        tokio::time::timeout(Duration::from_secs(3), fixture.supervisor.shutdown_all())
            .await
            .unwrap();
        let marker = format!("STUCK-{}", uuid::Uuid::new_v4().simple());
        fixture.park(&marker).await;

        let mut events = fixture.supervisor.subscribe_events();
        // 60 passes is what a 5ms interval would do in 300ms; driving the passes
        // directly keeps the claim ("one attempt per backoff, not per tick")
        // exact instead of timing-dependent.
        for _ in 0..60 {
            fixture.supervisor.sweep_parked_follow_ups().await;
        }
        let kinds = collect_events(&mut events, &fixture.session_id, Duration::from_millis(50)).await;
        let failures = kinds
            .iter()
            .filter(|kind| kind.as_str() == "follow_up_failed")
            .count();
        assert_eq!(
            failures, 1,
            "60 ticks must not mean 60 attempts and 60 failure events: {kinds:?}"
        );
        // A failed start is not a lost turn: it is back at the head of the queue.
        assert_eq!(fixture.pending().await, 1);

        let stalled = fixture.supervisor.stalled_follow_ups.lock().await;
        let entry = stalled
            .get(&fixture.session_id)
            .expect("the sweep forgot the stalled session");
        assert!(
            !entry.ready_to_retry(),
            "the sweep would retry on the very next tick instead of backing off"
        );
        assert!(
            !entry.warned,
            "no warning before {STALLED_FOLLOW_UP_WARN_AFTER:?} of being stuck"
        );
        drop(stalled);
    }
}


