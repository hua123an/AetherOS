use openpi_daemon::app_ops::handle_app_op;
use openpi_daemon::gateway::DispatchOutput;
use openpi_proto::{ServerMessage, ServerResponse};
use openpi_scheduler::Scheduler;
use openpi_storage::{ActionCardRecord, Storage};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::Duration;

fn data(message: ServerMessage) -> Value {
    match message {
        ServerMessage::Response(ServerResponse::Ok { data, .. }) => data,
        ServerMessage::Response(ServerResponse::Err { error, .. }) => {
            panic!("unexpected error: {error}")
        }
        ServerMessage::Event(_) => panic!("unexpected event"),
    }
}

fn card(id: &str, payload: Value) -> ActionCardRecord {
    ActionCardRecord {
        id: id.into(),
        title: "Review".into(),
        summary: "Review the workspace".into(),
        action_type: "review".into(),
        payload: payload.to_string(),
        status: "open".into(),
        created_at: "2026-10-18T00:00:00Z".into(),
        execution: None,
    }
}

async fn execute(
    id: &str,
    storage: &Storage,
    supervisor: &openpi_daemon::Supervisor,
) -> anyhow::Result<Value> {
    let scheduler = Scheduler::new(storage.clone());
    let memory = Arc::new(openpi_memory::CodebaseMemoryManager::new());
    let cloud = openpi_daemon::CloudSync::new(storage.clone());
    Ok(data(
        handle_app_op(
            id,
            &json!({"name": "execute_action_card", "id": id}),
            storage,
            &scheduler,
            supervisor,
            &memory,
            &cloud,
        )
        .await?,
    ))
}

#[tokio::test]
async fn action_card_dispatches_read_only_payload_and_persists_body() -> anyhow::Result<()> {
    let storage = Storage::in_memory()?;
    storage.upsert_action_card(&card(
        "success",
        json!({"cwd": "/tmp", "prompt": "inspect"}),
    ))?;
    let supervisor = openpi_daemon::Supervisor::new();
    let seen = Arc::new(Mutex::new(None));
    let seen_clone = seen.clone();
    supervisor.gateway.set_dispatcher(Arc::new(move |request| {
        *seen_clone.lock().unwrap() = Some(request);
        Box::pin(async {
            Ok(DispatchOutput {
                text: "actual body".into(),
                tokens_used: 7,
            })
        })
    }));

    let reply = execute("success", &storage, &supervisor).await?;
    assert_eq!(reply["success"], true);
    assert_eq!(reply["tokensUsed"], 7);
    let request = seen.lock().unwrap().take().expect("dispatcher called");
    assert!(request.is_read_only);
    assert_eq!(request.cwd.as_deref(), Some("/tmp"));
    assert!(request.context.contains("inspect"));
    let persisted = storage.get_action_card("success")?.unwrap();
    assert_eq!(persisted.status, "acted");
    assert_eq!(
        persisted.execution.unwrap().result.as_deref(),
        Some("actual body")
    );
    Ok(())
}

#[tokio::test]
async fn action_card_claim_allows_only_one_dispatch_and_persists_errors() -> anyhow::Result<()> {
    let storage = Storage::in_memory()?;
    storage.upsert_action_card(&card("once", json!({"prompt": "inspect"})))?;
    let supervisor = openpi_daemon::Supervisor::new();
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let calls_clone = calls.clone();
    supervisor.gateway.set_dispatcher(Arc::new(move |_| {
        calls_clone.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Box::pin(async {
            tokio::time::sleep(Duration::from_millis(30)).await;
            Err("dispatcher failed".into())
        })
    }));
    let (left, right) = tokio::join!(
        execute("once", &storage, &supervisor),
        execute("once", &storage, &supervisor)
    );
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
    assert!(
        !left?
            .get("success")
            .and_then(Value::as_bool)
            .unwrap_or(true)
            || !right?
                .get("success")
                .and_then(Value::as_bool)
                .unwrap_or(true)
    );
    let persisted = storage.get_action_card("once")?.unwrap();
    assert_eq!(persisted.status, "failed");
    assert_eq!(
        persisted.execution.unwrap().error.as_deref(),
        Some("Execution failed: dispatcher failed")
    );
    Ok(())
}

#[tokio::test]
async fn invalid_cwd_never_dispatches_and_cancellation_finishes_receipt() -> anyhow::Result<()> {
    let storage = Storage::in_memory()?;
    storage.upsert_action_card(&card("bad-cwd", json!({"cwd": "relative/path"})))?;
    let supervisor = openpi_daemon::Supervisor::new();
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let calls_clone = calls.clone();
    supervisor.gateway.set_dispatcher(Arc::new(move |_| {
        calls_clone.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Box::pin(async {
            Ok(DispatchOutput {
                text: "should not run".into(),
                tokens_used: 1,
            })
        })
    }));
    let reply = execute("bad-cwd", &storage, &supervisor).await?;
    assert!(!reply["success"].as_bool().unwrap());
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 0);
    assert_eq!(
        storage.get_action_card("bad-cwd")?.unwrap().status,
        "failed"
    );

    storage.upsert_action_card(&card("cancel", json!({"prompt": "wait"})))?;
    let supervisor = openpi_daemon::Supervisor::new();
    supervisor.gateway.set_dispatcher(Arc::new(|_| {
        Box::pin(async {
            tokio::time::sleep(Duration::from_secs(60)).await;
            Ok(DispatchOutput {
                text: "late".into(),
                tokens_used: 1,
            })
        })
    }));
    let _ = tokio::time::timeout(
        Duration::from_millis(20),
        execute("cancel", &storage, &supervisor),
    )
    .await;
    assert_eq!(storage.get_action_card("cancel")?.unwrap().status, "failed");
    Ok(())
}
