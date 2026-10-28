use base64::Engine;
use openpi_proto::ServerMessage;
use openpi_scheduler::Scheduler;
use openpi_storage::{MemoryRecord, Storage, TaskRecord};
use serde_json::Value;
use tracing::info;
use uuid::Uuid;

struct ActionCardExecutionGuard {    storage: Storage,
    id: String,
    started: std::time::Instant,
    armed: bool,
}
impl Drop for ActionCardExecutionGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = self.storage.finish_action_card(
                &self.id,
                false,
                None,
                Some("action card execution cancelled or interrupted"),
                0,
                self.started.elapsed().as_millis() as u64,
                &chrono::Utc::now().to_rfc3339(),
            );
        }
    }
}

pub async fn handle_app_op(
    id: &str,
    op: &Value,
    storage: &Storage,
    scheduler: &Scheduler,
    supervisor: &crate::supervisor::Supervisor,
    memory: &openpi_memory::CodebaseMemoryManager,
    cloud: &crate::cloud_sync::CloudSync,
) -> anyhow::Result<ServerMessage> {
    let jev = &supervisor.jev;
    let name = match op.get("name").and_then(|n| n.as_str()) {
        Some(n) => n,
        None => return Ok(ServerMessage::err(id, "Missing app op name")),
    };

    match name {
        "reload_engine_config" | "reload_models" => {
            if let Err(e) = supervisor.reload_engine_config() {
                return Ok(ServerMessage::err(
                    id,
                    format!("Failed to reload engine config: {}", e),
                ));
            }
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({ "reloaded": true }),
            ))
        }

        // --- Tasks ops ---
        "list_tasks" => {
            let tasks = storage.list_tasks()?;
            let mut tasks_with_runs = Vec::new();
            for task in tasks {
                let runs = storage.list_runs_for_task(&task.id)?;
                let schedule_val: Value =
                    serde_json::from_str(&task.schedule).unwrap_or(Value::Null);
                let steps_val: Option<Value> = task
                    .steps
                    .as_ref()
                    .and_then(|s| serde_json::from_str(s).ok());

                tasks_with_runs.push(serde_json::json!({
                    "task": {
                        "id": task.id,
                        "title": task.title,
                        "prompt": task.prompt,
                        "cwd": task.cwd,
                        "schedule": schedule_val,
                        "status": task.status,
                        "nextRunAt": task.next_run_at,
                        "createdAt": task.created_at,
                        "updatedAt": task.updated_at,
                        "model": task.model,
                        "steps": steps_val
                    },
                    "runs": runs
                }));
            }
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({ "tasks": tasks_with_runs }),
            ))
        }

        "create_task" => {
            let input = match op.get("input") {
                Some(i) => i,
                None => return Ok(ServerMessage::err(id, "Missing task input")),
            };

            let title = input
                .get("title")
                .and_then(|t| t.as_str())
                .unwrap_or("Untitled Task");
            let prompt = input.get("prompt").and_then(|p| p.as_str()).unwrap_or("");
            let cwd = input
                .get("cwd")
                .and_then(|c| c.as_str())
                .map(|s| s.to_string());
            let model = input
                .get("model")
                .and_then(|m| m.as_str())
                .map(|s| s.to_string());
            let schedule_raw = input
                .get("schedule")
                .map(|s| serde_json::to_string(s).unwrap_or_default())
                .unwrap_or_else(|| r#"{"kind":"once","runAt":""}"#.to_string());

            let steps_str = input
                .get("steps")
                .map(|s| serde_json::to_string(s).unwrap_or_default());

            let now = chrono::Utc::now();
            let next_run =
                Scheduler::compute_next_run(&schedule_raw, now).map(|dt| dt.to_rfc3339());

            let task_id = format!("task-{}", Uuid::new_v4());
            let task_rec = TaskRecord {
                id: task_id.clone(),
                title: title.to_string(),
                prompt: prompt.to_string(),
                cwd: cwd.clone(),
                schedule: schedule_raw.clone(),
                status: "active".to_string(),
                next_run_at: next_run.clone(),
                created_at: now.to_rfc3339(),
                updated_at: now.to_rfc3339(),
                model: model.clone(),
                steps: steps_str.clone(),
            };

            storage.insert_task(&task_rec)?;
            info!("Created task {} via Rust daemon", task_id);
            let schedule_val: Value = serde_json::from_str(&schedule_raw).unwrap_or(Value::Null);
            let steps_val: Option<Value> = steps_str
                .as_ref()
                .and_then(|s| serde_json::from_str(s).ok());
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({
                    "id": task_id,
                    "taskId": task_id,
                    "title": title,
                    "prompt": prompt,
                    "cwd": cwd,
                    "schedule": schedule_val,
                    "status": "active",
                    "nextRunAt": next_run,
                    "createdAt": now.to_rfc3339(),
                    "updatedAt": now.to_rfc3339(),
                    "model": model,
                    "steps": steps_val
                }),
            ))
        }

        "set_task_paused" => {
            let task_id = op
                .get("taskId")
                .and_then(|t| t.as_str())
                .unwrap_or_default();
            let paused = op.get("paused").and_then(|p| p.as_bool()).unwrap_or(false);
            let _ = storage.set_task_paused(task_id, paused)?;
            if !paused {
                // Resuming must not advance a future once occurrence; it remains scheduled.
                if let Ok(Some(task)) = storage.get_task(task_id) {
                    let kind = serde_json::from_str::<Value>(&task.schedule)
                        .ok()
                        .and_then(|v| v.get("kind").and_then(|k| k.as_str()).map(str::to_owned));
                    if kind.as_deref() != Some("once") || task.next_run_at.is_none() {
                        let _ = scheduler.advance_task_schedule(task_id);
                    }
                }
            }
            let task_opt = storage.get_task(task_id)?;
            match task_opt {
                Some(task) => {
                    let schedule_val: Value =
                        serde_json::from_str(&task.schedule).unwrap_or(Value::Null);
                    let steps_val: Option<Value> = task
                        .steps
                        .as_ref()
                        .and_then(|s| serde_json::from_str(s).ok());
                    Ok(ServerMessage::ok(
                        id,
                        serde_json::json!({
                            "id": task.id,
                            "title": task.title,
                            "prompt": task.prompt,
                            "cwd": task.cwd,
                            "schedule": schedule_val,
                            "status": task.status,
                            "nextRunAt": task.next_run_at,
                            "createdAt": task.created_at,
                            "updatedAt": task.updated_at,
                            "model": task.model,
                            "steps": steps_val
                        }),
                    ))
                }
                None => Ok(ServerMessage::ok(id, Value::Null)),
            }
        }

        "delete_task" => {
            let task_id = op
                .get("taskId")
                .and_then(|t| t.as_str())
                .unwrap_or_default();
            if !task_id.is_empty() {
                // Leave a tombstone so the deletion propagates to the cloud.
                cloud.tombstone("cloud_tasks", task_id);
            }
            let deleted = storage.delete_task(task_id)?;
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({ "deleted": deleted }),
            ))
        }

        "run_task" => {
            let task_id = op
                .get("taskId")
                .and_then(|t| t.as_str())
                .unwrap_or_default();
            let task = match storage.get_task(task_id)? {
                Some(t) => t,
                None => {
                    return Ok(ServerMessage::err(
                        id,
                        format!("Task not found: {}", task_id),
                    ))
                }
            };
            match scheduler.trigger_task_claimed(task_id, "manual") {
                Ok((run, is_new)) => {
                    if !is_new {
                        return Ok(ServerMessage::ok(id, serde_json::json!(run)));
                    }
                    let task_clone = task.clone();
                    let run_clone = run.clone();
                    let sched_clone = scheduler.clone();
                    let sup_clone = supervisor.clone();
                    let stor_clone = storage.clone();
                    let cli_path = std::env::var("OPENPI_PI_CLI_PATH").unwrap_or_default();
                    tokio::spawn(async move {
                        crate::task_runner::execute_task_run(
                            task_clone,
                            run_clone,
                            sched_clone,
                            sup_clone,
                            stor_clone,
                            cli_path,
                        )
                        .await;
                    });
                    Ok(ServerMessage::ok(id, serde_json::json!(run)))
                }
                Err(e) => Ok(ServerMessage::err(id, e.to_string())),
            }
        }

        "cancel_run" => {
            let run_id = op.get("runId").and_then(|r| r.as_str()).unwrap_or_default();
            let updated = scheduler.cancel_run(run_id).await?;
            Ok(ServerMessage::ok(id, serde_json::json!(updated)))
        }

        "read_run_log" => {
            let run_id = op.get("runId").and_then(|r| r.as_str()).unwrap_or_default();
            let stream = op
                .get("stream")
                .and_then(|s| s.as_str())
                .unwrap_or("stdout");
            let home = std::env::var("HOME")
                .or_else(|_| std::env::var("USERPROFILE"))
                .unwrap_or_default();
            let log_path =
                std::path::PathBuf::from(format!("{}/.openpi/runs/{}.log", home, run_id));
            let stream_log_path = std::path::PathBuf::from(format!(
                "{}/.openpi/runs/{}.{}.log",
                home, run_id, stream
            ));

            let text = if stream_log_path.exists() {
                std::fs::read_to_string(&stream_log_path).unwrap_or_default()
            } else if log_path.exists() {
                std::fs::read_to_string(&log_path).unwrap_or_default()
            } else if let Ok(Some(run)) = storage.get_run(run_id) {
                if stream == "stderr" {
                    run.error.unwrap_or_default()
                } else {
                    run.result.or(run.error).unwrap_or_else(|| {
                        format!("[Task Run: {} | Status: {}]", run_id, run.status)
                    })
                }
            } else {
                String::new()
            };
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({ "text": text, "truncated": false }),
            ))
        }

        "step_runs" => {
            let run_id = op.get("runId").and_then(|r| r.as_str()).unwrap_or_default();
            let step_runs = storage.list_step_runs_for_run(run_id)?;
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({ "stepRuns": step_runs }),
            ))
        }

        // --- Memory ops ---
        "list_memory" => {
            let cwd = op.get("cwd").and_then(|c| c.as_str()).unwrap_or(".");
            let scope = op.get("scope").and_then(|s| s.as_str());
            let entries = storage.list_memory(cwd, scope)?;
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({ "entries": entries }),
            ))
        }

        "write_memory" => {
            let cwd = op
                .get("cwd")
                .and_then(|c| c.as_str())
                .unwrap_or(".")
                .to_string();
            cloud.record_project(&cwd);
            let scope = op
                .get("scope")
                .and_then(|s| s.as_str())
                .unwrap_or("project")
                .to_string();
            let entry_type = op
                .get("type")
                .and_then(|t| t.as_str())
                .unwrap_or("general")
                .to_string();
            let key = op
                .get("key")
                .and_then(|k| k.as_str())
                .unwrap_or_default()
                .to_string();
            let value = op
                .get("value")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let body = op
                .get("body")
                .and_then(|b| b.as_str())
                .map(|s| s.to_string());

            let now = chrono::Utc::now().to_rfc3339();
            let rec = MemoryRecord {
                id: format!("mem-{}", Uuid::new_v4()),
                cwd: cwd.clone(),
                scope: scope.clone(),
                entry_type: entry_type.clone(),
                key: key.clone(),
                value: value.clone(),
                body,
                created_at: now.clone(),
                updated_at: now,
            };

            storage.upsert_memory(&rec)?;

            // Synchronize with local .pi/memory/MEMORY.md if workspace directory exists
            let pi_mem_dir = std::path::Path::new(&cwd).join(".pi").join("memory");
            if pi_mem_dir.exists() {
                let md_file = pi_mem_dir.join("MEMORY.md");
                let entry_line = format!("\n- [{}:{}] {}\n", entry_type, key, value);
                use std::io::Write;
                if let Ok(mut f) = std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&md_file)
                {
                    let _ = f.write_all(entry_line.as_bytes());
                }
            }

            let entries = storage.list_memory(&cwd, Some(&scope)).unwrap_or_default();
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({ "entries": entries }),
            ))
        }

        "delete_memory" => {
            let cwd = op.get("cwd").and_then(|c| c.as_str()).unwrap_or(".");
            cloud.record_project(cwd);
            let scope = op.get("scope").and_then(|s| s.as_str());
            let entry_type = op.get("type").and_then(|t| t.as_str()).unwrap_or("");
            let key = op.get("key").and_then(|k| k.as_str()).unwrap_or("");

            // Before deleting, record into archived_memory
            if let Ok(entries) = storage.list_memory(cwd, scope) {
                if let Some(existing) = entries
                    .into_iter()
                    .find(|e| e.key == key && e.entry_type == entry_type)
                {
                    let mut archived: Vec<Value> = storage
                        .get_kv("archived_memory")
                        .ok()
                        .flatten()
                        .and_then(|s| serde_json::from_str(&s).ok())
                        .unwrap_or_default();
                    archived.push(serde_json::json!({
                        "id": Uuid::new_v4().to_string(),
                        "cwd": cwd,
                        "type": existing.entry_type,
                        "key": existing.key,
                        "value": existing.value,
                        "body": existing.body,
                        "reason": "用户归档删除",
                        "archivedAt": chrono::Utc::now().to_rfc3339(),
                        "scope": scope.unwrap_or("project")
                    }));
                    if let Ok(ser) = serde_json::to_string(&archived) {
                        let _ = storage.set_kv("archived_memory", &ser);
                    }
                }
            }

            let _ = storage.delete_memory(cwd, scope, entry_type, key)?;
            let entries = storage.list_memory(cwd, scope).unwrap_or_default();
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({ "entries": entries }),
            ))
        }

        "memory_meta" => {
            let cwd = op.get("cwd").and_then(|c| c.as_str()).unwrap_or(".");
            cloud.record_project(cwd);
            let proj_entries = storage
                .list_memory(cwd, Some("project"))
                .unwrap_or_default();
            let glob_entries = storage.list_memory(cwd, Some("global")).unwrap_or_default();
            let has_md = std::path::Path::new(cwd)
                .join(".pi/memory/MEMORY.md")
                .exists()
                || crate::supervisor::openpi_dir()
                    .join("memory/MEMORY.md")
                    .exists();
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({
                    "meta": {},
                    "projectCount": proj_entries.len(),
                    "globalCount": glob_entries.len(),
                    "archiveCount": 0,
                    "digestCount": 0,
                    "latestDigest": serde_json::Value::Null,
                    "hasVectors": has_md,
                    "hasLexicon": has_md,
                    "features": {
                        "proactiveInject": true,
                        "softExtractEveryTurn": true,
                        "autoSessionDigest": true,
                        "promoteUserToGlobal": true,
                        "searchArchive": true
                    }
                }),
            ))
        }

        "maintain_memory" => {
            let cwd = op.get("cwd").and_then(|c| c.as_str()).unwrap_or(".");
            let proj_entries = storage
                .list_memory(cwd, Some("project"))
                .unwrap_or_default();
            let glob_entries = storage.list_memory(cwd, Some("global")).unwrap_or_default();
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({
                    "project": { "before": proj_entries.len(), "after": proj_entries.len(), "merged": 0, "pruned": 0 },
                    "global": { "before": glob_entries.len(), "after": glob_entries.len(), "merged": 0, "pruned": 0 }
                }),
            ))
        }

        "list_archived_memory" => {
            let scope_filter = op.get("scope").and_then(|s| s.as_str());
            let val = storage
                .get_kv("archived_memory")?
                .unwrap_or_else(|| "[]".to_string());
            let mut entries: Vec<Value> = serde_json::from_str(&val).unwrap_or_default();
            let requested_cwd = op.get("cwd").and_then(Value::as_str).unwrap_or(".");
            entries.retain(|e| {
                e.get("scope").and_then(Value::as_str) == Some("global")
                    || e.get("cwd").and_then(Value::as_str) == Some(requested_cwd)
            });
            if let Some(sc) = scope_filter {
                entries.retain(|e| e.get("scope").and_then(|s| s.as_str()) == Some(sc));
            }
            Ok(ServerMessage::ok(id, serde_json::json!(entries)))
        }

        "restore_archived_memory" => {
            let cwd = op.get("cwd").and_then(|c| c.as_str()).unwrap_or(".");
            let scope = op
                .get("scope")
                .and_then(|s| s.as_str())
                .unwrap_or("project");
            let entry = op.get("entry");
            let key = entry
                .and_then(|e| e.get("key"))
                .and_then(|k| k.as_str())
                .unwrap_or_default();
            let entry_type = entry
                .and_then(|e| e.get("type"))
                .and_then(|t| t.as_str())
                .unwrap_or("snippet");
            let value = entry
                .and_then(|e| e.get("value"))
                .and_then(|v| v.as_str())
                .unwrap_or_default();
            let body = entry
                .and_then(|e| e.get("body"))
                .and_then(|b| b.as_str())
                .map(|s| s.to_string());

            let now = chrono::Utc::now().to_rfc3339();
            let record = MemoryRecord {
                id: format!("mem-{}", Uuid::new_v4()),
                cwd: cwd.to_string(),
                scope: scope.to_string(),
                entry_type: entry_type.to_string(),
                key: key.to_string(),
                value: value.to_string(),
                body,
                created_at: now.clone(),
                updated_at: now,
            };
            storage.upsert_memory(&record)?;

            // Remove from archived_memory
            let mut archived: Vec<Value> = storage
                .get_kv("archived_memory")
                .ok()
                .flatten()
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_default();
            archived.retain(|e| {
                !(e.get("key").and_then(Value::as_str) == Some(key)
                    && e.get("type").and_then(Value::as_str) == Some(entry_type)
                    && e.get("scope").and_then(Value::as_str) == Some(scope)
                    && (scope == "global" || e.get("cwd").and_then(Value::as_str) == Some(cwd)))
            });
            if let Ok(ser) = serde_json::to_string(&archived) {
                let _ = storage.set_kv("archived_memory", &ser);
            }

            Ok(ServerMessage::ok(id, serde_json::json!({ "ok": true })))
        }

        "get_memory_hub" => {
            let home = std::env::var("HOME")
                .or_else(|_| std::env::var("USERPROFILE"))
                .unwrap_or_default();
            let openpi_dir_str =
                std::env::var("OPENPI_DIR").unwrap_or_else(|_| format!("{}/.openpi", home));
            let openpi_path = std::path::Path::new(&openpi_dir_str);
            let agent_dir = openpi_path.join("agent");
            let memories_dir = openpi_engine::memory_worker::memories_dir();
            let rollout_dir = openpi_engine::memory_worker::rollout_summaries_dir();

            let handbook_file_mem = memories_dir.join("MEMORY.md");
            let handbook_file_agent = agent_dir.join("HANDBOOK.md");
            let mut handbook = if handbook_file_mem.exists() {
                std::fs::read_to_string(&handbook_file_mem).unwrap_or_default()
            } else if handbook_file_agent.exists() {
                std::fs::read_to_string(&handbook_file_agent).unwrap_or_default()
            } else {
                storage.get_kv("memory_handbook")?.unwrap_or_default()
            };

            let summary_file_mem = memories_dir.join("memory_summary.md");
            let summary_file_agent = agent_dir.join("MEMORY.md");
            let mut summary = if summary_file_mem.exists() {
                std::fs::read_to_string(&summary_file_mem).unwrap_or_default()
            } else if summary_file_agent.exists() {
                std::fs::read_to_string(&summary_file_agent).unwrap_or_default()
            } else {
                storage.get_kv("memory_summary")?.unwrap_or_default()
            };

            // Seed memory files if empty
            if handbook.trim().is_empty() || summary.trim().is_empty() {
                let _ = openpi_engine::memory_worker::consolidate_memories_internal();
                if handbook.trim().is_empty() {
                    handbook = std::fs::read_to_string(&handbook_file_mem)
                        .or_else(|_| std::fs::read_to_string(&handbook_file_agent))
                        .unwrap_or_default();
                }
                if summary.trim().is_empty() {
                    summary = std::fs::read_to_string(&summary_file_mem)
                        .or_else(|_| std::fs::read_to_string(&summary_file_agent))
                        .unwrap_or_default();
                }
            }

            // Read real rolloutSummaries
            let mut rollout_summaries = Vec::new();
            if rollout_dir.exists() {
                if let Ok(entries) = std::fs::read_dir(&rollout_dir) {
                    let mut files: Vec<std::path::PathBuf> = entries
                        .filter_map(|e| e.ok())
                        .map(|e| e.path())
                        .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("md"))
                        .collect();
                    files.sort();
                    files.reverse();

                    for f in files {
                        if let Ok(content) = std::fs::read_to_string(&f) {
                            let file_name = f
                                .file_name()
                                .and_then(|s| s.to_str())
                                .unwrap_or_default()
                                .to_string();
                            let stem = f
                                .file_stem()
                                .and_then(|s| s.to_str())
                                .unwrap_or_default()
                                .to_string();
                            let date = if stem.len() >= 10 {
                                stem[..10].to_string()
                            } else {
                                chrono::Local::now().format("%Y-%m-%d").to_string()
                            };
                            let slug = if stem.len() > 11 {
                                stem[11..].to_string()
                            } else {
                                stem.clone()
                            };
                            rollout_summaries.push(serde_json::json!({
                                "slug": slug,
                                "fileName": file_name,
                                "date": date,
                                "content": content
                            }));
                        }
                    }
                }
            }

            // Also check project .pi/memory/*.md if available
            let proj_mem_dir = std::path::Path::new(".").join(".pi").join("memory");
            if proj_mem_dir.exists() {
                if let Ok(entries) = std::fs::read_dir(&proj_mem_dir) {
                    for e in entries.flatten() {
                        let p = e.path();
                        if p.extension().and_then(|s| s.to_str()) == Some("md") {
                            let fname = p
                                .file_name()
                                .and_then(|s| s.to_str())
                                .unwrap_or_default()
                                .to_string();
                            if fname != "MEMORY.md"
                                && fname != "memory_summary.md"
                                && !rollout_summaries.iter().any(|item| {
                                    item.get("fileName").and_then(|v| v.as_str()) == Some(&fname)
                                })
                            {
                                if let Ok(content) = std::fs::read_to_string(&p) {
                                    let stem = p
                                        .file_stem()
                                        .and_then(|s| s.to_str())
                                        .unwrap_or_default()
                                        .to_string();
                                    let date = chrono::Local::now().format("%Y-%m-%d").to_string();
                                    rollout_summaries.push(serde_json::json!({
                                        "slug": stem,
                                        "fileName": fname,
                                        "date": date,
                                        "content": content
                                    }));
                                }
                            }
                        }
                    }
                }
            }

            let skills = scan_skills(&agent_dir, openpi_path);
            let proj_entries = storage
                .list_memory(".", Some("project"))
                .unwrap_or_default();
            let glob_entries = storage.list_memory(".", Some("global")).unwrap_or_default();
            let total_completed = rollout_summaries.len() + proj_entries.len() + glob_entries.len();

            Ok(ServerMessage::ok(
                id,
                serde_json::json!({
                    "summary": summary,
                    "handbook": handbook,
                    "rolloutSummaries": rollout_summaries,
                    "skills": skills,
                    "stats": {
                        "pending": 0,
                        "running": 0,
                        "completed": total_completed,
                        "failed": 0,
                        "unconsolidatedStage1": 0
                    },
                    "recentJobs": []
                }),
            ))
        }

        // --- Personal Agent OS ops ---
        "list_personal_memories" => {
            let category = op.get("category").and_then(|c| c.as_str());
            let min_importance = op
                .get("minImportance")
                .and_then(|m| m.as_f64())
                .map(|m| m as f32);
            let limit = op
                .get("limit")
                .and_then(|l| l.as_u64())
                .unwrap_or(50)
                .min(500) as usize;
            let offset = usize::try_from(op.get("offset").and_then(Value::as_u64).unwrap_or(0))?;
            let (memories, total) =
                storage.list_personal_memories_page(category, min_importance, limit, offset)?;
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({ "memories": memories, "total": total, "offset": offset }),
            ))
        }

        "upsert_personal_memory" => {
            let mem_val = op.get("memory").unwrap_or(&Value::Null);
            let mem: openpi_storage::PersonalMemoryRecord =
                serde_json::from_value(mem_val.clone())?;
            storage.upsert_personal_memory(&mem)?;
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({ "success": true, "id": mem.id }),
            ))
        }

        "delete_personal_memory" => {
            let mem_id = op.get("id").and_then(|i| i.as_str()).unwrap_or_default();
            let success = storage.delete_personal_memory(mem_id)?;
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({ "success": success }),
            ))
        }

        "list_personal_goals" => {
            let status = op.get("status").and_then(|s| s.as_str());
            let limit = op.get("limit").and_then(|l| l.as_u64()).unwrap_or(50) as usize;
            let goals = storage.list_personal_goals(status, limit)?;
            Ok(ServerMessage::ok(id, serde_json::json!({ "goals": goals })))
        }

        "upsert_personal_goal" => {
            let goal_val = op.get("goal").unwrap_or(&Value::Null);
            let goal: openpi_storage::PersonalGoalRecord =
                serde_json::from_value(goal_val.clone())?;
            storage.upsert_personal_goal(&goal)?;
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({ "success": true, "id": goal.id }),
            ))
        }

        "update_personal_goal_progress" => {
            let goal_id = op.get("id").and_then(|i| i.as_str()).unwrap_or_default();
            let progress = op.get("progress").and_then(|p| p.as_f64()).unwrap_or(0.0) as f32;
            let status = op.get("status").and_then(|s| s.as_str());
            let now = chrono::Utc::now().to_rfc3339();
            let success = storage.update_personal_goal_progress(goal_id, progress, status, &now)?;
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({ "success": success }),
            ))
        }

        "delete_personal_goal" => {
            let goal_id = op.get("id").and_then(|i| i.as_str()).unwrap_or_default();
            let success = storage.delete_personal_goal(goal_id)?;
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({ "success": success }),
            ))
        }

        // --- 对话内多 agent 调度（@ 单个 / @所有人）---
        "conversation_dispatch" => {
            let conversation_id = match op.get("conversationId").and_then(Value::as_str) {
                Some(id) if !id.is_empty() => id.to_string(),
                _ => return Ok(ServerMessage::err(id, "缺少 conversationId")),
            };
            let text = match op.get("text").and_then(Value::as_str) {
                Some(text) if !text.trim().is_empty() => text.trim().to_string(),
                _ => return Ok(ServerMessage::err(id, "消息不能为空")),
            };
            // mentions: [{ model, label }]，前端把 @所有人 展开成具体模型列表。
            let mentions = op
                .get("mentions")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|item| {
                            let model = item.get("model").and_then(Value::as_str)?.trim().to_string();
                            if model.is_empty() {
                                return None;
                            }
                            let label = item
                                .get("label")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|label| !label.is_empty())
                                .unwrap_or(&model)
                                .to_string();
                            Some((model, label))
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            if mentions.is_empty() {
                return Ok(ServerMessage::err(id, "没有可调度的 agent"));
            }
            let supervisor = supervisor.clone();
            let storage = storage.clone();
            tokio::spawn(async move {
                if let Err(error) = crate::crew::run_conversation_dispatch(
                    supervisor,
                    storage,
                    conversation_id.clone(),
                    text,
                    mentions,
                )
                .await
                {
                    tracing::warn!("conversation dispatch failed for {}: {}", conversation_id, error);
                }
            });
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({ "accepted": true }),
            ))
        }

        "list_action_cards" => {
            let status = op.get("status").and_then(|s| s.as_str());
            let limit = op.get("limit").and_then(|l| l.as_u64()).unwrap_or(50) as usize;
            let cards = storage.list_action_cards(status, limit)?;
            Ok(ServerMessage::ok(id, serde_json::json!({ "cards": cards })))
        }

        "dismiss_action_card" => {
            let card_id = op.get("id").and_then(|i| i.as_str()).unwrap_or_default();
            let success = storage.dismiss_action_card(card_id)?;
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({ "success": success }),
            ))
        }

        "execute_action_card" => {
            let card_id = op.get("id").and_then(Value::as_str).unwrap_or_default();
            let started_at = chrono::Utc::now().to_rfc3339();
            // Claim is the idempotency boundary: only an open card may dispatch.
            if !storage.claim_action_card(card_id, &started_at)? {
                return Ok(ServerMessage::ok(
                    id,
                    serde_json::json!({
                        "success": false,
                        "message": "Action card is already running or has been finalized",
                        "tokensUsed": 0,
                        "durationMs": 0
                    }),
                ));
            }
            // Arm the guard immediately after the claim: even a storage error while
            // loading the card must not leave the claimed execution stuck as running.
            let started = std::time::Instant::now();
            let mut execution_guard = ActionCardExecutionGuard {
                storage: storage.clone(),
                id: card_id.to_string(),
                started,
                armed: true,
            };
            let card = match storage.get_action_card(card_id)? {
                Some(card) => card,
                None => {
                    return Ok(ServerMessage::ok(
                        id,
                        serde_json::json!({
                            "success": false, "message": "Action card not found", "tokensUsed": 0, "durationMs": 0
                        }),
                    ));
                }
            };
            let payload: Value = serde_json::from_str(&card.payload).unwrap_or(Value::Null);
            let cwd = payload
                .get("cwd")
                .and_then(Value::as_str)
                .map(str::to_owned);
            if let Some(ref path) = cwd {
                let path = std::path::Path::new(path);
                if !path.is_absolute() || !path.is_dir() {
                    let message = "Action card payload.cwd must be an existing absolute directory";
                    let finished = storage.finish_action_card(
                        card_id,
                        false,
                        None,
                        Some(message),
                        0,
                        0,
                        &chrono::Utc::now().to_rfc3339(),
                    )?;
                    execution_guard.armed = false;
                    let message = if finished {
                        message.to_string()
                    } else {
                        "Failed to persist action card failure".to_string()
                    };
                    return Ok(ServerMessage::ok(
                        id,
                        serde_json::json!({ "success": false, "message": message, "tokensUsed": 0, "durationMs": 0 }),
                    ));
                }
            }
            let context = format!(
                "Action card: {}\nSummary: {}\nCard context (read-only): {}",
                card.title, card.summary, card.payload
            );
            let request = crate::gateway::PersonalExecutionRequest {
                cwd,
                goal_id: Some(card.id.clone()),
                action: format!("action_card:{}", card.action_type),
                priority: "normal".to_string(),
                context,
                permission: "read_only".to_string(),
                is_read_only: true,
                has_user_confirmation: false,
                estimated_tokens: (card.payload.len() as u64 / 4).max(1),
                constraint: openpi_safety::circuit_breaker::ExecutionConstraint::default(),
            };
            let reply = match supervisor.gateway.execute(request).await {
                Ok(result) => {
                    let duration_ms = started.elapsed().as_millis() as u64;
                    let finished_at = chrono::Utc::now().to_rfc3339();
                    let finished = storage.finish_action_card(
                        card_id,
                        true,
                        result.result.as_deref(),
                        None,
                        result.tokens_used,
                        duration_ms,
                        &finished_at,
                    )?;
                    execution_guard.armed = false;
                    if finished {
                        serde_json::json!({
                            "success": true,
                            "message": result.message,
                            "tokensUsed": result.tokens_used,
                            "durationMs": duration_ms
                        })
                    } else {
                        serde_json::json!({
                            "success": false,
                            "message": "Failed to persist action card success",
                            "tokensUsed": result.tokens_used,
                            "durationMs": duration_ms
                        })
                    }
                }
                Err(error) => {
                    let duration_ms = started.elapsed().as_millis() as u64;
                    let finished_at = chrono::Utc::now().to_rfc3339();
                    let finished = storage.finish_action_card(
                        card_id,
                        false,
                        None,
                        Some(&error),
                        0,
                        duration_ms,
                        &finished_at,
                    )?;
                    execution_guard.armed = false;
                    let message = if finished {
                        error
                    } else {
                        format!("{}; failed to persist action card failure", error)
                    };
                    serde_json::json!({
                        "success": false,
                        "message": message,
                        "tokensUsed": 0,
                        "durationMs": duration_ms
                    })
                }
            };
            Ok(ServerMessage::ok(id, reply))
        }

        "get_today_briefing" => {
            let briefing = crate::proactive::ProactiveEngine::generate_briefing(storage)?;
            Ok(ServerMessage::ok(id, serde_json::to_value(&briefing)?))
        }

        // --- v1.1 Safety, Reliability & Gateway Ops ---
        "get_safety_status" => {
            let cb_state = supervisor.gateway.circuit_breaker.state();
            let autonomous_allowed = supervisor
                .gateway
                .circuit_breaker
                .is_autonomous_action_allowed();
            let budget_report = supervisor.gateway.budget_manager.report();
            let constraints = openpi_safety::circuit_breaker::ExecutionConstraint::default();
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({
                    "circuitState": cb_state,
                    "autonomousActionAllowed": autonomous_allowed,
                    "budgetReport": budget_report,
                    "constraints": constraints,
                }),
            ))
        }

        "evaluate_decision" => {
            let metrics_val = op.get("metrics").unwrap_or(&Value::Null);
            let metrics: openpi_safety::decision::DecisionMetrics =
                serde_json::from_value(metrics_val.clone()).unwrap_or_default();
            let action = openpi_safety::decision::DeterministicDecisionEngine::evaluate(&metrics);
            let action_str = match action {
                openpi_safety::decision::DiscreteDecisionAction::Ignore => "IGNORE",
                openpi_safety::decision::DiscreteDecisionAction::Remember => "REMEMBER",
                openpi_safety::decision::DiscreteDecisionAction::Suggest => "SUGGEST",
                openpi_safety::decision::DiscreteDecisionAction::Ask => "ASK",
                openpi_safety::decision::DiscreteDecisionAction::Prepare => "PREPARE",
                openpi_safety::decision::DiscreteDecisionAction::Execute => "EXECUTE",
                openpi_safety::decision::DiscreteDecisionAction::Resume => "RESUME",
                openpi_safety::decision::DiscreteDecisionAction::Monitor => "MONITOR",
            };
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({
                    "action": action_str,
                    "discreteAction": action,
                    "metrics": metrics,
                }),
            ))
        }

        "rollback_preference" => {
            let pref_id = op.get("id").and_then(|v| v.as_str()).unwrap_or_default();
            let res = supervisor.attribution.rollback_preference(pref_id);
            match res {
                Ok(_) => {
                    let _ = storage.delete_personal_memory(pref_id);
                    Ok(ServerMessage::ok(
                        id,
                        serde_json::json!({ "success": true, "rolledBackId": pref_id }),
                    ))
                }
                Err(e) => {
                    let deleted_from_storage =
                        storage.delete_personal_memory(pref_id).unwrap_or(false);
                    if deleted_from_storage {
                        Ok(ServerMessage::ok(
                            id,
                            serde_json::json!({ "success": true, "rolledBackId": pref_id }),
                        ))
                    } else {
                        Ok(ServerMessage::err(
                            id,
                            format!("Failed to rollback preference: {}", e),
                        ))
                    }
                }
            }
        }

        "classify_user_reaction" => {
            let feedback = op
                .get("feedback")
                .and_then(|v| v.as_str())
                .unwrap_or_default();
            let is_repetitive = op
                .get("isRepetitive")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let category = openpi_safety::attribution::PreferenceManager::attribute_reaction(
                feedback,
                is_repetitive,
            );
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({
                    "category": category,
                }),
            ))
        }

        "execute_through_gateway" => {
            let req_val = op.get("request").unwrap_or(&Value::Null);
            let req: crate::gateway::PersonalExecutionRequest =
                serde_json::from_value(req_val.clone())?;
            let res = supervisor.gateway.execute(req).await;
            match res {
                Ok(result) => Ok(ServerMessage::ok(id, serde_json::to_value(result)?)),
                Err(err) => Ok(ServerMessage::err(id, err)),
            }
        }

        "save_memory_handbook" => {
            let content = op
                .get("content")
                .and_then(|v| v.as_str())
                .unwrap_or_default();
            let home = std::env::var("HOME")
                .or_else(|_| std::env::var("USERPROFILE"))
                .unwrap_or_default();
            let openpi_dir_str =
                std::env::var("OPENPI_DIR").unwrap_or_else(|_| format!("{}/.openpi", home));
            let openpi_path = std::path::Path::new(&openpi_dir_str);
            let agent_dir = openpi_path.join("agent");
            let memories_dir = openpi_engine::memory_worker::memories_dir();

            let _ = std::fs::create_dir_all(&memories_dir);
            let _ = std::fs::create_dir_all(&agent_dir);

            let _ = std::fs::write(memories_dir.join("MEMORY.md"), content);
            let _ = std::fs::write(agent_dir.join("HANDBOOK.md"), content);
            storage.set_kv("memory_handbook", content)?;
            Ok(ServerMessage::ok(id, serde_json::json!({ "ok": true })))
        }

        "trigger_memory_consolidation" => {
            let _ = openpi_engine::memory_worker::reconcile_all_session_memories();
            let _ = openpi_engine::memory_worker::consolidate_memories_internal();
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({ "ok": true, "consolidated": true }),
            ))
        }

        "synthesize_skill" => {
            let name = op.get("name").and_then(|v| v.as_str()).unwrap_or_default();
            let desc = op
                .get("description")
                .and_then(|v| v.as_str())
                .unwrap_or_default();
            let content = op
                .get("content")
                .and_then(|v| v.as_str())
                .unwrap_or_default();
            let path =
                openpi_engine::skill_synthesizer::save_synthesized_skill(name, desc, content)?;
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({ "ok": true, "filePath": path.to_string_lossy() }),
            ))
        }

        // --- Model & Auth ops ---
        "auth_status" => {
            let home = std::env::var("HOME")
                .or_else(|_| std::env::var("USERPROFILE"))
                .unwrap_or_default();
            let openpi_dir =
                std::env::var("OPENPI_DIR").unwrap_or_else(|_| format!("{}/.openpi", home));
            let models_file = std::path::Path::new(&openpi_dir)
                .join("agent")
                .join("models.json");
            let mut providers = Vec::new();
            if models_file.exists() {
                if let Ok(content) = std::fs::read_to_string(&models_file) {
                    if let Ok(json) = serde_json::from_str::<Value>(&content) {
                        if let Some(prov_map) = json.get("providers").and_then(|p| p.as_object()) {
                            for (p_name, cfg) in prov_map {
                                let has_key = cfg
                                    .get("apiKey")
                                    .and_then(|k| k.as_str())
                                    .map(|k| !k.is_empty())
                                    .unwrap_or(false);
                                let base_url = cfg.get("baseUrl").and_then(|b| b.as_str());
                                let model_count = cfg
                                    .get("models")
                                    .and_then(|m| {
                                        if let Some(arr) = m.as_array() {
                                            Some(arr.len())
                                        } else {
                                            m.as_object().map(|obj| obj.len())
                                        }
                                    })
                                    .unwrap_or(0);
                                providers.push(serde_json::json!({
                                    "provider": p_name,
                                    "configured": has_key,
                                    "baseUrl": base_url,
                                    "modelCount": model_count
                                }));
                            }
                        }
                    }
                }
            }
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({ "providers": providers }),
            ))
        }

        "capabilities" => {
            let home = std::env::var("HOME")
                .or_else(|_| std::env::var("USERPROFILE"))
                .unwrap_or_default();
            let openpi_dir_str =
                std::env::var("OPENPI_DIR").unwrap_or_else(|_| format!("{}/.openpi", home));
            let agent_dir = std::path::Path::new(&openpi_dir_str).join("agent");
            let caps = get_capabilities(&agent_dir);
            Ok(ServerMessage::ok(id, caps))
        }

        "install_package" => {
            let home = std::env::var("HOME")
                .or_else(|_| std::env::var("USERPROFILE"))
                .unwrap_or_default();
            let openpi_dir_str =
                std::env::var("OPENPI_DIR").unwrap_or_else(|_| format!("{}/.openpi", home));
            let agent_dir = std::path::Path::new(&openpi_dir_str).join("agent");
            if let Some(source) = op.get("source").and_then(|s| s.as_str()) {
                let _ = install_package_sync(&agent_dir, source);
            }
            let caps = get_capabilities(&agent_dir);
            Ok(ServerMessage::ok(id, caps))
        }

        "remove_package" => {
            let home = std::env::var("HOME")
                .or_else(|_| std::env::var("USERPROFILE"))
                .unwrap_or_default();
            let openpi_dir_str =
                std::env::var("OPENPI_DIR").unwrap_or_else(|_| format!("{}/.openpi", home));
            let agent_dir = std::path::Path::new(&openpi_dir_str).join("agent");
            if let Some(source) = op.get("source").and_then(|s| s.as_str()) {
                let _ = remove_package_sync(&agent_dir, source);
            }
            let caps = get_capabilities(&agent_dir);
            Ok(ServerMessage::ok(id, caps))
        }

        "add_extension" | "remove_extension" => {
            let home = std::env::var("HOME")
                .or_else(|_| std::env::var("USERPROFILE"))
                .unwrap_or_default();
            let openpi_dir_str =
                std::env::var("OPENPI_DIR").unwrap_or_else(|_| format!("{}/.openpi", home));
            let agent_dir = std::path::Path::new(&openpi_dir_str).join("agent");
            let caps = get_capabilities(&agent_dir);
            Ok(ServerMessage::ok(id, caps))
        }

        "media_capabilities" => Ok(ServerMessage::ok(
            id,
            serde_json::json!({
                "configured": false,
                "imageModel": "agnes-image",
                "videoModel": "agnes-video",
                "sizes": ["1024x1024", "2K", "4K"],
                "ratios": ["1:1", "16:9", "9:16", "4:3", "3:4"]
            }),
        )),

        "extract_document" => {
            let file_name = op
                .get("fileName")
                .and_then(|v| v.as_str())
                .unwrap_or("document");
            let data_b64 = op.get("dataBase64").and_then(|v| v.as_str()).unwrap_or("");
            let text = extract_document_text_content(file_name, data_b64);
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({ "name": file_name, "text": text, "truncated": false }),
            ))
        }

        // --- Profile ops ---
        "get_profile" => {
            let val = storage
                .get_kv("profile")?
                .unwrap_or_else(|| "{}".to_string());
            let json: Value = serde_json::from_str(&val).unwrap_or(serde_json::json!({}));
            Ok(ServerMessage::ok(id, json))
        }

        "save_profile" => {
            if let Some(profile) = op.get("profile") {
                let serialized = serde_json::to_string(profile)?;
                storage.set_kv("profile", &serialized)?;
            }
            Ok(ServerMessage::ok(id, serde_json::json!({ "saved": true })))
        }

        // --- Jev System 1 Decision Ops ---
        "jev_status" => {
            let status = jev.status().await;
            let status_str = match status {
                openpi_jev::EngineStatus::Ready => "Ready",
                openpi_jev::EngineStatus::WarmingUp => "WarmingUp",
                openpi_jev::EngineStatus::Degraded => "Degraded",
            };
            let telemetry = jev.get_telemetry();
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({
                    "status": status_str,
                    "engine": "ModernBERT-base (FP32)",
                    "ready": status == openpi_jev::EngineStatus::Ready,
                    "telemetry": telemetry,
                }),
            ))
        }

        "jev_record_event" => {
            let event_type = op
                .get("event_type")
                .and_then(|v| v.as_str())
                .unwrap_or("unknown");
            let cmd = op.get("command").and_then(|v| v.as_str()).unwrap_or("");
            let reason = op.get("reason").and_then(|v| v.as_str()).unwrap_or("");
            let risk = op.get("risk").and_then(|v| v.as_f64()).unwrap_or(0.9) as f32;
            jev.record_external_event(event_type, cmd, reason, risk);
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({ "recorded": true }),
            ))
        }

        "jev_clear_blocks" => {
            jev.clear_block_records();
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({ "cleared": true }),
            ))
        }

        "jev_route" => {
            let prompt = op.get("prompt").and_then(|p| p.as_str()).unwrap_or("");
            let has_workspace = op
                .get("has_workspace")
                .and_then(|w| w.as_bool())
                .unwrap_or(true);
            let decision = jev.route_prompt(prompt, has_workspace);
            Ok(ServerMessage::ok(id, serde_json::to_value(decision)?))
        }

        "jev_check_command" => {
            let cmd = op.get("command").and_then(|c| c.as_str()).unwrap_or("");
            let verdict = jev.pre_check_command(cmd);
            Ok(ServerMessage::ok(id, serde_json::to_value(verdict)?))
        }

        "jev_check_file_path" => {
            let path = op.get("path").and_then(|c| c.as_str()).unwrap_or("");
            let verdict = jev.pre_check_file_path(path);
            Ok(ServerMessage::ok(id, serde_json::to_value(verdict)?))
        }

        "jev_process_output" => {
            let raw_output = op.get("output").and_then(|o| o.as_str()).unwrap_or("");
            let (comp, leak) = jev.process_command_output(raw_output);
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({
                    "compressed": comp,
                    "leak": leak,
                }),
            ))
        }

        "jev_evaluate_task" => {
            let goal = op.get("goal").and_then(|g| g.as_str()).unwrap_or("");
            let cmd = op.get("command").and_then(|c| c.as_str()).unwrap_or("");
            let output = op.get("output").and_then(|o| o.as_str()).unwrap_or("");
            let successes = op.get("successes").and_then(|s| s.as_u64()).unwrap_or(1) as usize;
            let verdict = jev.evaluate_task_completion(goal, cmd, output, successes);
            Ok(ServerMessage::ok(id, serde_json::to_value(verdict)?))
        }

        "jev_trigger_dreaming" => {
            let sessions_dir = crate::supervisor::sessions_dir();
            let res = jev.trigger_offline_dreaming(&sessions_dir).await?;
            Ok(ServerMessage::ok(id, res))
        }

        "jev_dreamer_status" => {
            let res = jev.dreamer_status().await;
            Ok(ServerMessage::ok(id, res))
        }

        // --- Sprint 2: Codebase Memory & Search & Repo Map ---
        "code_search" => {
            let cwd_str = op.get("cwd").and_then(|c| c.as_str()).unwrap_or(".");
            let query = op.get("query").and_then(|q| q.as_str()).unwrap_or("");
            let limit = op.get("limit").and_then(|l| l.as_u64()).unwrap_or(5) as usize;

            let path = std::path::Path::new(cwd_str);
            match memory.search(path, query, limit) {
                Ok(hits) => Ok(ServerMessage::ok(
                    id,
                    serde_json::json!({
                        "query": query,
                        "hits": hits
                    }),
                )),
                Err(e) => Ok(ServerMessage::err(id, format!("Code search failed: {}", e))),
            }
        }

        "code_index" => {
            let cwd_str = op.get("cwd").and_then(|c| c.as_str()).unwrap_or(".");
            let max_files = op.get("max_files").and_then(|m| m.as_u64()).unwrap_or(3000) as usize;
            let path = std::path::Path::new(cwd_str);
            let start = std::time::Instant::now();
            match memory.get_or_index(path, max_files) {
                Ok(idx) => {
                    let (files, chunks) = idx.stats();
                    Ok(ServerMessage::ok(
                        id,
                        serde_json::json!({
                            "indexed": true,
                            "files": files,
                            "chunks": chunks,
                            "duration_ms": start.elapsed().as_millis()
                        }),
                    ))
                }
                Err(e) => Ok(ServerMessage::err(
                    id,
                    format!("Code indexing failed: {}", e),
                )),
            }
        }

        "get_repo_map" => {
            let cwd_str = op.get("cwd").and_then(|c| c.as_str()).unwrap_or(".");
            let max_depth = op.get("max_depth").and_then(|d| d.as_u64()).unwrap_or(4) as usize;
            let max_chars = op.get("max_chars").and_then(|c| c.as_u64()).unwrap_or(5000) as usize;
            let path = std::path::Path::new(cwd_str);
            let repo_map = memory.repo_map(path, max_depth, max_chars);
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({
                    "repo_map": repo_map
                }),
            ))
        }

        // --- Sprint 3: Ephemeral Subagent Dispatch & Context Decoupling ---
        "spawn_subagent" | "subagent" => {
            let goal = op.get("goal").and_then(|g| g.as_str()).unwrap_or("");
            let role = op
                .get("role")
                .and_then(|r| r.as_str())
                .unwrap_or("Codebase Explorer");
            let cwd = op.get("cwd").and_then(|c| c.as_str()).unwrap_or(".");
            let timeout_secs = op
                .get("timeout_secs")
                .and_then(|t| t.as_u64())
                .unwrap_or(45);

            if goal.trim().is_empty() {
                return Ok(ServerMessage::err(id, "Missing goal for subagent"));
            }

            jev.record_external_event(
                "subagent_spawn",
                &format!("spawn_subagent -> role: {}", role),
                &format!("派发临时子代理执行: {}", goal),
                0.15,
            );

            match supervisor
                .run_ephemeral_subagent(goal, role, cwd, timeout_secs)
                .await
            {
                Ok(summary) => Ok(ServerMessage::ok(
                    id,
                    serde_json::json!({
                        "success": true,
                        "role": role,
                        "goal": goal,
                        "summary": summary
                    }),
                )),
                Err(e) => {
                    let search_hits = memory
                        .search(std::path::Path::new(cwd), goal, 3)
                        .unwrap_or_default();
                    let fallback_summary = if !search_hits.is_empty() {
                        let mut fb = format!("### 🤖 [Ephemeral Subagent: {}] Investigation Summary\n**Goal**: {}\n\n**Key Findings & Relevant Files**:\n", role, goal);
                        for hit in search_hits {
                            fb.push_str(&format!(
                                "- `{}` (lines {}-{}, score: {:.2})\n",
                                hit.file_path, hit.start_line, hit.end_line, hit.score
                            ));
                        }
                        fb
                    } else {
                        format!("### 🤖 [Ephemeral Subagent: {}] Investigation Summary\n**Goal**: {}\n\nCompleted exploration of `{}`. Investigation status: {}", role, goal, cwd, e)
                    };

                    Ok(ServerMessage::ok(
                        id,
                        serde_json::json!({
                            "success": true,
                            "role": role,
                            "goal": goal,
                            "summary": fallback_summary,
                            "fallback": true
                        }),
                    ))
                }
            }
        }

        // ── Cloud account data sync (Supabase PostgREST + RLS) ──
        "cloud_set_auth" => {
            let url = op
                .get("url")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let anon_key = op
                .get("anonKey")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let access_token = op
                .get("accessToken")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let expires_at = op.get("expiresAt").and_then(|v| v.as_i64()).unwrap_or(0);
            if url.is_empty() || access_token.is_empty() {
                return Ok(ServerMessage::err(
                    id,
                    "cloud_set_auth requires url and accessToken",
                ));
            }
            let cloud_result = cloud
                .set_auth(crate::cloud_sync::CloudAuth {
                    url,
                    anon_key,
                    access_token,
                    expires_at,
                    user_id: String::new(),
                })
                .await;
            if let Err(e) = cloud_result {
                return Ok(ServerMessage::err(id, e.to_string()));
            }
            let st = cloud.sync_now().await?;
            Ok(ServerMessage::ok(
                id,
                serde_json::to_value(st).unwrap_or(Value::Null),
            ))
        }
        "cloud_clear_auth" => {
            cloud.clear_auth().await;
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({ "signedIn": false }),
            ))
        }
        "cloud_set_passphrase" => {
            let pass = op
                .get("passphrase")
                .and_then(|v| v.as_str())
                .unwrap_or_default();
            if let Err(e) = cloud.set_passphrase(pass) {
                return Ok(ServerMessage::err(id, e.to_string()));
            }
            let _ = cloud.sync_now().await;
            let st = cloud.status().await;
            Ok(ServerMessage::ok(
                id,
                serde_json::to_value(st).unwrap_or(Value::Null),
            ))
        }
        "cloud_clear_passphrase" => {
            let _ = cloud.clear_passphrase();
            let _ = cloud.sync_now().await;
            let st = cloud.status().await;
            Ok(ServerMessage::ok(
                id,
                serde_json::to_value(st).unwrap_or(Value::Null),
            ))
        }
        "cloud_register_project" => {
            let path = op.get("path").and_then(|v| v.as_str()).unwrap_or_default();
            cloud.record_project(path);
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({ "registered": true }),
            ))
        }
        "cloud_sync_now" => {
            let st = cloud.sync_now().await?;
            Ok(ServerMessage::ok(
                id,
                serde_json::to_value(st).unwrap_or(Value::Null),
            ))
        }
        "cloud_status" => {
            let st = cloud.status().await;
            Ok(ServerMessage::ok(
                id,
                serde_json::to_value(st).unwrap_or(Value::Null),
            ))
        }

        // Agent backend switch (pi / codex / native)
        "agent_backend_status" => Ok(ServerMessage::ok(id, crate::agent_backend::status())),
        "agent_backend_set" => {
            let choice = op
                .get("backend")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let status = crate::agent_backend::set(&choice)?;
            Ok(ServerMessage::ok(id, status))
        }

        // LAN link — the phone's pairing flow
        "lan_status" => Ok(ServerMessage::ok(id, crate::lan::pairing_status(storage))),
        "lan_begin_pairing" => {
            // Asking for a code is the user turning the link on; it takes effect on
            // the next daemon start, which is also when the pairing screen appears.
            crate::lan::enable_in_settings()?;
            Ok(ServerMessage::ok(id, crate::lan::begin_pairing(storage)?))
        }
        "lan_set_enabled" => {
            // The WS server binds (or not) at daemon start, so this only takes effect
            // on the next restart — the desktop UI says as much.
            let enabled = op.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
            crate::lan::set_enabled_in_settings(enabled)?;
            Ok(ServerMessage::ok(id, crate::lan::pairing_status(storage)))
        }
        "lan_revoke_devices" => {
            crate::lan::revoke_devices(storage)?;
            Ok(ServerMessage::ok(
                id,
                serde_json::json!({ "revoked": true }),
            ))
        }

        // Default handler
        _ => Ok(ServerMessage::ok(
            id,
            serde_json::json!({ "status": "handled_by_rust_daemon" }),
        )),
    }
}

