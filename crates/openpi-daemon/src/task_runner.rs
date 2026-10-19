use chrono::Utc;
use openpi_proto::SessionMode;
use openpi_scheduler::{DagEngine, Scheduler, TaskLogWriter, TaskStep};
use openpi_storage::{Storage, TaskRecord, TaskRunRecord, TaskStepRunRecord};
use serde_json::json;
use tokio_util::sync::CancellationToken;
use tracing::{error, info, warn};

use crate::supervisor::Supervisor;

/// Persist the dropped-worker receipt even during runtime teardown. Session
/// cleanup is best-effort and requires a runtime that is still being driven;
/// this guard does not claim to join cleanup during process/runtime shutdown.
struct TaskRunDropGuard {
    scheduler: Scheduler,
    supervisor: Supervisor,
    run_id: String,
    session_id: Option<String>,
    armed: bool,
}

impl TaskRunDropGuard {
    fn new(scheduler: Scheduler, supervisor: Supervisor, run_id: String) -> Self {
        Self {
            scheduler,
            supervisor,
            run_id,
            session_id: None,
            armed: true,
        }
    }

    fn set_session(&mut self, session_id: String) {
        self.session_id = Some(session_id);
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for TaskRunDropGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        if let Err(error) = self.scheduler.abandon_run(&self.run_id) {
            warn!(
                "Failed to settle dropped task run {}: {}",
                self.run_id, error
            );
        }
        let Some(session_id) = self.session_id.take() else {
            return;
        };
        let supervisor = self.supervisor.clone();
        let run_id = self.run_id.clone();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                // delete_session already aborts and joins. Never delete metadata
                // after a failed stop or implicitly retry the stop barrier.
                if let Err(error) = supervisor.delete_session(&session_id).await {
                    warn!(
                        "Failed to clean dropped task run {} session {}: {}",
                        run_id, session_id, error
                    );
                }
            });
        } else {
            warn!(
                "Dropped task run {} without a Tokio runtime; session {} cleanup not scheduled",
                self.run_id, session_id
            );
        }
    }
}

async fn complete_initialization_failure(
    scheduler: &Scheduler,
    run_id: &str,
    task_id: &str,
    error: &str,
) {
    if let Err(e) = scheduler
        .complete_run(run_id, "failed", 1, None, Some(error))
        .await
    {
        warn!(
            "Failed to record initialization failure for run {}: {}",
            run_id, e
        );
    }
    if let Err(e) = scheduler.advance_task_schedule(task_id) {
        warn!(
            "Failed to advance schedule for task {} after initialization failure: {}",
            task_id, e
        );
    }
}

fn broadcast_persisted_completion(
    storage: &Storage,
    event_tx: &tokio::sync::broadcast::Sender<(String, serde_json::Value)>,
    run_id: &str,
    task_id: &str,
    task_title: &str,
    _summary: Option<&str>,
    _error: Option<&str>,
) {
    let run = match storage.get_run(run_id) {
        Ok(Some(run)) => run,
        Ok(None) => {
            warn!("Cannot broadcast completion for missing run {}", run_id);
            return;
        }
        Err(e) => {
            warn!("Cannot read persisted status for run {}: {}", run_id, e);
            return;
        }
    };
    let status = run.status.as_str();
    if !matches!(status, "succeeded" | "failed" | "cancelled") {
        warn!(
            "Cannot broadcast completion for nonterminal run {} with status {}",
            run_id, status
        );
        return;
    }
    let mut event = json!({
        "type": "task_run_completed",
        "runId": run_id,
        "taskId": task_id,
        "taskTitle": task_title,
        "status": status
    });
    // A concurrent writer may have won with a different payload. The caller's
    // result hints are not receipts: use the same persisted row as the status.
    if status == "succeeded" {
        if let Some(summary) = run.result.as_deref() {
            event["summary"] = json!(summary);
        }
    } else if status == "failed" {
        if let Some(error) = run.error.as_deref() {
            event["error"] = json!(error);
        }
    }
    let _ = event_tx.send(("task-scheduler".to_string(), event));
}

