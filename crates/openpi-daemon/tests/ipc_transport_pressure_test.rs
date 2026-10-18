//! Native transport stress, shared by Windows named pipes and Unix sockets.
//! Intentionally uses no Python provider, network API, Bash or user data.
mod common;

use openpi_daemon::{run_ipc_server, CloudSync, Supervisor};
use openpi_scheduler::Scheduler;
use openpi_storage::Storage;
use std::collections::HashSet;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_pipelines_and_disconnect_storm_recover() {
    tokio::time::timeout(Duration::from_secs(60), async {
        let state =
            std::env::temp_dir().join(format!("opi-pressure-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&state).unwrap();
        std::env::set_var("OPENPI_DIR", &state);
        let endpoint = common::endpoint("pressure");
        let endpoint_server = endpoint.clone();
        let daemon = tokio::spawn(async move {
            let storage = Storage::in_memory().unwrap();
            let scheduler = Scheduler::new(storage.clone());
            let cloud = CloudSync::new(storage.clone());
            run_ipc_server(
                &endpoint_server,
                Supervisor::new(),
                storage,
                scheduler,
                String::new(),
                cloud,
            )
            .await
            .expect("start IPC server");
        });
        drop(common::connect(&endpoint).await);
        // Abrupt clients must not poison the next named-pipe instance or retain
        // response/event tasks indefinitely.
        for _ in 0..64 {
            let mut stream = common::connect(&endpoint).await;
            stream
                .write_all(b"{\"id\":\"abandoned\",\"type\":\"health\"}\n")
                .await
                .unwrap();
        }
        let mut clients = tokio::task::JoinSet::new();
        for client in 0..16 {
            let endpoint = endpoint.clone();
            clients.spawn(async move {
                let stream = common::connect(&endpoint).await;
                let (read, mut write) = stream.into_split();
                let mut reader = BufReader::new(read);
                let mut expected = HashSet::new();
                let mut payload = String::new();
                for request in 0..128 {
                    let id = format!("client-{client}-{request}");
                    payload.push_str(&format!("{{\"id\":\"{id}\",\"type\":\"health\"}}\n"));
                    expected.insert(id);
                }
                write.write_all(payload.as_bytes()).await.unwrap();
                while !expected.is_empty() {
                    let mut line = String::new();
                    assert!(
                        reader.read_line(&mut line).await.unwrap() > 0,
                        "unexpected EOF"
                    );
                    let response: serde_json::Value = serde_json::from_str(&line).unwrap();
                    if response["type"] == "event" {
                        continue;
                    }
                    assert_eq!(response["ok"], true);
                    assert!(
                        expected.remove(response["id"].as_str().unwrap()),
                        "duplicate or cross-client response"
                    );
                }
            });
        }
        while let Some(client) = clients.join_next().await {
            client.unwrap();
        }
        // A fresh connection after load still speaks the same protocol.
        let mut stream = common::connect(&endpoint).await;
        stream
            .write_all(b"{\"id\":\"recovered\",\"type\":\"health\"}\n")
            .await
            .unwrap();
        let mut reader = BufReader::new(stream);
        let mut line = String::new();
        reader.read_line(&mut line).await.unwrap();
        let response: serde_json::Value = serde_json::from_str(&line).unwrap();
        assert_eq!(response["id"], "recovered");
        assert_eq!(response["data"]["ok"], true);
        daemon.abort();
        let _ = daemon.await;
        let _ = std::fs::remove_file(&endpoint);
        let _ = std::fs::remove_dir_all(&state);
    })
    .await
    .expect("IPC pressure regression exceeded 60 seconds");
}