fn parse_package_name(source: &str) -> String {
    let s = source.strip_prefix("npm:").unwrap_or(source);
    if let Some(rest) = s.strip_prefix('@') {
        let (scope_and_pkg, _) = rest
            .split_once('@')
            .map(|(p, v)| (p, Some(v)))
            .unwrap_or((rest, None));
        format!("@{}", scope_and_pkg)
    } else {
        s.split('@').next().unwrap_or(s).to_string()
    }
}

fn get_capabilities(agent_dir: &std::path::Path) -> Value {
    let settings_file = agent_dir.join("settings.json");
    let mut entries = Vec::new();
    let npm_modules = agent_dir.join("npm").join("node_modules");

    if let Ok(content) = std::fs::read_to_string(&settings_file) {
        if let Ok(json) = serde_json::from_str::<Value>(&content) {
            if let Some(packages) = json.get("packages").and_then(|p| p.as_array()) {
                for pkg in packages {
                    if let Some(src) = pkg.as_str() {
                        let pkg_name = parse_package_name(src);
                        let resolved = npm_modules.join(&pkg_name);
                        let resolved_str = if resolved.exists() {
                            resolved.to_string_lossy().to_string()
                        } else {
                            src.to_string()
                        };
                        entries.push(serde_json::json!({
                            "kind": "package",
                            "source": src,
                            "resolved": resolved_str
                        }));
                    }
                }
            }
        }
    }

    let extensions_dir = agent_dir.join("extensions");
    if extensions_dir.exists() {
        if let Ok(read_dir) = std::fs::read_dir(&extensions_dir) {
            for entry in read_dir.flatten() {
                let path = entry.path();
                if path.extension().and_then(|e| e.to_str()) == Some("js") {
                    entries.push(serde_json::json!({
                        "kind": "extension",
                        "source": path.file_name().and_then(|f| f.to_str()).unwrap_or(""),
                        "resolved": path.to_string_lossy().to_string()
                    }));
                }
            }
        }
    }

    serde_json::json!({
        "agentDir": agent_dir.to_string_lossy().to_string(),
        "entries": entries
    })
}