/// 异步执行具体的任务运行实例
pub async fn execute_task_run(
    task: TaskRecord,
    run: TaskRunRecord,
    scheduler: Scheduler,
    supervisor: Supervisor,
    storage: Storage,
    pi_cli_path: String,
) {
    let run_id = run.id.clone();
    let task_id = task.id.clone();
    // 获取并绑定取消令牌；缺失令牌绝不创建替代令牌继续执行。
    let cancel_token = match scheduler.get_cancel_token(&run_id).await {
        Some(token) => token,
        None => {
            match storage.get_run(&run_id) {
                Ok(Some(persisted)) if persisted.status == "cancelled" => {
                    broadcast_persisted_completion(
                        &storage,
                        &supervisor.event_tx,
                        &run_id,
                        &task_id,
                        &task.title,
                        None,
                        None,
                    );
                    return;
                }
                Ok(Some(persisted)) => {
                    let err_msg = format!(
                        "Cannot start task run {}: active cancellation token missing (persisted status: {})",
                        run_id, persisted.status
                    );
                    error!("{}", err_msg);
                    complete_initialization_failure(&scheduler, &run_id, &task_id, &err_msg).await;
                    broadcast_persisted_completion(
                        &storage,
                        &supervisor.event_tx,
                        &run_id,
                        &task_id,
                        &task.title,
                        None,
                        Some(&err_msg),
                    );
                }
                Ok(None) => warn!("Cannot start missing task run {}", run_id),
                Err(e) => warn!("Cannot read persisted task run {}: {}", run_id, e),
            }
            return;
        }
    };
    let mut drop_guard =
        TaskRunDropGuard::new(scheduler.clone(), supervisor.clone(), run_id.clone());
    let mut log_writer = TaskLogWriter::new(&run_id);

    log_writer.write_stdout(&format!(
        "=== [Task Run Started] ===\nTask: {} ({})\nRun ID: {}\nTrigger: {}\nStarted At: {}\n\n",
        task.title,
        task.id,
        run_id,
        run.trigger,
        run.started_at.as_deref().unwrap_or("")
    ));

    let _ = supervisor.event_tx.send((
        "task-scheduler".to_string(),
        json!({
            "type": "task_run_started",
            "runId": run_id,
            "taskId": task.id,
            "taskTitle": task.title,
            "trigger": run.trigger
        }),
    ));

    let cwd = task
        .cwd
        .clone()
        .unwrap_or_else(|| std::env::var("HOME").unwrap_or_else(|_| ".".to_string()));
    let task_session_id = format!("task-session-{}", run_id);

    // 创建专属临时会话（in_memory: true，避免干扰常规桌面历史）
    // Arm before create_session: it may be dropped after insertion but while
    // awaiting record persistence.
    drop_guard.set_session(task_session_id.clone());
    let session_res = supervisor
        .create_session(
            task_session_id.clone(),
            cwd.clone(),
            SessionMode::Code,
            task.model.clone(),
            Some(format!("Scheduled Task: {}", task.title)),
            Some(true),
        )
        .await;

    if let Err(e) = session_res {
        let err_msg = format!("Failed to create task session: {}", e);
        error!("{}", err_msg);
        log_writer.write_stderr(&format!("[Error] {}\n", err_msg));
        complete_initialization_failure(&scheduler, &run_id, &task_id, &err_msg).await;
        broadcast_persisted_completion(
            &storage,
            &supervisor.event_tx,
            &run_id,
            &task_id,
            &task.title,
            None,
            Some(&err_msg),
        );
        return;
    }

    if let Err(e) = supervisor
        .ensure_process(&task_session_id, &pi_cli_path)
        .await
    {
        let err_msg = format!("Failed to ensure session process: {}", e);
        error!("{}", err_msg);
        log_writer.write_stderr(&format!("[Error] {}\n", err_msg));
        if let Err(error) = supervisor.delete_session(&task_session_id).await {
            warn!(
                "Failed to clean initialization session {}: {}",
                task_session_id, error
            );
        }
        drop_guard.session_id = None;
        complete_initialization_failure(&scheduler, &run_id, &task_id, &err_msg).await;
        broadcast_persisted_completion(
            &storage,
            &supervisor.event_tx,
            &run_id,
            &task_id,
            &task.title,
            None,
            Some(&err_msg),
        );
        return;
    }

    // 检查是否有 DAG Steps
    let steps: Vec<TaskStep> = task
        .steps
        .as_ref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default();

    let exec_result: Result<String, String> = if steps.is_empty() {
        // 单提示词直接执行
        execute_turn(
            &task_session_id,
            &task.prompt,
            &supervisor,
            &mut log_writer,
            cancel_token.clone(),
        )
        .await
    } else {
        // 多步骤 DAG 拓扑排序执行
        execute_dag_steps(
            &task_session_id,
            &run_id,
            &steps,
            &supervisor,
            &storage,
            &mut log_writer,
            cancel_token.clone(),
        )
        .await
    };

    // 清理临时会话
    let cleanup_result = supervisor.delete_session(&task_session_id).await;
    drop_guard.session_id = None;
    let exec_result = match cleanup_result {
        Ok(()) => exec_result,
        Err(error) => {
            warn!(
                "Failed to clean task session {}: {}",
                task_session_id, error
            );
            Err(match exec_result {
                Ok(_) => format!("Task session cleanup failed: {}", error),
                Err(original) => format!("{}; task session cleanup failed: {}", original, error),
            })
        }
    };

    // 回写成功后才广播；广播的 payload 也必须来自获胜的持久化回执。
    let completion = if cancel_token.is_cancelled() {
        log_writer.write_stderr("\n=== [Task Run Cancelled] ===\n");
        scheduler
            .complete_run(&run_id, "cancelled", 130, None, Some("Cancelled by user"))
            .await
    } else {
        match exec_result {
            Ok(summary) => {
                log_writer.write_stdout(&format!(
                    "\n=== [Task Run Succeeded] ===\nSummary:\n{}\n",
                    summary
                ));
                scheduler
                    .complete_run(&run_id, "succeeded", 0, Some(&summary), None)
                    .await
            }
            Err(err) => {
                log_writer.write_stderr(&format!("\n=== [Task Run Failed] ===\nError: {}\n", err));
                scheduler
                    .complete_run(&run_id, "failed", 1, None, Some(&err))
                    .await
            }
        }
    };
    if let Err(error) = completion {
        warn!("Failed to persist completion for run {}: {}", run_id, error);
        return; // guard remains armed; no fabricated completion or schedule advance
    }
    broadcast_persisted_completion(
        &storage,
        &supervisor.event_tx,
        &run_id,
        &task_id,
        &task.title,
        None,
        None,
    );

    // 推进任务下次执行时间
    if let Err(e) = scheduler.advance_task_schedule(&task_id) {
        warn!("Failed to advance schedule for task {}: {}", task_id, e);
    }
    drop_guard.disarm();
}

