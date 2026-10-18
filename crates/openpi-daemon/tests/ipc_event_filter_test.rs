mod common;
use openpi_daemon::{run_ipc_server, Supervisor};
use openpi_scheduler::Scheduler;
use openpi_storage::Storage;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

#[tokio::test]
async fn test_ipc_system_event_filter_bypass() {
    let sock_str = common::endpoint("filter");
    let sock_clone = sock_str.clone();
    let supervisor = Supervisor::new();
    let supervisor_clone = supervisor.clone();

    let daemon_handle = tokio::spawn(async move {
        let storage = Storage::in_memory().unwrap();
        let scheduler = Scheduler::new(storage.clone());
        let cloud = openpi_daemon::CloudSync::new(storage.clone());
        let _ = run_ipc_server(
            &sock_clone,
            supervisor_clone,
            storage,
            scheduler,
            "dummy-path".to_string(),
            cloud,
        )
        .await;
    });

    let stream = common::connect(&sock_str).await;
    let (reader, mut writer) = stream.into_split();
    let mut reader = BufReader::new(reader);

    // Subscribe to a specific session
    let sub_req = serde_json::json!({
        "id": "req-sub-1",
        "type": "subscribe",
        "sessionId": "session-user-123"
    });
    writer
        .write_all(format!("{}\n", sub_req).as_bytes())
        .await
        .unwrap();
    writer.flush().await.unwrap();

    let mut line = String::new();
    reader.read_line(&mut line).await.unwrap();
    let sub_resp: serde_json::Value = serde_json::from_str(&line).unwrap();
    assert_eq!(sub_resp["id"], "req-sub-1");
    assert_eq!(sub_resp["ok"], true);

    // Emit a system broadcast event: "*"
    let _ = supervisor.event_tx.send((
        "*".to_string(),
        serde_json::json!({ "type": "global_notice", "msg": "all" }),
    ));

    // Emit a task-scheduler event
    let _ = supervisor.event_tx.send((
        "task-scheduler".to_string(),
        serde_json::json!({ "type": "scheduler_tick" }),
    ));

    // Emit a proactive event
    let _ = supervisor.event_tx.send((
        "proactive".to_string(),
        serde_json::json!({ "type": "action_card", "id": "card-1" }),
    ));

    // Collect every broadcast event that arrives within an idle window
    let mut received_sessions = Vec::new();
    loop {
        line.clear();
        match tokio::time::timeout(Duration::from_millis(800), reader.read_line(&mut line)).await {
            Ok(Ok(0)) => break,
            Ok(Ok(_)) => {
                if line.trim().is_empty() {
                    continue;
                }
                let ev: serde_json::Value = serde_json::from_str(&line).unwrap();
                if ev["type"] == "event" {
                    received_sessions.push(ev["sessionId"].as_str().unwrap().to_string());
                }
            }
            _ => break,
        }
    }
    eprintln!("received_sessions = {:?}", received_sessions);

    assert!(
        received_sessions.contains(&"*".to_string()),
        "Must receive wildcard event"
    );
    assert!(
        received_sessions.contains(&"task-scheduler".to_string()),
        "Must receive task-scheduler event"
    );
    assert!(
        received_sessions.contains(&"proactive".to_string()),
        "Must receive proactive event"
    );

    daemon_handle.abort();
    let _ = std::fs::remove_file(&sock_str);
}

#[test]
fn test_event_filter_requires_exact_session_identity() {
    use openpi_daemon::ipc::event_passes_filter;
    use std::collections::HashSet;

    for (subscription, other) in [
        ("a", "a-extra"),
        ("a-extra", "a"),
        ("a", "prefix-a-suffix"),
        ("a", ""),
        ("", "a"),
        ("task-scheduler", "task-scheduler-extra"),
        ("proactive", "proactive-extra"),
    ] {
        let subs = HashSet::from([subscription.to_string()]);
        assert!(event_passes_filter(subscription, &subs));
        assert!(
            !event_passes_filter(other, &subs),
            "subscription {subscription:?} must not receive session {other:?}"
        );
        for system in openpi_daemon::ipc::SYSTEM_EVENT_CHANNELS {
            assert!(event_passes_filter(system, &subs));
        }
    }
    assert!(event_passes_filter("unrelated", &HashSet::new()));
    assert!(event_passes_filter(
        "unrelated",
        &HashSet::from(["*".to_string()])
    ));
}