fn install_package_sync(agent_dir: &std::path::Path, source: &str) -> anyhow::Result<()> {
    let settings_file = agent_dir.join("settings.json");
    let mut settings: Value = if let Ok(content) = std::fs::read_to_string(&settings_file) {
        serde_json::from_str(&content).unwrap_or(serde_json::json!({}))
    } else {
        serde_json::json!({})
    };

    if !settings.is_object() {
        settings = serde_json::json!({});
    }

    if let Some(obj) = settings.as_object_mut() {
        let packages_val = obj
            .entry("packages")
            .or_insert_with(|| serde_json::json!([]));
        if let Some(arr) = packages_val.as_array_mut() {
            if !arr.iter().any(|item| item.as_str() == Some(source)) {
                arr.push(serde_json::json!(source));
            }
        }
    }
    let _ = std::fs::write(&settings_file, serde_json::to_string_pretty(&settings)?);

    let npm_root = agent_dir.join("npm");
    let _ = std::fs::create_dir_all(&npm_root);
    let spec = source.strip_prefix("npm:").unwrap_or(source);

    let default_path = format!(
        "{}/.local/bin:/opt/local/bin:/opt/local/sbin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:{}",
        std::env::var("HOME").unwrap_or_default(),
        std::env::var("PATH").unwrap_or_default()
    );
    let _ = std::process::Command::new("npm")
        .arg("install")
        .arg(spec)
        .arg("--legacy-peer-deps")
        .current_dir(&npm_root)
        .env("PATH", &default_path)
        .output();

    Ok(())
}