async fn execute_turn(
    session_id: &str,
    prompt: &str,
    supervisor: &Supervisor,
    log_writer: &mut TaskLogWriter,
    cancel_token: CancellationToken,
) -> Result<String, String> {
    let mut rx = supervisor.subscribe_events();
    let prompt_cmd = json!({
        "type": "prompt",
        "message": prompt
    });

    if let Err(e) = supervisor.send_rpc(session_id, &prompt_cmd).await {
        return Err(format!("Failed to send prompt RPC: {}", e));
    }

    let mut final_text = String::new();
    let mut settled = false;
    let mut stream_error: Option<String> = None;
    let start = std::time::Instant::now();
    let max_duration = std::time::Duration::from_secs(600); // 10 minutes timeout per step

    loop {
        if cancel_token.is_cancelled() {
            let _ = supervisor
                .send_rpc(session_id, &json!({ "type": "abort" }))
                .await;
            return Err("Execution cancelled".to_string());
        }

        if start.elapsed() > max_duration {
            let _ = supervisor
                .send_rpc(session_id, &json!({ "type": "abort" }))
                .await;
            return Err("Task execution timed out (exceeded 10 minutes)".to_string());
        }

        tokio::select! {
            _ = cancel_token.cancelled() => {
                let _ = supervisor.send_rpc(session_id, &json!({ "type": "abort" })).await;
                return Err("Execution cancelled".to_string());
            }
            event_res = tokio::time::timeout(std::time::Duration::from_millis(500), rx.recv()) => {
                match event_res {
                    Ok(Ok((sid, ev))) => {
                        if sid == session_id {
                            let ev_type = ev.get("type").and_then(|v| v.as_str()).unwrap_or("");
                            match ev_type {
                                "tool_execution_start" => {
                                    let tool_name = ev.get("toolName")
                                        .or_else(|| ev.get("tool"))
                                        .or_else(|| ev.get("name"))
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("unknown");
                                    let args = ev.get("args").map(|a| a.to_string()).unwrap_or_default();
                                    let line = format!("[Tool Call] {}({})\n", tool_name, args);
                                    log_writer.write_stdout(&line);
                                }
                                "tool_execution_end" => {
                                    let tool_name = ev.get("toolName")
                                        .or_else(|| ev.get("tool"))
                                        .or_else(|| ev.get("name"))
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("unknown");
                                    let res = ev.get("result").and_then(|v| v.as_str()).unwrap_or("");
                                    let line = format!("[Tool Result] {}\n{}\n", tool_name, res);
                                    log_writer.write_stdout(&line);
                                }
                                "message_chunk" | "content_chunk" => {
                                    if let Some(text) = ev.get("text").or_else(|| ev.get("chunk")).and_then(|v| v.as_str()) {
                                        log_writer.write_stdout(text);
                                        final_text.push_str(text);
                                    }
                                }
                                "message_update" => {
                                    if let Some(am_event) = ev.get("assistantMessageEvent") {
                                        if am_event.get("type").and_then(|t| t.as_str()) == Some("text_delta") {
                                            if let Some(delta) = am_event.get("delta").and_then(|d| d.as_str()) {
                                                log_writer.write_stdout(delta);
                                                final_text.push_str(delta);
                                            }
                                        }
                                    }
                                }
                                "message" | "message_end" => {
                                    if let Some(msg) = ev.get("message") {
                                        if let Some(arr) = msg.get("content").and_then(|v| v.as_array()) {
                                            let mut parts = Vec::new();
                                            for item in arr {
                                                if item.get("type").and_then(|t| t.as_str()) == Some("text") {
                                                    if let Some(txt) = item.get("text").and_then(|t| t.as_str()) {
                                                        parts.push(txt);
                                                    }
                                                }
                                            }
                                            if !parts.is_empty() {
                                                let joined = parts.join("\n");
                                                if final_text.is_empty() {
                                                    log_writer.write_stdout(&joined);
                                                }
                                                final_text = joined;
                                            }
                                        } else if let Some(c) = msg.get("content").and_then(|v| v.as_str()) {
                                            if !c.trim().is_empty() {
                                                if final_text.is_empty() {
                                                    log_writer.write_stdout(c);
                                                }
                                                final_text = c.to_string();
                                            }
                                        }
                                    } else if let Some(c) = ev.get("content").and_then(|v| v.as_str()) {
                                        if !c.trim().is_empty() {
                                            final_text = c.to_string();
                                        }
                                    }
                                }
                                "stream_error" => {
                                    let err = ev.get("error").and_then(|v| v.as_str()).unwrap_or("Stream error");
                                    let line = format!("[Stream Error] {}\n", err);
                                    log_writer.write_stderr(&line);
                                    stream_error = Some(err.to_string());
                                }
                                "agent_settled" => {
                                    match agent_settled_result(&ev) {
                                        Ok(()) => {
                                            settled = true;
                                            break;
                                        }
                                        Err(err) => {
                                            stream_error = Some(err);
                                            break;
                                        }
                                    }
                                }
                                // These are informational/legacy boundary events. The
                                // session manager publishes turn_end before agent_settled,
                                // so neither may terminate a task turn early.
                                "turn_end" | "agent_end" => {}
                                _ => {}
                            }
                        }
                    }
                    Ok(Err(_)) => {
                        // Channel closed or lagged
                        break;
                    }
                    Err(_) => {
                        // Timeout tick: check if session is still running
                        let is_running = supervisor.is_session_running(session_id).await;
                        if !is_running {
                            break;
                        }
                    }
                }
            }
        }
    }

    if let Some(err) = stream_error {
        return Err(err);
    }
    if !settled {
        return Err("Agent turn ended without explicit settled success".to_string());
    }
    if final_text.trim().is_empty() {
        return Err("Agent settled without a response".to_string());
    }

    Ok(final_text)
}