// Exercise the actual broadcast -> connection filter -> socket writer path.
// The final system marker shares the same ordered broadcast stream, so seeing
// it proves all preceding candidates were processed (no negative sleep window).
async fn assert_forwarded_sessions(
    subscription: Option<&str>,
    candidates: &[&str],
    expected: &[&str],
) {
    let endpoint = common::endpoint("identity");
    let server_endpoint = endpoint.clone();
    let supervisor = Supervisor::new();
    let server_supervisor = supervisor.clone();
    let daemon = tokio::spawn(async move {
        let storage = Storage::in_memory().unwrap();
        let scheduler = Scheduler::new(storage.clone());
        let cloud = openpi_daemon::CloudSync::new(storage.clone());
        run_ipc_server(
            &server_endpoint,
            server_supervisor,
            storage,
            scheduler,
            "dummy-path".to_string(),
            cloud,
        )
        .await
        .unwrap();
    });
    let stream = common::connect(&endpoint).await;
    let (reader, mut writer) = stream.into_split();
    let mut reader = BufReader::new(reader);
    let request = match subscription {
        Some(session) => serde_json::json!({
            "id": "ready", "type": "subscribe", "sessionId": session
        }),
        None => serde_json::json!({"id": "ready", "type": "health"}),
    };
    writer
        .write_all(format!("{request}\n").as_bytes())
        .await
        .unwrap();
    let mut line = String::new();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            line.clear();
            assert_ne!(reader.read_line(&mut line).await.unwrap(), 0);
            let ack: serde_json::Value = serde_json::from_str(&line).unwrap();
            if ack["id"] == "ready" {
                assert_eq!(ack["ok"], true);
                break;
            }
            assert_eq!(ack["event"]["type"], "rpc_ready");
        }
    })
    .await
    .expect("subscription/health acknowledgement timed out");

    for session in candidates {
        supervisor
            .event_tx
            .send((session.to_string(), serde_json::json!({"type": "probe"})))
            .unwrap();
    }
    supervisor
        .event_tx
        .send((
            "*".to_string(),
            serde_json::json!({"type": "filter_barrier"}),
        ))
        .unwrap();
    let received = tokio::time::timeout(Duration::from_secs(5), async {
        let mut received = Vec::new();
        loop {
            line.clear();
            assert_ne!(reader.read_line(&mut line).await.unwrap(), 0);
            let event: serde_json::Value = serde_json::from_str(&line).unwrap();
            assert_eq!(event["type"], "event");
            let session = event["sessionId"].as_str().unwrap();
            if event["event"]["type"] == "filter_barrier" {
                assert_eq!(session, "*");
                return received;
            }
            if event["event"]["type"] == "probe" {
                received.push(session.to_string());
            } else {
                assert_eq!(event["event"]["type"], "rpc_ready");
            }
        }
    })
    .await;
    drop(writer);
    drop(reader);
    daemon.abort();
    let _ = daemon.await;
    let _ = std::fs::remove_file(&endpoint);
    assert_eq!(received.expect("broadcast barrier timed out"), expected);
}

#[tokio::test]
async fn test_ipc_short_subscription_does_not_leak_similar_sessions() {
    assert_forwarded_sessions(
        Some("a"),
        &["a-extra", "prefix-a-suffix", "unrelated", "", "a"],
        &["a"],
    )
    .await;
}

#[tokio::test]
async fn test_ipc_long_subscription_does_not_leak_shorter_session() {
    assert_forwarded_sessions(Some("a-extra"), &["a", "extra", "a-extra"], &["a-extra"]).await;
}

#[tokio::test]
async fn test_ipc_explicit_wildcard_preserves_all_sessions() {
    assert_forwarded_sessions(
        Some("*"),
        &["a", "a-extra", "unrelated", "task-scheduler", "proactive"],
        &["a", "a-extra", "unrelated", "task-scheduler", "proactive"],
    )
    .await;
}

#[tokio::test]
async fn test_ipc_empty_subscriptions_preserve_all_sessions() {
    assert_forwarded_sessions(
        None,
        &["a", "a-extra", "unrelated"],
        &["a", "a-extra", "unrelated"],
    )
    .await;
}