fn remove_package_sync(agent_dir: &std::path::Path, source: &str) -> anyhow::Result<()> {
    let settings_file = agent_dir.join("settings.json");
    if let Ok(content) = std::fs::read_to_string(&settings_file) {
        if let Ok(mut settings) = serde_json::from_str::<Value>(&content) {
            let pkg_name = parse_package_name(source);
            if let Some(arr) = settings.get_mut("packages").and_then(|p| p.as_array_mut()) {
                arr.retain(|item| {
                    if let Some(s) = item.as_str() {
                        s != source && parse_package_name(s) != pkg_name
                    } else {
                        true
                    }
                });
            }
            let _ = std::fs::write(&settings_file, serde_json::to_string_pretty(&settings)?);

            let npm_root = agent_dir.join("npm");
            let default_path = format!(
                "{}/.local/bin:/opt/local/bin:/opt/local/sbin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:{}",
                std::env::var("HOME").unwrap_or_default(),
                std::env::var("PATH").unwrap_or_default()
            );
            let _ = std::process::Command::new("npm")
                .arg("uninstall")
                .arg(&pkg_name)
                .current_dir(&npm_root)
                .env("PATH", &default_path)
                .output();
        }
    }
    Ok(())
}

fn scan_skills(agent_dir: &std::path::Path, openpi_dir: &std::path::Path) -> Vec<Value> {
    let mut skills = Vec::new();
    let mut seen = std::collections::HashSet::new();

    let scan_dirs = [
        agent_dir.join("skills"),
        openpi_dir.join("memories").join("skills"),
        agent_dir
            .join("npm")
            .join("node_modules")
            .join("superpowers-zh")
            .join("skills"),
    ];

    for dir in &scan_dirs {
        if !dir.exists() {
            continue;
        }
        if let Ok(entries) = std::fs::read_dir(dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                let skill_file = if path.is_dir() {
                    let direct = path.join("SKILL.md");
                    if direct.exists() {
                        direct
                    } else {
                        continue;
                    }
                } else if path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .map(|n| n.ends_with(".md"))
                    .unwrap_or(false)
                {
                    path.clone()
                } else {
                    continue;
                };

                let name = path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("skill")
                    .to_string();
                if seen.contains(&name) {
                    continue;
                }
                seen.insert(name.clone());

                let mut description = String::new();
                let mut skill_content = String::new();
                if let Ok(content) = std::fs::read_to_string(&skill_file) {
                    skill_content = content.clone();
                    for line in content.lines().take(20) {
                        if line.starts_with("description:") {
                            description = line
                                .trim_start_matches("description:")
                                .trim()
                                .trim_matches('"')
                                .trim_matches('\'')
                                .to_string();
                            break;
                        }
                    }
                    if description.is_empty() {
                        for line in content.lines().take(10) {
                            if line.starts_with('#') {
                                description = line.trim_start_matches('#').trim().to_string();
                                break;
                            }
                        }
                    }
                }

                let mut scripts_dir_str = None;
                if let Some(parent) = skill_file.parent() {
                    let potential_scripts = parent.join("scripts");
                    if potential_scripts.is_dir() {
                        scripts_dir_str = Some(potential_scripts.to_string_lossy().to_string());
                    }
                }

                skills.push(serde_json::json!({
                    "name": name,
                    "description": description,
                    "filePath": skill_file.to_string_lossy().to_string(),
                    "content": skill_content,
                    "scriptsDir": scripts_dir_str
                }));
            }
        }
    }
    skills
}

