//! Real Supervisor + AgentLoop cancellation regression tests (Linux FIFO gate).
//! The provider requests a read from a FIFO. Once its writer has connected, the
//! old tool is certainly executing and cannot finish until the test closes it.
//! No sleeps establish correctness and no production test hooks are required.
#![cfg(target_os = "linux")]

use openpi_daemon::supervisor::Supervisor;
use openpi_proto::SessionMode;
use serde_json::{json, Value};
use std::{
    future::Future,
    os::unix::fs::OpenOptionsExt,
    path::PathBuf,
    pin::Pin,
    sync::{mpsc, OnceLock},
    task::Poll,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    sync::{broadcast, Mutex},
};

static ENV_LOCK: Mutex<()> = Mutex::const_new(());
static ROOT: OnceLock<PathBuf> = OnceLock::new();
const LIMIT: Duration = Duration::from_secs(20);

struct Fixture {
    supervisor: Supervisor,
    sid: String,
    work: PathBuf,
    requests: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    provider: tokio::task::JoinHandle<()>,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.provider.abort();
    }
}

impl Fixture {
    async fn new() -> Self {
        let root = ROOT.get_or_init(|| {
            let path =
                std::env::temp_dir().join(format!("openpi-cleanup-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(path.join("agent")).unwrap();
            // This integration-test process has its own environment. All tests
            // serialize configuration writes; never touch the real user state.
            std::env::set_var("OPENPI_DIR", &path);
            path
        });
        let work = root.join(format!("work-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&work).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let requests = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let count = requests.clone();
        let provider = tokio::spawn(async move {
            loop {
                let (mut stream, _) = listener.accept().await.unwrap();
                let count = count.clone();
                tokio::spawn(async move {
                    let mut header = Vec::new();
                    loop {
                        let b = stream.read_u8().await.unwrap();
                        header.push(b);
                        if header.ends_with(b"\r\n\r\n") {
                            break;
                        }
                        assert!(header.len() < 65536);
                    }
                    let size: usize = String::from_utf8_lossy(&header)
                        .lines()
                        .find_map(|line| {
                            line.to_ascii_lowercase()
                                .strip_prefix("content-length:")
                                .map(|v| v.trim().parse().unwrap())
                        })
                        .unwrap();
                    let mut body = vec![0; size];
                    stream.read_exact(&mut body).await.unwrap();
                    let request: Value = serde_json::from_slice(&body).unwrap();
                    count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let messages = request["messages"].as_array().unwrap();
                    let latest = messages.iter().rposition(|m| m["role"] == "user").unwrap();
                    let old = messages[latest]["content"].as_str() == Some("BLOCK_OLD_TURN");
                    let tool_done = messages[latest + 1..].iter().any(|m| m["role"] == "tool");
                    let (delta, finish) = if old && !tool_done {
                        (
                            json!({"tool_calls":[{"index":0,"id":"read-gate","type":"function","function":{"name":"read","arguments":"{\"path\":\"cleanup.fifo\"}"}}]}),
                            "tool_calls",
                        )
                    } else {
                        (json!({"content":"replacement completed"}), "stop")
                    };
                    let chunk = json!({"id":"cleanup","choices":[{"index":0,"delta":delta,"finish_reason":null}]});
                    let end = json!({"id":"cleanup","choices":[{"index":0,"delta":{},"finish_reason":finish}]});
                    let response = format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {chunk}\n\ndata: {end}\n\ndata: [DONE]\n\n");
                    stream.write_all(response.as_bytes()).await.unwrap();
                });
            }
        });
        std::fs::write(root.join("agent/models.json"), serde_json::to_vec(&json!({"providers":{"cleanup":{"baseUrl":format!("http://{address}/v1"),"apiKey":"local-fixture-only","promptCache":"off","models":[{"id":"fixture","contextWindow":16000,"maxTokens":2000}]}}})).unwrap()).unwrap();
        std::fs::write(
            root.join("agent/settings.json"),
            br#"{"defaultProvider":"cleanup","defaultModel":"fixture","maxSteps":5}"#,
        )
        .unwrap();
        let supervisor = Supervisor::new();
        let sid = uuid::Uuid::new_v4().to_string();
        supervisor
            .create_session(
                sid.clone(),
                work.to_string_lossy().into(),
                SessionMode::Code,
                Some("cleanup/fixture".into()),
                Some("cleanup-test".into()),
                Some(true),
            )
            .await
            .unwrap();
        Self {
            supervisor,
            sid,
            work,
            requests,
            provider,
        }
    }

    async fn blocked_turn(&self) -> CleanupGate {
        let fifo = self.work.join("cleanup.fifo");
        assert!(std::process::Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .unwrap()
            .success());
        let (release, wait_release) = mpsc::channel();
        let (ready, wait_ready) = tokio::sync::oneshot::channel();
        let writer = tokio::task::spawn_blocking(move || {
            let deadline = Instant::now() + LIMIT;
            let file = loop {
                // O_NONBLOCK avoids an unjoinable writer if the old turn fails.
                match std::fs::OpenOptions::new()
                    .write(true)
                    .custom_flags(0x800)
                    .open(&fifo)
                {
                    Ok(file) => break file,
                    Err(error) if error.raw_os_error() == Some(6) && Instant::now() < deadline => {
                        std::thread::sleep(Duration::from_millis(1))
                    }
                    Err(error) => panic!("FIFO reader never connected: {error}"),
                }
            };
            let _ = ready.send(());
            let _ = wait_release.recv_timeout(LIMIT);
            drop(file); // EOF lets the real read tool and old run_turn unwind.
        });
        let gate = CleanupGate {
            release: Some(release),
            writer: Some(writer),
        };
        self.supervisor
            .send_rpc(
                &self.sid,
                &json!({"type":"prompt","message":"BLOCK_OLD_TURN"}),
            )
            .await
            .unwrap();
        tokio::time::timeout(LIMIT, wait_ready)
            .await
            .unwrap()
            .unwrap();
        assert!(self.supervisor.engine.is_running(&self.sid).await);
        gate
    }

    async fn prompt(&self) {
        self.supervisor
            .send_rpc(&self.sid, &json!({"type":"prompt","message":"NEW_TURN"}))
            .await
            .unwrap();
    }
}

struct CleanupGate {
    release: Option<mpsc::Sender<()>>,
    writer: Option<tokio::task::JoinHandle<()>>,
}
impl CleanupGate {
    async fn release(mut self) {
        self.release.take().unwrap().send(()).unwrap();
        self.writer.take().unwrap().await.unwrap();
    }
}
impl Drop for CleanupGate {
    fn drop(&mut self) {
        // Failure paths must also release the blocked Tokio worker.
        self.release.take();
    }
}

async fn assert_pending<F: Future>(mut future: Pin<&mut F>)
where
    F::Output: std::fmt::Debug,
{
    std::future::poll_fn(|cx| match future.as_mut().poll(cx) {
        Poll::Pending => Poll::Ready(()),
        Poll::Ready(result) => {
            panic!("operation completed before old execution cleanup was released: {result:?}")
        }
    })
    .await;
}

async fn settled(rx: &mut broadcast::Receiver<(String, Value)>, sid: &str) -> Vec<Value> {
    tokio::time::timeout(LIMIT, async {
        let mut events = Vec::new();
        loop {
            let (event_sid, event) = rx.recv().await.unwrap();
            if event_sid != sid {
                continue;
            }
            let done = event["type"] == "agent_settled";
            events.push(event);
            if done {
                return events;
            }
        }
    })
    .await
    .unwrap()
}

fn assert_cancelled_already_published(rx: &mut broadcast::Receiver<(String, Value)>, sid: &str) {
    loop {
        let (event_sid, event) = rx
            .try_recv()
            .expect("stop returned before terminal event publication");
        if event_sid == sid && event["type"] == "agent_settled" {
            assert_eq!(event["status"], "cancelled");
            assert!(event["turnId"].as_u64().is_some());
            return;
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn steer_waits_for_cleanup_and_starts_exactly_one_replacement() {
    let _lock = ENV_LOCK.lock().await;
    let fixture = Fixture::new().await;
    let gate = fixture.blocked_turn().await;
    let mut rx = fixture.supervisor.subscribe_events();
    let command = json!({"type":"steer","message":"NEW_TURN"});
    let steer = fixture.supervisor.send_rpc(&fixture.sid, &command);
    tokio::pin!(steer);
    assert_pending(steer.as_mut()).await;
    assert!(fixture
        .supervisor
        .engine
        .cancellation_token(&fixture.sid)
        .await
        .unwrap()
        .is_cancelled());
    assert_eq!(
        fixture.requests.load(std::sync::atomic::Ordering::SeqCst),
        1
    );
    assert!(fixture.supervisor.engine.is_running(&fixture.sid).await);
    gate.release().await;
    tokio::time::timeout(LIMIT, steer).await.unwrap().unwrap();
    let old = settled(&mut rx, &fixture.sid).await;
    let new = settled(&mut rx, &fixture.sid).await;
    assert_eq!(old.last().unwrap()["status"], "cancelled");
    assert_eq!(new.last().unwrap()["status"], "succeeded");
    let old_id = old.last().unwrap()["turnId"].as_u64().unwrap();
    let new_id = new.last().unwrap()["turnId"].as_u64().unwrap();
    assert_ne!(old_id, new_id);
    assert!(
        old.iter().all(|event| event["turnId"] == old_id),
        "replacement events preceded old settled: {old:?}"
    );
    assert_eq!(
        new.iter()
            .filter(|event| event["type"] == "agent_start")
            .count(),
        1
    );
    assert_eq!(
        fixture.requests.load(std::sync::atomic::Ordering::SeqCst),
        2
    );
    fixture
        .supervisor
        .engine
        .abort_and_wait(&fixture.sid)
        .await
        .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stop_waits_for_cleanup_then_immediate_prompt_succeeds() {
    let _lock = ENV_LOCK.lock().await;
    let fixture = Fixture::new().await;
    let gate = fixture.blocked_turn().await;
    let mut rx = fixture.supervisor.subscribe_events();
    let stop = fixture.supervisor.stop_session(&fixture.sid);
    tokio::pin!(stop);
    assert_pending(stop.as_mut()).await;
    assert!(
        fixture
            .supervisor
            .get_session(&fixture.sid)
            .await
            .unwrap()
            .running
    );
    gate.release().await;
    tokio::time::timeout(LIMIT, stop).await.unwrap().unwrap();
    assert!(!fixture.supervisor.engine.is_running(&fixture.sid).await);
    assert_cancelled_already_published(&mut rx, &fixture.sid);
    fixture.prompt().await;
    assert_eq!(
        settled(&mut rx, &fixture.sid).await.last().unwrap()["status"],
        "succeeded"
    );
    fixture
        .supervisor
        .engine
        .abort_and_wait(&fixture.sid)
        .await
        .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn abort_rpc_waits_for_cleanup_before_reporting_success() {
    let _lock = ENV_LOCK.lock().await;
    let fixture = Fixture::new().await;
    let gate = fixture.blocked_turn().await;
    let mut rx = fixture.supervisor.subscribe_events();
    let command = json!({"type":"abort"});
    let abort = fixture.supervisor.send_rpc(&fixture.sid, &command);
    tokio::pin!(abort);
    assert_pending(abort.as_mut()).await;
    assert!(fixture.supervisor.engine.is_running(&fixture.sid).await);
    gate.release().await;
    tokio::time::timeout(LIMIT, abort).await.unwrap().unwrap();
    assert_cancelled_already_published(&mut rx, &fixture.sid);
    fixture.prompt().await;
    assert_eq!(
        settled(&mut rx, &fixture.sid).await.last().unwrap()["status"],
        "succeeded"
    );
    fixture
        .supervisor
        .engine
        .abort_and_wait(&fixture.sid)
        .await
        .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn workspace_waits_for_cleanup_before_change_and_new_prompt() {
    let _lock = ENV_LOCK.lock().await;
    let fixture = Fixture::new().await;
    let gate = fixture.blocked_turn().await;
    let next = fixture.work.join("next");
    std::fs::create_dir_all(&next).unwrap();
    let update = fixture
        .supervisor
        .update_session_workspace(&fixture.sid, next.to_string_lossy().into());
    tokio::pin!(update);
    assert_pending(update.as_mut()).await;
    assert_eq!(
        fixture
            .supervisor
            .get_session(&fixture.sid)
            .await
            .unwrap()
            .cwd,
        fixture.work.to_string_lossy()
    );
    assert!(fixture.supervisor.engine.is_running(&fixture.sid).await);
    gate.release().await;
    tokio::time::timeout(LIMIT, update).await.unwrap().unwrap();
    assert!(!fixture.supervisor.engine.is_running(&fixture.sid).await);
    assert_eq!(
        fixture
            .supervisor
            .get_session(&fixture.sid)
            .await
            .unwrap()
            .cwd,
        next.to_string_lossy()
    );
    let mut rx = fixture.supervisor.subscribe_events();
    fixture.prompt().await;
    assert_eq!(
        settled(&mut rx, &fixture.sid).await.last().unwrap()["status"],
        "succeeded"
    );
    fixture
        .supervisor
        .engine
        .abort_and_wait(&fixture.sid)
        .await
        .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cleanup_timeout_preserves_active_turn_and_workspace_and_allows_retry() {
    let _lock = ENV_LOCK.lock().await;
    let fixture = Fixture::new().await;
    let gate = fixture.blocked_turn().await;
    let mut rx = fixture.supervisor.subscribe_events();
    let next = fixture.work.join("next");
    std::fs::create_dir_all(&next).unwrap();
    let steer_command = json!({"type":"steer","message":"NEW_TURN"});
    let abort_command = json!({"type":"abort"});
    let results = tokio::time::timeout(Duration::from_secs(12), async {
        tokio::join!(
            fixture.supervisor.stop_session(&fixture.sid),
            fixture
                .supervisor
                .update_session_workspace(&fixture.sid, next.to_string_lossy().into()),
            fixture.supervisor.delete_session(&fixture.sid),
            fixture.supervisor.send_rpc(&fixture.sid, &steer_command),
            fixture.supervisor.send_rpc(&fixture.sid, &abort_command),
        )
    })
    .await
    .unwrap();
    for result in [
        results.0,
        results.1,
        results.2,
        results.3.map(|_| ()),
        results.4.map(|_| ()),
    ] {
        assert!(result
            .unwrap_err()
            .to_string()
            .contains("previous turn did not stop"));
    }
    assert!(fixture.supervisor.engine.is_running(&fixture.sid).await);
    assert_eq!(
        fixture
            .supervisor
            .get_session(&fixture.sid)
            .await
            .unwrap()
            .cwd,
        fixture.work.to_string_lossy()
    );
    assert_eq!(
        fixture.requests.load(std::sync::atomic::Ordering::SeqCst),
        1
    );
    gate.release().await;
    assert_eq!(
        settled(&mut rx, &fixture.sid).await.last().unwrap()["status"],
        "cancelled"
    );
    fixture
        .supervisor
        .update_session_workspace(&fixture.sid, next.to_string_lossy().into())
        .await
        .unwrap();
    fixture.prompt().await;
    assert_eq!(
        settled(&mut rx, &fixture.sid).await.last().unwrap()["status"],
        "succeeded"
    );
    fixture
        .supervisor
        .engine
        .abort_and_wait(&fixture.sid)
        .await
        .unwrap();
}
