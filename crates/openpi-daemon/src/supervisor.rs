use openpi_engine::config::{default_project_workspace, is_forbidden_workspace_dir};
use openpi_proto::{SessionInfo, SessionMode};
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::{broadcast, Mutex};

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
            self.drain_follow_up(&session_id).await;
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
                        self.drain_follow_up(&session_id).await;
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
    async fn drain_follow_up(&self, session_id: &str) {
        if self.pending_follow_ups(session_id).await == 0 {
            return;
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
            return;
        }
        let (cwd, model_override) = self.turn_context(session_id).await;
        let Some(turn) = self.take_next_follow_up(session_id).await else {
            return;
        };
        // Last check before committing the turn: an RPC may have started one in
        // the gap. Put it back rather than dropping it — a lost frame here would
        // be exactly the bug this queue exists for.
        if self.engine.is_running(session_id).await {
            self.requeue_follow_up(session_id, turn).await;
            return;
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
            }
            Err(error) => {
                // The RPC already told the client "queued", so the failure has to
                // be visible somewhere other than a `true`.
                tracing::warn!(
                    "Queued follow-up for session {} failed to start: {}",
                    session_id,
                    error
                );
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
            }
        }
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
            self.drain_follow_up(&sid).await;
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
                                    self.drain_follow_up(session_id).await;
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