/// The session manager's settled event is the sole authoritative terminal event
/// for task turns. In particular, `turn_end`/`agent_end` can precede it, while a
/// settled event with a non-success status must never be treated as success.
fn agent_settled_result(ev: &serde_json::Value) -> Result<(), String> {
    match ev.get("status").and_then(|status| status.as_str()) {
        Some("succeeded") => Ok(()),
        Some(status) => Err(format!("Agent turn settled with status {}", status)),
        None => Err("Agent settled without a status".to_string()),
    }
}

async fn execute_dag_steps(
    session_id: &str,
    run_id: &str,
    steps: &[TaskStep],
    supervisor: &Supervisor,
    storage: &Storage,
    log_writer: &mut TaskLogWriter,
    cancel_token: CancellationToken,
) -> Result<String, String> {
    let dag = DagEngine::from_steps(steps).map_err(|e| format!("Failed to build DAG: {}", e))?;
    let plan = dag.plan_execution()?;

    log_writer.write_stdout(&format!(
        "--- DAG Plan: {} steps scheduled ---\n",
        plan.len()
    ));

    let mut step_summaries = Vec::new();

    for (idx, step) in plan.iter().enumerate() {
        if cancel_token.is_cancelled() {
            return Err("DAG execution cancelled".to_string());
        }

        let step_run_id = format!("sr-{}-{}", run_id, step.id);
        let now = Utc::now().to_rfc3339();

        let step_record = TaskStepRunRecord {
            id: step_run_id.clone(),
            run_id: run_id.to_string(),
            step_id: step.id.clone(),
            status: "running".into(),
            started_at: Some(now.clone()),
            finished_at: None,
            exit_code: None,
            error: None,
        };
        let _ = storage.insert_step_run(&step_record);

        log_writer.write_stdout(&format!(
            "\n>>> [Step {}/{}: {} ({})] <<<\nPrompt: {}\n\n",
            idx + 1,
            plan.len(),
            step.title,
            step.id,
            step.prompt
        ));

        let res = execute_turn(
            session_id,
            &step.prompt,
            supervisor,
            log_writer,
            cancel_token.clone(),
        )
        .await;

        let finish_now = Utc::now().to_rfc3339();

        match res {
            Ok(output) => {
                let _ =
                    storage.update_step_run_finish(&step_run_id, "succeeded", 0, None, &finish_now);
                step_summaries.push(format!("Step '{}': {}", step.title, output));
            }
            Err(err) => {
                let _ = storage.update_step_run_finish(
                    &step_run_id,
                    "failed",
                    1,
                    Some(&err),
                    &finish_now,
                );
                log_writer.write_stderr(&format!("\n[Step Failed] {}: {}\n", step.title, err));
                return Err(format!("Step '{}' failed: {}", step.title, err));
            }
        }
    }

    Ok(step_summaries.join("\n\n"))
}

