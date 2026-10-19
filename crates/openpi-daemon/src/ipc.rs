use crate::app_ops::handle_app_op;
use crate::cloud_sync::CloudSync;
use crate::supervisor::Supervisor;
use openpi_proto::{ClientRequest, HealthInfo, ServerMessage};
use openpi_scheduler::Scheduler;
use openpi_storage::Storage;
use openpi_transport::{LocalListener, LocalStream};
use std::collections::HashSet;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{broadcast, Mutex};
use tracing::{error, info, warn};

/// 系统级事件通道：无论客户端订阅了哪些会话，都必须放行。
///
/// - `"*"`              广播（daemon 断连通知、全局事件）
/// - `"task-scheduler"` 定时任务事件
/// - `"proactive"`      主动服务 / 晨报 / 行动卡片
///
/// 桌面端从不订阅 `"*"`，所以旧过滤逻辑会把这三类系统事件在「客户端已订阅过
/// 具体会话」后全部丢弃 —— 这正是 `task-scheduler` 事件时灵时不灵的根因。
pub const SYSTEM_EVENT_CHANNELS: [&str; 3] = ["*", "task-scheduler", "proactive"];

/// 判定某个 `session_id` 的事件是否应转发给订阅了 `subs` 的客户端。
pub fn event_passes_filter(session_id: &str, subs: &HashSet<String>) -> bool {
    // 1. 系统通道永远放行
    if SYSTEM_EVENT_CHANNELS.contains(&session_id) {
        return true;
    }
    // 2. 客户端尚未订阅任何会话时，全部放行
    if subs.is_empty() {
        return true;
    }
    // 3. 会话 ID 是不透明身份，只允许精确匹配或显式通配订阅。
    subs.contains(session_id) || subs.contains("*")
}

pub async fn run_ipc_server(
    socket_path: &str,
    supervisor: Supervisor,
    storage: Storage,
    scheduler: Scheduler,
    pi_cli_path: String,
    cloud: CloudSync,
) -> anyhow::Result<()> {
    // The transport owns platform-specific binding, stale-endpoint validation
    // and permissions. A Windows pipe is not a filesystem socket.
    supervisor.set_pi_cli_path(&pi_cli_path).await;
    let mut listener = LocalListener::bind(socket_path)?;
    info!("OpenPI Rust Daemon listening on {}", socket_path);

    let start_time = std::time::Instant::now();
    let last_active = Arc::new(Mutex::new(std::time::Instant::now()));
    let active_connections = Arc::new(std::sync::atomic::AtomicUsize::new(0));

    // 🌌 Scale-to-Zero Watchdog: Idle auto-terminate after 180s of complete conversation and client inactivity
    let supervisor_idle = supervisor.clone();
    let storage_idle = storage.clone();
    let last_active_watchdog = last_active.clone();
    let active_conns_watchdog = active_connections.clone();

    tokio::spawn(async move {
        let idle_timeout = std::time::Duration::from_secs(180);
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(5)).await;

            let sessions = supervisor_idle.list_sessions().await;
            let any_running = sessions.iter().any(|s| s.running);

            let has_active_scheduled = if let Ok(tasks) = storage_idle.list_tasks() {
                tasks
                    .iter()
                    .any(|t| t.status == "active" || t.status == "running")
            } else {
                false
            };

            let has_active_client =
                active_conns_watchdog.load(std::sync::atomic::Ordering::SeqCst) > 0;

            if any_running || has_active_scheduled || has_active_client {
                *last_active_watchdog.lock().await = std::time::Instant::now();
            } else {
                let elapsed = last_active_watchdog.lock().await.elapsed();
                if elapsed >= idle_timeout {
                    info!("🌌 [Scale-to-Zero] OpenPI Daemon has been idle for {:?}. Gracefully terminating to 0 resource usage...", elapsed);
                    if let Err(error) = supervisor_idle.shutdown_all().await {
                        tracing::error!("Idle daemon shutdown cleanup failed: {error}");
                        // Keep the daemon alive for cleanup retry, never claim
                        // a successful exit while executions remain active.
                        continue;
                    }
                    std::process::exit(0);
                }
            }
        }
    });

    loop {
        match listener.accept().await {
            Ok((stream, _)) => {
                let supervisor = supervisor.clone();
                let storage = storage.clone();
                let scheduler = scheduler.clone();
                let pi_cli = pi_cli_path.clone();
                let last_active_conn = last_active.clone();
                let active_conns = active_connections.clone();
                let cloud = cloud.clone();
                tokio::spawn(async move {
                    if let Err(e) = handle_connection(
                        stream,
                        supervisor,
                        storage,
                        scheduler,
                        pi_cli,
                        start_time,
                        last_active_conn,
                        active_conns,
                        cloud,
                    )
                    .await
                    {
                        warn!("Client connection error: {}", e);
                    }
                });
            }
            Err(e) => {
                error!("Failed to accept connection: {}", e);
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
        }
    }
}