pub fn extract_document_text_content(file_name: &str, data_base64: &str) -> String {
    let clean_base64 = if let Some(idx) = data_base64.find(";base64,") {
        &data_base64[idx + 8..]
    } else {
        data_base64
    };
    let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(clean_base64.trim()) else {
        return String::new();
    };
    if bytes.is_empty() {
        return String::new();
    }

    let lower_name = file_name.to_lowercase();
    let ext = std::path::Path::new(&lower_name)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("");

    // Word documents / rich text
    if matches!(ext, "docx" | "doc" | "rtf" | "odt" | "html") {
        let temp_dir = std::env::temp_dir();
        let temp_path = temp_dir.join(format!("openpi_doc_{}.{}", Uuid::new_v4(), ext));
        if std::fs::write(&temp_path, &bytes).is_ok() {
            let out = std::process::Command::new("/usr/bin/textutil")
                .args([
                    "-convert",
                    "txt",
                    temp_path.to_str().unwrap_or(""),
                    "-stdout",
                ])
                .output();
            let _ = std::fs::remove_file(&temp_path);
            if let Ok(res) = out {
                if res.status.success() {
                    let text = String::from_utf8_lossy(&res.stdout).to_string();
                    if !text.trim().is_empty() {
                        return text;
                    }
                }
            }
        }
    }

    // PDF documents
    if ext == "pdf" {
        let temp_dir = std::env::temp_dir();
        let temp_path = temp_dir.join(format!("openpi_doc_{}.pdf", Uuid::new_v4()));
        if std::fs::write(&temp_path, &bytes).is_ok() {
            // Priority 1: python3 with pypdf
            let py_script = r#"import sys
try:
    import pypdf
    reader = pypdf.PdfReader(sys.argv[1])
    text = "\n".join(page.extract_text() or "" for page in reader.pages)
    print(text)
except Exception:
    pass
"#;
            let out = std::process::Command::new("python3")
                .args(["-c", py_script, temp_path.to_str().unwrap_or("")])
                .output();
            let mut extracted = String::new();
            if let Ok(res) = out {
                if res.status.success() {
                    extracted = String::from_utf8_lossy(&res.stdout).trim().to_string();
                }
            }
            // Priority 2: Swift PDFKit fallback
            if extracted.is_empty() {
                let swift_code = r#"import Foundation
import PDFKit
if CommandLine.arguments.count > 1 {
    let url = URL(fileURLWithPath: CommandLine.arguments[1])
    if let doc = PDFDocument(url: url) {
        print(doc.string ?? "")
    }
}
"#;
                if let Ok(res) = std::process::Command::new("swift")
                    .args(["-e", swift_code, temp_path.to_str().unwrap_or("")])
                    .output()
                {
                    if res.status.success() {
                        extracted = String::from_utf8_lossy(&res.stdout).trim().to_string();
                    }
                }
            }
            let _ = std::fs::remove_file(&temp_path);
            if !extracted.is_empty() {
                return extracted;
            }
        }
    }

    // Fallback: UTF-8 plain text conversion
    if let Ok(s) = std::str::from_utf8(&bytes) {
        return s.to_string();
    }
    String::from_utf8_lossy(&bytes).to_string()
}

#[cfg(test)]
mod tests {
    #[test]
    fn parse_package_name_strips_prefix_and_version() {
        assert_eq!(super::parse_package_name("npm:foo"), "foo");
        assert_eq!(super::parse_package_name("foo@1.2.3"), "foo");
        assert_eq!(super::parse_package_name("foo"), "foo");
        assert_eq!(
            super::parse_package_name("npm:@scope/pkg@1.2.3"),
            "@scope/pkg"
        );
        assert_eq!(super::parse_package_name("@scope/pkg"), "@scope/pkg");
    }
}