/// 后台常驻定时调度轮询循环
pub async fn run_scheduler_loop(
    scheduler: Scheduler,
    supervisor: Supervisor,
    storage: Storage,
    pi_cli_path: String,
) {
    info!("Starting Scheduler Background Worker Loop (interval: 5s)...");
    let mut interval = tokio::time::interval(std::time::Duration::from_secs(5));

    loop {
        interval.tick().await;

        let now = Utc::now().to_rfc3339();
        let due_tasks = match storage.get_due_tasks(&now) {
            Ok(tasks) => tasks,
            Err(e) => {
                warn!("Scheduler worker error querying due tasks: {}", e);
                continue;
            }
        };

        for task in due_tasks {
            info!(
                "Scheduler found due task: '{}' (id: {})",
                task.title, task.id
            );

            let trigger_type = if task.schedule.contains("cron") {
                "cron"
            } else {
                "once"
            };

            // 1. 触发创建 run 记录
            let run = match scheduler.trigger_due_task(&task.id, trigger_type) {
                Ok(Some(r)) => r,
                Ok(None) => continue, // another process claimed it
                Err(e) => {
                    warn!("Failed to claim run for task {}: {}", task.id, e);
                    continue;
                }
            };

            // 2. 异步启动执行
            let t_clone = task.clone();
            let sched_clone = scheduler.clone();
            let sup_clone = supervisor.clone();
            let stor_clone = storage.clone();
            let cli_clone = pi_cli_path.clone();

            tokio::spawn(async move {
                execute_task_run(t_clone, run, sched_clone, sup_clone, stor_clone, cli_clone).await;
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Duration;

    fn dropped_run_fixture() -> (Storage, Scheduler, TaskRunRecord) {
        let storage = Storage::in_memory().unwrap();
        let scheduler = Scheduler::new(storage.clone());
        let now = Utc::now().to_rfc3339();
        let task = TaskRecord {
            id: format!("drop-test-{}", uuid::Uuid::new_v4()),
            title: "drop regression".into(),
            prompt: "never contact a model".into(),
            cwd: None,
            schedule: r#"{"kind":"once","runAt":"2099-01-01T00:00:00Z"}"#.into(),
            status: "active".into(),
            next_run_at: None,
            created_at: now.clone(),
            updated_at: now,
            model: None,
            steps: None,
        };
        storage.insert_task(&task).unwrap();
        let run = scheduler.trigger_task(&task.id, "manual").unwrap();
        (storage, scheduler, run)
    }

    #[test]
    fn agent_settled_requires_succeeded_status() {
        assert_eq!(
            agent_settled_result(&json!({
                "type": "agent_settled",
                "status": "succeeded"
            })),
            Ok(())
        );
        assert_eq!(
            agent_settled_result(&json!({
                "type": "agent_settled",
                "status": "failed"
            })),
            Err("Agent turn settled with status failed".to_string())
        );
        assert_eq!(
            agent_settled_result(&json!({
                "type": "agent_settled",
                "status": "cancelled"
            })),
            Err("Agent turn settled with status cancelled".to_string())
        );
    }

    #[test]
    fn turn_end_and_agent_end_do_not_precede_settled_success() {
        let events = [
            json!({"type": "turn_end", "status": "succeeded"}),
            json!({"type": "agent_end", "status": "succeeded"}),
            json!({"type": "agent_settled", "status": "succeeded"}),
        ];
        let mut settled = false;
        for event in events {
            match event.get("type").and_then(|value| value.as_str()) {
                Some("agent_settled") => {
                    agent_settled_result(&event).unwrap();
                    settled = true;
                }
                Some("turn_end" | "agent_end") => {}
                _ => {}
            }
            assert!(!settled || event["type"] == "agent_settled");
        }
        assert!(settled);
    }

    #[test]
    fn dropped_worker_settles_receipt_without_a_live_runtime() {
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let (storage, scheduler, run, token, guard) = runtime.block_on(async {
            let (storage, scheduler, run) = dropped_run_fixture();
            let token = scheduler.get_cancel_token(&run.id).await.unwrap();
            let guard = TaskRunDropGuard::new(scheduler.clone(), Supervisor::new(), run.id.clone());
            (storage, scheduler, run, token, guard)
        });
        drop(runtime);
        drop(guard);
        assert!(token.is_cancelled());
        let receipt = storage.get_run(&run.id).unwrap().unwrap();
        assert_eq!(receipt.status, "cancelled");
        assert_eq!(receipt.exit_code, Some(130));
        assert_eq!(receipt.error.as_deref(), Some("Task worker future dropped"));
        assert!(
            futures_util::FutureExt::now_or_never(scheduler.get_cancel_token(&run.id))
                .unwrap()
                .is_none()
        );
    }

    #[tokio::test]
    async fn aborted_worker_cleans_session_and_releases_token() {
        let (storage, scheduler, run) = dropped_run_fixture();
        let supervisor = Supervisor::new();
        let session_id = format!("task-session-{}", run.id);
        let (ready, wait_ready) = tokio::sync::oneshot::channel();
        let worker_scheduler = scheduler.clone();
        let worker_supervisor = supervisor.clone();
        let worker_run_id = run.id.clone();
        let worker_session_id = session_id.clone();
        let token = scheduler.get_cancel_token(&run.id).await.unwrap();
        let worker = tokio::spawn(async move {
            let mut guard =
                TaskRunDropGuard::new(worker_scheduler, worker_supervisor.clone(), worker_run_id);
            guard.set_session(worker_session_id.clone());
            worker_supervisor
                .create_session(
                    worker_session_id,
                    std::env::temp_dir().to_string_lossy().into_owned(),
                    SessionMode::Code,
                    None,
                    None,
                    Some(true),
                )
                .await
                .unwrap();
            ready.send(()).unwrap();
            std::future::pending::<()>().await;
            drop(guard);
        });
        wait_ready.await.unwrap();
        worker.abort();
        assert!(worker.await.unwrap_err().is_cancelled());
        assert!(token.is_cancelled());
        assert!(scheduler.get_cancel_token(&run.id).await.is_none());
        assert_eq!(
            storage.get_run(&run.id).unwrap().unwrap().status,
            "cancelled"
        );
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while supervisor
                .list_sessions()
                .await
                .iter()
                .any(|s| s.session_id == session_id)
            {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("drop cleanup must delete the ephemeral session on a live runtime");
    }

    #[tokio::test]
    async fn drop_guard_cannot_overwrite_a_finished_receipt() {
        let (storage, scheduler, run) = dropped_run_fixture();
        let guard = TaskRunDropGuard::new(scheduler.clone(), Supervisor::new(), run.id.clone());
        scheduler
            .complete_run(&run.id, "succeeded", 0, Some("original"), None)
            .await
            .unwrap();
        let original = serde_json::to_value(storage.get_run(&run.id).unwrap().unwrap()).unwrap();
        drop(guard);
        assert_eq!(
            serde_json::to_value(storage.get_run(&run.id).unwrap().unwrap()).unwrap(),
            original
        );
    }

    #[tokio::test]
    async fn completion_events_require_a_terminal_receipt_and_use_its_payload() {
        for status in ["succeeded", "failed"] {
            let (storage, scheduler, run) = dropped_run_fixture();
            let (events, mut receiver) = tokio::sync::broadcast::channel(4);
            broadcast_persisted_completion(
                &storage,
                &events,
                &run.id,
                &run.task_id,
                "fixture",
                Some("unpersisted"),
                Some("unpersisted"),
            );
            assert!(
                receiver.try_recv().is_err(),
                "running is not a completion receipt"
            );
            scheduler
                .complete_run(
                    &run.id,
                    status,
                    7,
                    Some("original result"),
                    Some("original error"),
                )
                .await
                .unwrap();
            scheduler
                .complete_run(&run.id, "failed", 9, Some("late"), Some("late"))
                .await
                .unwrap();
            broadcast_persisted_completion(
                &storage,
                &events,
                &run.id,
                &run.task_id,
                "fixture",
                Some("late result"),
                Some("late error"),
            );
            let (_, event) = receiver.try_recv().unwrap();
            assert_eq!(event["status"], status);
            if status == "succeeded" {
                assert_eq!(event["summary"], "original result");
                assert!(event.get("error").is_none());
            } else {
                assert_eq!(event["error"], "original error");
                assert!(event.get("summary").is_none());
            }
        }
    }

    async fn run_failed_scheduled_task(
        schedule: &str,
        id: &str,
    ) -> (Storage, TaskRecord, TaskRunRecord) {
        let storage = Storage::in_memory().expect("in-memory storage");
        let scheduler = Scheduler::new(storage.clone());
        let now = Utc::now();
        let task = TaskRecord {
            id: id.to_string(),
            title: "early failure regression".into(),
            prompt: "this must fail before a model request".into(),
            cwd: None,
            schedule: schedule.to_string(),
            status: "active".into(),
            next_run_at: Some((now - Duration::minutes(1)).to_rfc3339()),
            created_at: now.to_rfc3339(),
            updated_at: now.to_rfc3339(),
            model: None,
            steps: None,
        };
        storage.insert_task(&task).expect("insert task");
        let run = scheduler
            .trigger_task(&task.id, "once")
            .expect("claim task run");

        // Inject into the exact settlement path used by both early returns;
        // never depend on or contact a developer's configured model.
        complete_initialization_failure(
            &scheduler,
            &run.id,
            &task.id,
            "injected initialization failure",
        )
        .await;

        (storage, task, run)
    }

    #[tokio::test]
    async fn execute_task_run_early_failure_completes_once_schedule() {
        let (storage, task, run) = run_failed_scheduled_task(
            r#"{"kind":"once","runAt":"2000-01-01T00:00:00Z"}"#,
            "task-runner-regression-once",
        )
        .await;

        let failed_run = storage
            .get_run(&run.id)
            .expect("read run")
            .expect("run exists");
        assert_eq!(failed_run.status, "failed");
        assert_eq!(failed_run.exit_code, Some(1));
        assert_eq!(
            storage.get_task(&task.id).unwrap().unwrap().status,
            "completed"
        );
        assert!(storage
            .get_due_tasks(&Utc::now().to_rfc3339())
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn execute_task_run_early_failure_advances_cron_schedule() {
        let (storage, task, run) = run_failed_scheduled_task(
            r#"{"kind":"cron","expression":"* * * * *"}"#,
            "task-runner-regression-cron",
        )
        .await;

        let failed_run = storage
            .get_run(&run.id)
            .expect("read run")
            .expect("run exists");
        let updated_task = storage.get_task(&task.id).unwrap().unwrap();
        assert_eq!(failed_run.status, "failed");
        assert_eq!(failed_run.exit_code, Some(1));
        assert!(updated_task.next_run_at.is_some());
        assert!(updated_task.next_run_at.unwrap() > Utc::now().to_rfc3339());
        assert!(storage
            .get_due_tasks(&Utc::now().to_rfc3339())
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn completion_event_uses_cancelled_persisted_status_after_late_success() {
        let storage = Storage::in_memory().expect("in-memory storage");
        let scheduler = Scheduler::new(storage.clone());
        let now = Utc::now().to_rfc3339();
        let task = TaskRecord {
            id: "late-completion-task".into(),
            title: "late completion".into(),
            prompt: "unused".into(),
            cwd: None,
            schedule: r#"{"kind":"once","runAt":"2099-01-01T00:00:00Z"}"#.into(),
            status: "active".into(),
            next_run_at: None,
            created_at: now.clone(),
            updated_at: now,
            model: None,
            steps: None,
        };
        storage.insert_task(&task).expect("insert task");
        let run = scheduler
            .trigger_task(&task.id, "manual")
            .expect("create run");
        scheduler
            .cancel_run(&run.id)
            .await
            .expect("cancel succeeds")
            .expect("run exists");

        let (event_tx, mut events) = tokio::sync::broadcast::channel(1);
        broadcast_persisted_completion(
            &storage,
            &event_tx,
            &run.id,
            &task.id,
            &task.title,
            Some("late success"),
            None,
        );
        let (_, event) = events.try_recv().expect("completion event");
        assert_eq!(event["status"], "cancelled");
        assert!(event.get("summary").is_none());
    }

    #[tokio::test]
    async fn cancelled_before_worker_start_never_starts_or_recreates_token() {
        let storage = Storage::in_memory().unwrap();
        let scheduler = Scheduler::new(storage.clone());
        let now = Utc::now().to_rfc3339();
        let task = TaskRecord {
            id: format!("cancel-before-worker-{}", uuid::Uuid::new_v4()),
            title: "cancel before worker".into(),
            prompt: "This prompt must never execute".into(),
            cwd: None,
            schedule: r#"{"kind":"once","runAt":"2099-01-01T00:00:00Z"}"#.into(),
            status: "active".into(),
            next_run_at: None,
            created_at: now.clone(),
            updated_at: now,
            model: Some("must-not-contact/missing-model".into()),
            steps: None,
        };
        storage.insert_task(&task).unwrap();
        let run = scheduler.trigger_task(&task.id, "manual").unwrap();
        scheduler.cancel_run(&run.id).await.unwrap();
        let supervisor = Supervisor::new();
        let mut events = supervisor.event_tx.subscribe();
        execute_task_run(
            task,
            run.clone(),
            scheduler.clone(),
            supervisor.clone(),
            storage.clone(),
            String::new(),
        )
        .await;
        assert!(scheduler.get_cancel_token(&run.id).await.is_none());
        assert_eq!(
            storage.get_run(&run.id).unwrap().unwrap().status,
            "cancelled"
        );
        let (_, event) = events.try_recv().expect("cancelled completion event");
        assert_eq!(event["type"], "task_run_completed");
        assert_eq!(event["status"], "cancelled");
        assert!(
            events.try_recv().is_err(),
            "must not emit task/session start events"
        );
        assert!(!supervisor
            .list_sessions()
            .await
            .iter()
            .any(|session| session.session_id == format!("task-session-{}", run.id)));
    }
}