struct ConnGuard(Arc<std::sync::atomic::AtomicUsize>);
impl Drop for ConnGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}
// JoinSet retains completed tasks until joined. Desktop connections stay open
// indefinitely, so reap completed handlers even while waiting for the next line.
// Fits existing images and document text, including JSON escaping.
const MAX_REQUEST_BYTES: usize = 64 * 1024 * 1024;
const MAX_IN_FLIGHT_REQUESTS: usize = 128;
const RESYNC_REQUIRED_EVENT: &str = "ipc_resync_required";

/// Build the only safe response after a subscriber's broadcast receiver lagged.
///
/// A lagged receiver cannot recover the missing events from `broadcast`, so the
/// connection must not continue as if its stream were complete.  This remains
/// an event (rather than a response) so existing clients can handle it without
/// a request id, and uses the system channel so the exact session filter cannot
/// hide the resync signal.
fn resync_required_line(missed: u64) -> String {
    ServerMessage::event(
        "*",
        serde_json::json!({
            "type": RESYNC_REQUIRED_EVENT,
            "reason": "broadcast_lag",
            "missed": missed,
        }),
    )
    .to_json_line()
    .expect("resync notification is always serializable")
}

async fn write_ipc_line<W: tokio::io::AsyncWrite + Unpin>(
    writer: &mut W,
    line: &str,
) -> std::io::Result<()> {
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        writer.write_all(line.as_bytes()).await?;
        writer.flush().await
    })
    .await
    .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "IPC client write timed out"))?
}

async fn run_ipc_writer<W: tokio::io::AsyncWrite + Unpin>(
    mut writer: W,
    mut write_rx: tokio::sync::mpsc::Receiver<String>,
    mut resync_rx: tokio::sync::mpsc::Receiver<String>,
) {
    loop {
        tokio::select! {
            biased;
            Some(line) = resync_rx.recv() => {
                if let Err(e) = write_ipc_line(&mut writer, &line).await {
                    warn!("Failed to write resync notification to client socket: {}", e);
                }
                break;
            }
            Some(line) = write_rx.recv() => {
                if let Err(e) = write_ipc_line(&mut writer, &line).await {
                    warn!("Failed to write to client socket: {}", e);
                    break;
                }
            }
            else => break,
        }
    }
    // LocalStream uses tokio::io::split: dropping only WriteHalf does NOT
    // close the stream while its reader survives. Explicit shutdown sends EOF.
    let _ = writer.shutdown().await;
}

async fn forward_ipc_events(
    mut event_rx: broadcast::Receiver<(String, serde_json::Value)>,
    subscribed_sessions: Arc<Mutex<HashSet<String>>>,
    write_tx: tokio::sync::mpsc::Sender<String>,
    resync_tx: tokio::sync::mpsc::Sender<String>,
) {
    loop {
        match event_rx.recv().await {
            Ok((session_id, event)) => {
                let passes_filter = {
                    let subs = subscribed_sessions.lock().await;
                    event_passes_filter(&session_id, &subs)
                };
                if !passes_filter {
                    continue;
                }
                let msg = ServerMessage::event(&session_id, event);
                if let Ok(line) = msg.to_json_line() {
                    if write_tx.send(line).await.is_err() {
                        break;
                    }
                }
            }
            Err(broadcast::error::RecvError::Lagged(missed)) => {
                warn!(
                    "IPC broadcast event stream lagged by {} events; requiring client resync",
                    missed
                );
                if resync_tx.send(resync_required_line(missed)).await.is_err() {
                    warn!("Could not deliver IPC resync notification; closing connection");
                }
                break;
            }
            Err(broadcast::error::RecvError::Closed) => break,
        }
    }
}

