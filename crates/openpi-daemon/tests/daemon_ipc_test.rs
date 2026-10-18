mod common;
use openpi_daemon::{run_ipc_server, Supervisor};
use openpi_scheduler::Scheduler;
use openpi_storage::Storage;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

#[tokio::test]
async fn test_daemon_full_lifecycle() {
    let temp_dir = std::env::temp_dir();
    let test_openpi_dir = temp_dir.join(format!("test-openpi-dir-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&test_openpi_dir).unwrap();
    std::env::set_var("OPENPI_DIR", test_openpi_dir.to_string_lossy().to_string());

    let sock_str = common::endpoint("life");
    let sock_clone = sock_str.clone();
    let cwd = test_openpi_dir.to_string_lossy().to_string();
    // Spawn daemon with in-memory storage & scheduler
    let daemon_handle = tokio::spawn(async move {
        let storage = Storage::in_memory().unwrap();
        let scheduler = Scheduler::new(storage.clone());
        let supervisor = Supervisor::new();
        let cloud = openpi_daemon::CloudSync::new(storage.clone());
        let _ = run_ipc_server(
            &sock_clone,
            supervisor,
            storage,
            scheduler,
            "dummy-pi-path".to_string(),
            cloud,
        )
        .await;
    });

    let stream = common::connect(&sock_str).await;
    let (reader, mut writer) = stream.into_split();
    let mut reader = BufReader::new(reader);

    // 1. Test health check
    let req = serde_json::json!({"id": "req-h1", "type": "health"});
    writer
        .write_all(format!("{}\n", req).as_bytes())
        .await
        .unwrap();
    writer.flush().await.unwrap();

    let mut line = String::new();
    reader.read_line(&mut line).await.unwrap();
    let resp: serde_json::Value = serde_json::from_str(&line).expect("parse json response");
    assert_eq!(resp["id"], "req-h1");
    assert_eq!(resp["ok"], true);
    assert_eq!(resp["data"]["ok"], true);

    // 2. Test create_session
    let create_req = serde_json::json!({
        "id": "req-c1",
        "type": "create_session",
        "cwd": cwd,
        "name": "Rust Test Session"
    });
    writer
        .write_all(format!("{}\n", create_req).as_bytes())
        .await
        .unwrap();
    writer.flush().await.unwrap();

    line.clear();
    reader.read_line(&mut line).await.unwrap();
    let resp: serde_json::Value =
        serde_json::from_str(&line).expect("parse create_session response");
    assert_eq!(resp["id"], "req-c1");
    let session_id = resp["data"]["sessionId"].as_str().unwrap().to_string();

    // 2b. Test list_sessions
    let list_req = serde_json::json!({
        "id": "req-ls1",
        "type": "list_sessions"
    });
    writer
        .write_all(format!("{}\n", list_req).as_bytes())
        .await
        .unwrap();
    writer.flush().await.unwrap();

    line.clear();
    reader.read_line(&mut line).await.unwrap();
    let resp: serde_json::Value =
        serde_json::from_str(&line).expect("parse list_sessions response");
    assert_eq!(resp["id"], "req-ls1");
    assert_eq!(resp["ok"], true);
    let session_list = resp["data"]["sessions"].as_array().unwrap();
    assert_eq!(session_list.len(), 1);
    assert_eq!(session_list[0]["sessionId"], session_id);

    // 3. Test AppOp: create_task
    let task_req = serde_json::json!({
        "id": "req-task1",
        "type": "app",
        "op": {
            "name": "create_task",
            "input": {
                "title": "Scheduled Build",
                "prompt": "cargo build --release",
                "cwd": cwd,
                "schedule": {
                    "kind": "cron",
                    "expression": "0 0 * * *"
                }
            }
        }
    });
    writer
        .write_all(format!("{}\n", task_req).as_bytes())
        .await
        .unwrap();
    writer.flush().await.unwrap();

    line.clear();
    reader.read_line(&mut line).await.unwrap();
    let resp: serde_json::Value = serde_json::from_str(&line).expect("parse task response");
    assert_eq!(resp["id"], "req-task1");
    assert_eq!(resp["ok"], true);
    assert!(resp["data"]["taskId"].is_string());

    // 4. Test AppOp: list_tasks
    let list_tasks_req = serde_json::json!({
        "id": "req-task2",
        "type": "app",
        "op": { "name": "list_tasks" }
    });
    writer
        .write_all(format!("{}\n", list_tasks_req).as_bytes())
        .await
        .unwrap();
    writer.flush().await.unwrap();

    line.clear();
    reader.read_line(&mut line).await.unwrap();
    let resp: serde_json::Value = serde_json::from_str(&line).expect("parse list_tasks response");
    assert_eq!(resp["id"], "req-task2");
    assert_eq!(resp["ok"], true);
    let tasks = resp["data"]["tasks"].as_array().unwrap();
    assert_eq!(tasks.len(), 1);
    assert_eq!(tasks[0]["task"]["title"], "Scheduled Build");
    let task_id = tasks[0]["task"]["id"].as_str().unwrap();

    // 4b. Test AppOp: run_task
    let run_task_req = serde_json::json!({
        "id": "req-task-run",
        "type": "app",
        "op": { "name": "run_task", "taskId": task_id }
    });
    writer
        .write_all(format!("{}\n", run_task_req).as_bytes())
        .await
        .unwrap();
    writer.flush().await.unwrap();

    // Helper to read until a response with matching request id arrives (skipping broadcast events)
    async fn read_resp<R: tokio::io::AsyncBufRead + Unpin>(
        reader: &mut R,
        target_id: &str,
    ) -> serde_json::Value {
        let mut line = String::new();
        loop {
            line.clear();
            reader.read_line(&mut line).await.unwrap();
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                if v.get("id").and_then(|id| id.as_str()) == Some(target_id) {
                    return v;
                }
            }
        }
    }

    let resp = read_resp(&mut reader, "req-task-run").await;
    assert_eq!(resp["id"], "req-task-run");
    assert_eq!(resp["ok"], true);
    let run_id = resp["data"]["id"].as_str().unwrap();
    assert!(!run_id.is_empty());

    // 4c. Test AppOp: read_run_log
    let read_log_req = serde_json::json!({
        "id": "req-task-log",
        "type": "app",
        "op": { "name": "read_run_log", "runId": run_id, "stream": "stdout" }
    });
    writer
        .write_all(format!("{}\n", read_log_req).as_bytes())
        .await
        .unwrap();
    writer.flush().await.unwrap();

    let resp = read_resp(&mut reader, "req-task-log").await;
    assert_eq!(resp["id"], "req-task-log");
    assert_eq!(resp["ok"], true);
    assert!(resp["data"]["text"].is_string());

    // 4d. Test AppOp: step_runs
    let step_runs_req = serde_json::json!({
        "id": "req-task-steps",
        "type": "app",
        "op": { "name": "step_runs", "runId": run_id }
    });
    writer
        .write_all(format!("{}\n", step_runs_req).as_bytes())
        .await
        .unwrap();
    writer.flush().await.unwrap();

    let resp = read_resp(&mut reader, "req-task-steps").await;
    assert_eq!(resp["id"], "req-task-steps");
    assert_eq!(resp["ok"], true);
    assert!(resp["data"]["stepRuns"].is_array());

    // 4e. Test AppOp: cancel_run
    let cancel_req = serde_json::json!({
        "id": "req-task-cancel",
        "type": "app",
        "op": { "name": "cancel_run", "runId": run_id }
    });
    writer
        .write_all(format!("{}\n", cancel_req).as_bytes())
        .await
        .unwrap();
    writer.flush().await.unwrap();

    let resp = read_resp(&mut reader, "req-task-cancel").await;
    assert_eq!(resp["id"], "req-task-cancel");
    assert_eq!(resp["ok"], true);

    // 4f. Test AppOp: set_task_paused
    let pause_req = serde_json::json!({
        "id": "req-task-pause",
        "type": "app",
        "op": { "name": "set_task_paused", "taskId": task_id, "paused": true }
    });
    writer
        .write_all(format!("{}\n", pause_req).as_bytes())
        .await
        .unwrap();
    writer.flush().await.unwrap();

    let resp = read_resp(&mut reader, "req-task-pause").await;
    assert_eq!(resp["id"], "req-task-pause");
    assert_eq!(resp["ok"], true);
    assert_eq!(resp["data"]["status"], "paused");

    // 5. Test AppOp: write_memory & list_memory
    let write_mem_req = serde_json::json!({
        "id": "req-m1",
        "type": "app",
        "op": {
            "name": "write_memory",
            "cwd": cwd,
            "scope": "project",
            "type": "architecture",
            "key": "backend",
            "value": "pure-rust"
        }
    });
    writer
        .write_all(format!("{}\n", write_mem_req).as_bytes())
        .await
        .unwrap();
    writer.flush().await.unwrap();

    line.clear();
    reader.read_line(&mut line).await.unwrap();
    let resp: serde_json::Value = serde_json::from_str(&line).expect("parse write_memory response");
    assert_eq!(resp["id"], "req-m1");
    assert_eq!(resp["ok"], true);
    assert!(resp["data"]["entries"].is_array());

    let list_mem_req = serde_json::json!({
        "id": "req-m2",
        "type": "app",
        "op": {
            "name": "list_memory",
            "cwd": cwd
        }
    });
    writer
        .write_all(format!("{}\n", list_mem_req).as_bytes())
        .await
        .unwrap();
    writer.flush().await.unwrap();

    line.clear();
    reader.read_line(&mut line).await.unwrap();
    let resp: serde_json::Value = serde_json::from_str(&line).expect("parse list_memory response");
    assert_eq!(resp["id"], "req-m2");
    assert_eq!(resp["ok"], true);
    let memories = resp["data"]["entries"].as_array().unwrap();
    assert_eq!(memories.len(), 1);
    assert_eq!(memories[0]["value"], "pure-rust");

    // 6. Test extract_document
    let sample_text = "Hello OpenPI Extracted Content";
    let b64 = base64::Engine::encode(
        &base64::engine::general_purpose::STANDARD,
        sample_text.as_bytes(),
    );
    let doc_req = serde_json::json!({
        "id": "req-doc1",
        "type": "app",
        "op": {
            "name": "extract_document",
            "fileName": "sample.txt",
            "dataBase64": b64
        }
    });
    writer
        .write_all(format!("{}\n", doc_req).as_bytes())
        .await
        .unwrap();
    writer.flush().await.unwrap();

    line.clear();
    reader.read_line(&mut line).await.unwrap();
    let resp: serde_json::Value =
        serde_json::from_str(&line).expect("parse extract_document response");
    assert_eq!(resp["id"], "req-doc1");
    assert_eq!(resp["ok"], true);
    assert_eq!(resp["data"]["text"], sample_text);

    // 7. Test save_memory_handbook and get_memory_hub
    let hb_req = serde_json::json!({
        "id": "req-hb1",
        "type": "app",
        "op": {
            "name": "save_memory_handbook",
            "content": "# Test Handbook\nRule 1: Always verify."
        }
    });
    writer
        .write_all(format!("{}\n", hb_req).as_bytes())
        .await
        .unwrap();
    writer.flush().await.unwrap();

    line.clear();
    reader.read_line(&mut line).await.unwrap();
    let resp: serde_json::Value =
        serde_json::from_str(&line).expect("parse save_memory_handbook response");
    assert_eq!(resp["ok"], true);

    let hub_req = serde_json::json!({
        "id": "req-hub1",
        "type": "app",
        "op": {
            "name": "get_memory_hub"
        }
    });
    writer
        .write_all(format!("{}\n", hub_req).as_bytes())
        .await
        .unwrap();
    writer.flush().await.unwrap();

    line.clear();
    reader.read_line(&mut line).await.unwrap();
    let resp: serde_json::Value =
        serde_json::from_str(&line).expect("parse get_memory_hub response");
    assert_eq!(resp["ok"], true);
    assert!(resp["data"]["handbook"]
        .as_str()
        .unwrap()
        .contains("Rule 1: Always verify."));

    // 8. Test memory archive on delete and restore
    let del_req = serde_json::json!({
        "id": "req-del1",
        "type": "app",
        "op": {
            "name": "delete_memory",
            "cwd": cwd,
            "scope": "project",
            "type": "architecture",
            "key": "backend"
        }
    });
    writer
        .write_all(format!("{}\n", del_req).as_bytes())
        .await
        .unwrap();
    writer.flush().await.unwrap();

    line.clear();
    reader.read_line(&mut line).await.unwrap();
    let resp: serde_json::Value =
        serde_json::from_str(&line).expect("parse delete_memory response");
    assert_eq!(resp["ok"], true);

    let list_archive_req = serde_json::json!({
        "id": "req-arc1",
        "type": "app",
        "op": {
            "name": "list_archived_memory",
            "cwd": cwd,
            "scope": "project"
        }
    });
    writer
        .write_all(format!("{}\n", list_archive_req).as_bytes())
        .await
        .unwrap();
    writer.flush().await.unwrap();

    line.clear();
    reader.read_line(&mut line).await.unwrap();
    let resp: serde_json::Value =
        serde_json::from_str(&line).expect("parse list_archived_memory response");
    assert_eq!(resp["ok"], true);
    let archives = resp["data"].as_array().unwrap();
    assert_eq!(archives.len(), 1);
    assert_eq!(archives[0]["key"], "backend");
    assert_eq!(archives[0]["cwd"], cwd);

    // Clean up
    daemon_handle.abort();
    let _ = std::fs::remove_file(&sock_str);
}