async fn next_request_line<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
    requests: &mut tokio::task::JoinSet<()>,
) -> std::io::Result<Option<String>> {
    bounded_request_line(reader, requests, MAX_REQUEST_BYTES).await
}

async fn bounded_request_line<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
    requests: &mut tokio::task::JoinSet<()>,
    max_bytes: usize,
) -> std::io::Result<Option<String>> {
    let mut line = Vec::new();
    loop {
        if requests.len() >= MAX_IN_FLIGHT_REQUESTS {
            requests.join_next().await;
            continue;
        }
        tokio::select! {
            biased;
            Some(_) = requests.join_next(), if !requests.is_empty() => {},
            buffer = reader.fill_buf() => {
                let buffer = buffer?;
                if buffer.is_empty() && line.is_empty() { return Ok(None); }
                let newline = buffer.iter().position(|b| *b == b'\n');
                let count = newline.unwrap_or(buffer.len());
                if count > max_bytes.saturating_sub(line.len()) {
                    return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "IPC request exceeds size limit"));
                }
                line.extend_from_slice(&buffer[..count]);
                let done = newline.is_some() || buffer.is_empty();
                reader.consume(count + usize::from(newline.is_some()));
                if done {
                    if line.last() == Some(&b'\r') { line.pop(); }
                    return String::from_utf8(line).map(Some)
                        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e));
                }
            },
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn handle_connection(
    stream: LocalStream,
    supervisor: Supervisor,
    storage: Storage,
    scheduler: Scheduler,
    pi_cli_path: String,
    start_time: std::time::Instant,
    last_active: Arc<Mutex<std::time::Instant>>,
    active_connections: Arc<std::sync::atomic::AtomicUsize>,
    cloud: CloudSync,
) -> anyhow::Result<()> {
    active_connections.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let _guard = ConnGuard(active_connections);
    let (reader_half, writer_half) = stream.into_split();
    let mut reader = BufReader::new(reader_half);

    let subscribed_sessions = Arc::new(Mutex::new(HashSet::<String>::new()));
    let subs_clone = subscribed_sessions.clone();

    let (write_tx, write_rx) = tokio::sync::mpsc::channel::<String>(2048);
    // Keep the fail-closed signal out of the data queue. A slow client may
    // have filled that queue already; this one-slot bounded control lane lets
    // the writer deliver the resync notice and then close the stream instead
    // of silently continuing with an incomplete event history.
    let (resync_tx, resync_rx) = tokio::sync::mpsc::channel::<String>(1);
    let writer_task = tokio::spawn(run_ipc_writer(writer_half, write_rx, resync_rx));

    // Event broadcast forwarder directly into write_tx
    let event_rx = supervisor.subscribe_events();
    let write_tx_events = write_tx.clone();
    let resync_tx_events = resync_tx;

    let event_task = tokio::spawn(forward_ipc_events(
        event_rx,
        subs_clone,
        write_tx_events,
        resync_tx_events,
    ));

    let mut requests = tokio::task::JoinSet::new();
    while let Ok(Some(line)) = next_request_line(&mut reader, &mut requests).await {
        if line.trim().is_empty() {
            continue;
        }

        let request: ClientRequest = match serde_json::from_str(&line) {
            Ok(r) => r,
            Err(e) => {
                warn!("Invalid client request JSON: {}", e);
                continue;
            }
        };

        // A shutdown is answered on this task, never spawned. Its caller is
        // `scripts/install-daemon.sh`, which hangs up as soon as it has sent the
        // request; that ends this read loop and runs `requests.abort_all()`
        // below, which used to cancel the spawned handler before it reached
        // `process::exit`. The daemon therefore kept running while the script
        // reported that it had restarted it. Handling it inline removes the race.
        if matches!(request, ClientRequest::Shutdown { .. }) {
            if let Err(e) = handle_request(
                request,
                supervisor.clone(),
                storage.clone(),
                scheduler.clone(),
                pi_cli_path.clone(),
                start_time,
                subscribed_sessions.clone(),
                write_tx.clone(),
                last_active.clone(),
                cloud.clone(),
            )
            .await
            {
                warn!("Client request error: {}", e);
            }
            continue;
        }

        let supervisor = supervisor.clone();
        let storage = storage.clone();
        let scheduler = scheduler.clone();
        let pi_cli_path = pi_cli_path.clone();
        let subscribed_sessions = subscribed_sessions.clone();
        let write_tx = write_tx.clone();
        let last_active = last_active.clone();
        let cloud = cloud.clone();
        requests.spawn(async move {
            if let Err(e) = handle_request(
                request,
                supervisor,
                storage,
                scheduler,
                pi_cli_path,
                start_time,
                subscribed_sessions,
                write_tx,
                last_active,
                cloud,
            )
            .await
            {
                warn!("Client request error: {}", e);
            }
        });
    }

    requests.abort_all();
    event_task.abort();
    writer_task.abort();
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn handle_request(
    request: ClientRequest,
    supervisor: Supervisor,
    storage: Storage,
    scheduler: Scheduler,
    pi_cli_path: String,
    start_time: std::time::Instant,
    subscribed_sessions: Arc<Mutex<HashSet<String>>>,
    write_tx: tokio::sync::mpsc::Sender<String>,
    last_active: Arc<Mutex<std::time::Instant>>,
    cloud: CloudSync,
) -> anyhow::Result<()> {
    let is_passive = match &request {
        ClientRequest::Health { .. }
        | ClientRequest::ListSessions { .. }
        | ClientRequest::Subscribe { .. }
        | ClientRequest::Unsubscribe { .. } => true,
        ClientRequest::App { op, .. } => {
            let op_name = op
                .get("name")
                .or_else(|| op.get("method"))
                .and_then(|m| m.as_str())
                .unwrap_or("");
            op_name.starts_with("get_") || op_name.starts_with("list_")
        }
        _ => false,
    };

    if !is_passive {
        *last_active.lock().await = std::time::Instant::now();
    }

    let response = match request {
        ClientRequest::Health { id } => {
            let sessions = supervisor.list_sessions().await;
            let running = sessions.iter().filter(|s| s.running).count();
            let health = HealthInfo {
                ok: true,
                pid: std::process::id(),
                version: env!("CARGO_PKG_VERSION").to_string(),
                cli_mtime_ms: 0,
                cli_path: pi_cli_path.clone(),
                session_count: sessions.len(),
                running_count: running,
                uptime_ms: start_time.elapsed().as_millis() as u64,
            };
            ServerMessage::ok(id, serde_json::to_value(health)?)
        }
        ClientRequest::ListSessions { id } => {
            let sessions = supervisor.list_sessions().await;
            ServerMessage::ok(id, serde_json::json!({ "sessions": sessions }))
        }
        ClientRequest::CreateSession {
            id,
            cwd,
            mode,
            model,
            name,
            in_memory,
        } => {
            let session_id = uuid::Uuid::new_v4().to_string();
            let mode = mode.unwrap_or_default();
            match supervisor
                .create_session(session_id, cwd, mode, model, name, in_memory)
                .await
            {
                Ok(info) => ServerMessage::ok(id, serde_json::to_value(info)?),
                Err(e) => ServerMessage::err(id, e.to_string()),
            }
        }
        ClientRequest::Subscribe { id, session_id } => {
            subscribed_sessions.lock().await.insert(session_id.clone());
            if let Err(e) = supervisor.ensure_process(&session_id, &pi_cli_path).await {
                warn!("Failed to ensure process for {}: {}", session_id, e);
            }
            ServerMessage::ok(id, serde_json::json!({"subscribed": true}))
        }
        ClientRequest::Unsubscribe { id, session_id } => {
            let mut subs = subscribed_sessions.lock().await;
            subs.remove(&session_id);
            ServerMessage::ok(id, serde_json::json!({"unsubscribed": true}))
        }
        ClientRequest::Rpc {
            id,
            session_id,
            command,
        } => {
            if let Err(e) = supervisor.ensure_process(&session_id, &pi_cli_path).await {
                ServerMessage::err(id, e.to_string())
            } else {
                let cmd_type = command
                    .get("type")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                match supervisor.send_rpc(&session_id, &command).await {
                    Ok(data) => {
                        if cmd_type == "set_model" {
                            if let Some(m) = command.get("modelId").and_then(|v| v.as_str()) {
                                let prov = command
                                    .get("provider")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("");
                                let model_str = if prov.is_empty() {
                                    m.to_string()
                                } else {
                                    format!("{}/{}", prov, m)
                                };
                                let _ = supervisor
                                    .update_session_model(&session_id, model_str)
                                    .await;
                            }
                        }
                        ServerMessage::ok(id, data)
                    }
                    Err(e) => {
                        let err_str = e.to_string();
                        if cmd_type == "set_model" && err_str.contains("Model not found") {
                            warn!("Model not found in running process for {}, respawning session process to reload models...", session_id);
                            if let Some(m) = command.get("modelId").and_then(|v| v.as_str()) {
                                let prov = command
                                    .get("provider")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("");
                                let model_str = if prov.is_empty() {
                                    m.to_string()
                                } else {
                                    format!("{}/{}", prov, m)
                                };
                                let _ = supervisor
                                    .update_session_model(&session_id, model_str)
                                    .await;
                            }
                            let _ = supervisor.stop_session(&session_id).await;
                            if supervisor
                                .ensure_process(&session_id, &pi_cli_path)
                                .await
                                .is_ok()
                            {
                                match supervisor.send_rpc(&session_id, &command).await {
                                    Ok(data) => ServerMessage::ok(id, data),
                                    Err(retry_err) => ServerMessage::err(id, retry_err.to_string()),
                                }
                            } else {
                                ServerMessage::err(id, err_str)
                            }
                        } else {
                            ServerMessage::err(id, err_str)
                        }
                    }
                }
            }
        }
        ClientRequest::StopSession { id, session_id } => {
            match supervisor.stop_session(&session_id).await {
                Ok(_) => ServerMessage::ok(id, serde_json::json!({"stopped": true})),
                Err(e) => ServerMessage::err(id, e.to_string()),
            }
        }
        ClientRequest::DeleteSession { id, session_id } => {
            match supervisor.delete_session(&session_id).await {
                Ok(_) => ServerMessage::ok(id, serde_json::json!({"deleted": true})),
                Err(e) => ServerMessage::err(id, e.to_string()),
            }
        }
        ClientRequest::RenameSession {
            id,
            session_id,
            name,
        } => match supervisor.rename_session(&session_id, Some(name)).await {
            Ok(_) => ServerMessage::ok(id, serde_json::json!({"renamed": true})),
            Err(e) => ServerMessage::err(id, e.to_string()),
        },
        ClientRequest::UpdateSessionWorkspace {
            id,
            session_id,
            cwd,
        } => match supervisor.update_session_workspace(&session_id, cwd).await {
            Ok(_) => ServerMessage::ok(id, serde_json::json!({"updated": true})),
            Err(e) => ServerMessage::err(id, e.to_string()),
        },
        ClientRequest::App { id, op } => {
            handle_app_op(
                &id,
                &op,
                &storage,
                &scheduler,
                &supervisor,
                &supervisor.memory,
                &cloud,
            )
            .await?
        }
        ClientRequest::Shutdown { id } => {
            if let Err(error) = supervisor.shutdown_all().await {
                let _ = write_tx
                    .send(ServerMessage::err(id, error.to_string()).to_json_line()?)
                    .await;
                anyhow::bail!("daemon shutdown cleanup failed: {error}");
            }
            let _ = write_tx
                .send(
                    ServerMessage::ok(id, serde_json::json!({"shutting_down": true}))
                        .to_json_line()?,
                )
                .await;
            // The socket belongs to the writer task, so wait for it to pick
            // the acknowledgement up before the process disappears. Bounded,
            // so a wedged client can never hold the exit hostage.
            for _ in 0..20 {
                if write_tx.capacity() == write_tx.max_capacity() {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
            std::process::exit(0);
        }
    };

    let _ = write_tx.send(response.to_json_line()?).await;
    Ok(())
}

#[cfg(test)]
mod request_lifecycle_tests {
    use super::next_request_line;
    use tokio::io::{AsyncWriteExt, BufReader};

    #[tokio::test]
    async fn completed_requests_are_reaped_while_connection_is_idle() {
        let (mut client, server) = tokio::io::duplex(128);
        let mut lines = BufReader::new(server);
        let mut requests = tokio::task::JoinSet::new();
        for _ in 0..1024 {
            requests.spawn(async {});
        }
        assert!(tokio::time::timeout(
            std::time::Duration::from_secs(1),
            next_request_line(&mut lines, &mut requests),
        )
        .await
        .is_err());
        assert!(
            requests.is_empty(),
            "completed handlers leaked on an idle connection"
        );
        client.write_all(b"health\n").await.unwrap();
        assert_eq!(
            next_request_line(&mut lines, &mut requests)
                .await
                .unwrap()
                .as_deref(),
            Some("health")
        );
        drop(client);
        assert!(next_request_line(&mut lines, &mut requests)
            .await
            .unwrap()
            .is_none());
    }
}

#[cfg(test)]
mod bounded_input_tests {
    use super::*;
    #[tokio::test]
    async fn oversized_unterminated_request_is_rejected_before_eof() {
        let (mut client, server) = tokio::io::duplex(128);
        client.write_all(b"123456789").await.unwrap();
        let mut reader = BufReader::with_capacity(2, server);
        let mut requests = tokio::task::JoinSet::new();
        let err = tokio::time::timeout(
            std::time::Duration::from_secs(1),
            bounded_request_line(&mut reader, &mut requests, 8),
        )
        .await
        .unwrap()
        .unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
    }
    #[tokio::test]
    async fn bounded_lines_keep_utf8_crlf_and_following_requests() {
        let mut reader = BufReader::with_capacity(1, "中文\r\nnext\n".as_bytes());
        let mut requests = tokio::task::JoinSet::new();
        assert_eq!(
            bounded_request_line(&mut reader, &mut requests, 7)
                .await
                .unwrap()
                .as_deref(),
            Some("中文")
        );
        assert_eq!(
            bounded_request_line(&mut reader, &mut requests, 4)
                .await
                .unwrap()
                .as_deref(),
            Some("next")
        );
        assert!(bounded_request_line(&mut reader, &mut requests, 4)
            .await
            .unwrap()
            .is_none());
    }
    #[tokio::test]
    async fn saturated_connection_applies_backpressure_until_a_handler_finishes() {
        let mut requests = tokio::task::JoinSet::new();
        let release = std::sync::Arc::new(tokio::sync::Notify::new());
        for _ in 0..MAX_IN_FLIGHT_REQUESTS {
            let release = release.clone();
            requests.spawn(async move {
                release.notified().await;
            });
        }
        let mut reader = BufReader::new(b"health\n".as_slice());
        assert!(tokio::time::timeout(
            std::time::Duration::from_millis(50),
            next_request_line(&mut reader, &mut requests)
        )
        .await
        .is_err());
        assert_eq!(requests.len(), MAX_IN_FLIGHT_REQUESTS);
        release.notify_one();
        assert_eq!(
            tokio::time::timeout(
                std::time::Duration::from_secs(1),
                next_request_line(&mut reader, &mut requests)
            )
            .await
            .unwrap()
            .unwrap()
            .as_deref(),
            Some("health")
        );
    }
}

#[cfg(test)]
mod broadcast_lag_tests {
    use super::{
        event_passes_filter, forward_ipc_events, resync_required_line, run_ipc_writer,
        RESYNC_REQUIRED_EVENT,
    };
    use std::collections::HashSet;
    use std::sync::Arc;
    use tokio::io::AsyncReadExt;
    use tokio::sync::{broadcast, mpsc, Mutex};

    #[test]
    fn lag_notification_is_explicit_and_bypasses_exact_session_filter() {
        let line = resync_required_line(37);
        let message: serde_json::Value = serde_json::from_str(&line).unwrap();

        assert_eq!(message["type"], "event");
        assert_eq!(message["sessionId"], "*");
        assert_eq!(message["event"]["type"], RESYNC_REQUIRED_EVENT);
        assert_eq!(message["event"]["reason"], "broadcast_lag");
        assert_eq!(message["event"]["missed"], 37);
        assert!(event_passes_filter(
            message["sessionId"].as_str().unwrap(),
            &HashSet::from(["the-client-session".to_string()]),
        ));
    }

    #[tokio::test]
    async fn forwarder_lag_uses_resync_lane_and_does_not_forward_tail_events() {
        let (events, receiver) = broadcast::channel(2);
        let subscriptions = Arc::new(Mutex::new(HashSet::from(["wanted".to_string()])));
        let (write_tx, mut write_rx) = mpsc::channel(2);
        let (resync_tx, mut resync_rx) = mpsc::channel(1);

        events
            .send(("wanted".to_string(), serde_json::json!({"n": 1})))
            .unwrap();

        let forwarder = tokio::spawn(forward_ipc_events(
            receiver,
            subscriptions,
            write_tx,
            resync_tx,
        ));
        let normal = write_rx
            .recv()
            .await
            .expect("first wanted event remains queued");
        let normal_json: serde_json::Value = serde_json::from_str(&normal).unwrap();
        assert_eq!(normal_json["sessionId"], "wanted");
        assert_eq!(normal_json["event"]["n"], 1);

        // An unrelated event must still be filtered exactly, while the next
        // three events overflow the tiny broadcast ring and trigger Lagged.
        events
            .send(("other".to_string(), serde_json::json!({"n": 0})))
            .unwrap();
        events
            .send(("wanted".to_string(), serde_json::json!({"n": 2})))
            .unwrap();
        events
            .send(("wanted".to_string(), serde_json::json!({"n": 3})))
            .unwrap();
        events
            .send(("wanted".to_string(), serde_json::json!({"n": 4})))
            .unwrap();
        forwarder.await.unwrap();

        assert!(
            write_rx.try_recv().is_err(),
            "forwarder must stop after Lagged"
        );

        let notice: serde_json::Value =
            serde_json::from_str(&resync_rx.recv().await.unwrap()).unwrap();
        assert_eq!(notice["event"]["type"], RESYNC_REQUIRED_EVENT);
        assert_eq!(notice["event"]["missed"], 2);
    }

    #[tokio::test]
    async fn writer_prioritizes_resync_over_full_normal_queue_and_closes_with_eof() {
        let (write_tx, write_rx) = mpsc::channel(2);
        let (resync_tx, resync_rx) = mpsc::channel(1);
        write_tx.send("ordinary-1\n".to_string()).await.unwrap();
        write_tx.send("ordinary-2\n".to_string()).await.unwrap();
        let notice = resync_required_line(9);
        resync_tx.send(notice.clone()).await.unwrap();

        let (server, mut client) = tokio::io::duplex(128);
        // Keep the read half alive, just as handle_connection does.
        let (_server_reader, server_writer) = tokio::io::split(server);
        let writer = tokio::spawn(run_ipc_writer(server_writer, write_rx, resync_rx));
        let mut received = Vec::new();
        tokio::time::timeout(
            std::time::Duration::from_secs(2),
            client.read_to_end(&mut received),
        )
        .await
        .expect("writer must explicitly shut down the split stream")
        .unwrap();
        writer.await.unwrap();

        assert_eq!(received, notice.as_bytes());
    }
}
