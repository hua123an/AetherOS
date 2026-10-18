//! Black-box coverage for the real daemon and real Agent loop.
//! This test deliberately uses only Tokio TCP for the loopback OpenAI-compatible
//! provider and `openpi_transport::LocalStream` for daemon IPC, so it is usable
//! by native Windows CI once the transport backend is selected there.

mod common;

use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
};

const TIMEOUT: Duration = Duration::from_secs(25);

fn daemon_path() -> PathBuf {
    option_env!("CARGO_BIN_EXE_openpi-daemon")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            std::env::current_exe()
                .expect("test executable")
                .parent()
                .and_then(Path::parent)
                .expect("target profile directory")
                .join(format!("openpi-daemon{}", std::env::consts::EXE_SUFFIX))
        })
}

struct Provider {
    task: tokio::task::JoinHandle<()>,
    url: String,
}

impl Provider {
    async fn start() -> Self {
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("provider bind");
        let port = listener.local_addr().unwrap().port();
        let task = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let _ = serve_provider(stream).await;
                });
            }
        });
        Self {
            task,
            url: format!("http://127.0.0.1:{port}/v1"),
        }
    }
}

impl Drop for Provider {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn serve_provider(mut stream: TcpStream) -> std::io::Result<()> {
    let mut head = Vec::new();
    loop {
        let mut b = [0u8; 1];
        stream.read_exact(&mut b).await?;
        head.push(b[0]);
        if head.ends_with(b"\r\n\r\n") {
            break;
        }
        if head.len() > 64 * 1024 {
            return Ok(());
        }
    }
    let headers = String::from_utf8_lossy(&head);
    let length = headers
        .lines()
        .find_map(|line| {
            line.to_ascii_lowercase()
                .strip_prefix("content-length:")?
                .trim()
                .parse::<usize>()
                .ok()
        })
        .unwrap_or(0);
    let mut body = vec![0; length];
    stream.read_exact(&mut body).await?;
    let request: Value = serde_json::from_slice(&body).unwrap_or_default();
    let messages = request["messages"].as_array().expect("provider messages");
    let latest_user = messages
        .iter()
        .rposition(|m| m["role"] == "user")
        .expect("user message");
    let text = messages[latest_user]["content"]
        .as_str()
        .unwrap_or_default();
    let case = text
        .rsplit("BB_CASE:")
        .next()
        .and_then(|s| s.split_whitespace().next())
        .unwrap_or("PLAIN");
    let has_tool_result = messages[latest_user + 1..]
        .iter()
        .any(|m| m["role"] == "tool");
    let error = case == "HTTP_ERROR" && !has_tool_result;
    if error {
        stream.write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 22\r\nConnection: close\r\n\r\n{\"error\":\"test failure\"}").await?;
        return Ok(());
    }
    let path = format!("fixture-{case}.txt");
    let args = json!({"path": path, "content": "blackbox-write"}).to_string();
    let (chunks, finish) = match case {
        "WRITE" if !has_tool_result => (
            vec![
                json!({"tool_calls":[{"index":0,"id":"call-write","type":"function","function":{"name":"write","arguments":args}}]}),
            ],
            "tool_calls",
        ),
        "MISSING_ID" if !has_tool_result => (
            vec![
                json!({"tool_calls":[{"index":0,"type":"function","function":{"name":"write","arguments":args}}]}),
            ],
            "tool_calls",
        ),
        "DUPLICATE_ID" if !has_tool_result => (
            vec![
                json!({"tool_calls":[{"index":0,"id":"call-dup","type":"function","function":{"name":"write","arguments":args}}]}),
                json!({"tool_calls":[{"index":1,"id":"call-dup","type":"function","function":{"name":"write","arguments":args}}]}),
            ],
            "tool_calls",
        ),
        "INCOMPLETE" if !has_tool_result => {
            let obj = json!({"tool_calls":[{"index":0,"id":"call-incomplete","type":"function","function":{"name":"write","arguments":args}}]});
            (vec![obj], "")
        }
        _ => (
            vec![json!({"content":"deterministic provider recovery"})],
            "stop",
        ),
    };
    let mut response = Vec::new();
    response.extend_from_slice(
        b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n",
    );
    for chunk in chunks {
        let obj = json!({"id":"bb","object":"chat.completion.chunk","choices":[{"index":0,"delta":chunk,"finish_reason":Value::Null}]});
        response.extend_from_slice(format!("data: {}\n\n", obj).as_bytes());
    }
    if !finish.is_empty() {
        let obj = json!({"id":"bb","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":finish}]});
        response.extend_from_slice(format!("data: {}\n\n", obj).as_bytes());
        response.extend_from_slice(b"data: [DONE]\n\n");
    }
    stream.write_all(&response).await
}

struct Client {
    reader: BufReader<openpi_transport::LocalReadHalf>,
    writer: openpi_transport::LocalWriteHalf,
    next: u32,
    events: Vec<Value>,
}

impl Client {
    async fn connect(endpoint: &str) -> Self {
        let stream = common::connect(endpoint).await;
        let (r, w) = stream.into_split();
        Self {
            reader: BufReader::new(r),
            writer: w,
            next: 0,
            events: Vec::new(),
        }
    }
    async fn rpc(&mut self, typ: &str, extra: Value) -> Value {
        self.next += 1;
        let id = format!("bb-{}", self.next);
        let mut req = json!({"type":typ,"id":id});
        if let (Some(dst), Some(src)) = (req.as_object_mut(), extra.as_object()) {
            dst.extend(src.iter().map(|(k, v)| (k.clone(), v.clone())));
        }
        self.writer
            .write_all(format!("{}\n", req).as_bytes())
            .await
            .unwrap();
        self.writer.flush().await.unwrap();
        loop {
            let mut line = String::new();
            self.reader.read_line(&mut line).await.unwrap();
            assert!(!line.is_empty(), "daemon IPC disconnected");
            let value: Value = serde_json::from_str(&line).unwrap();
            if value["type"] == "event" {
                self.events.push(value);
                continue;
            }
            if value["id"] == id {
                return value;
            }
        }
    }
    async fn turn(&mut self, sid: &str, case: &str) -> Vec<Value> {
        self.rpc("subscribe", json!({"sessionId":sid})).await;
        let start = self.events.len();
        let response = self.rpc("rpc", json!({"sessionId":sid,"command":{"type":"prompt","message":format!("BB_CASE:{case}")}})).await;
        assert_eq!(response["ok"], true, "prompt RPC failed: {response}");
        tokio::time::timeout(TIMEOUT, async {
            loop {
                if self.events[start..]
                    .iter()
                    .any(|e| e["event"]["type"] == "agent_settled")
                {
                    break;
                }
                let mut line = String::new();
                self.reader.read_line(&mut line).await.unwrap();
                assert!(!line.is_empty(), "EOF waiting for agent terminal event");
                let value: Value = serde_json::from_str(&line).unwrap();
                if value["type"] == "event" {
                    self.events.push(value);
                }
            }
        })
        .await
        .expect("agent turn timeout");
        self.events[start..]
            .iter()
            .filter(|e| e["sessionId"] == sid)
            .map(|e| e["event"].clone())
            .collect()
    }
}

async fn create_session(client: &mut Client, cwd: &Path) -> String {
    let r = client
        .rpc(
            "create_session",
            json!({"cwd":cwd,"model":"bb/bb-model","inMemory":true,"name":"transport-blackbox"}),
        )
        .await;
    assert_eq!(r["ok"], true, "create_session failed: {r}");
    r["data"]["sessionId"].as_str().unwrap().to_owned()
}

#[tokio::test]
async fn real_daemon_agent_transport_blackbox() {
    tokio::time::timeout(Duration::from_secs(120), async {
        let root = std::env::temp_dir().join(format!("opi-agent-bb-{}", uuid::Uuid::new_v4().simple()));
        let state = root.join("state"); let work = root.join("work"); let home = root.join("home");
        std::fs::create_dir_all(state.join("agent")).unwrap(); std::fs::create_dir_all(&work).unwrap(); std::fs::create_dir_all(&home).unwrap();
        let provider = Provider::start().await;
        std::fs::write(state.join("agent/models.json"), serde_json::to_vec_pretty(&json!({"providers":{"bb":{"baseUrl":provider.url,"apiKey":"local-test-only","promptCache":"off","models":[{"id":"bb-model","contextWindow":16000,"maxTokens":2000}]}}})).unwrap()).unwrap();
        std::fs::write(state.join("agent/settings.json"), br#"{"defaultProvider":"bb","defaultModel":"bb-model","maxSteps":5}"#).unwrap();
        let endpoint = common::endpoint("agent-bb");
        let mut child = tokio::process::Command::new(daemon_path()).env("OPENPI_DIR", &state).env("HOME", &home).env("USERPROFILE", &home).env("OPENPI_SOCKET_PATH", &endpoint).env("OPENPI_DB_PATH", state.join("daemon.db")).env("RUST_LOG", "error").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::inherit()).kill_on_drop(true).spawn().expect("spawn real openpi-daemon");
        let mut client = Client::connect(&endpoint).await;
        let sid = create_session(&mut client, &work).await;

        let events = client.turn(&sid, "WRITE").await;
        assert_eq!(events.iter().filter(|e| e["type"] == "agent_settled").count(), 1);
        assert!(events.iter().any(|e| e["type"] == "tool_execution_end" && e["isError"] != true), "valid write tool did not report success: {events:?}");
        assert!(work.join("fixture-WRITE.txt").exists(), "valid write tool did not execute");

        for case in ["MISSING_ID", "DUPLICATE_ID", "INCOMPLETE"] {
            let events = client.turn(&sid, case).await;
            assert!(!work.join(format!("fixture-{case}.txt")).exists(), "malformed tool caused side effect: {case}");
            assert_eq!(events.iter().filter(|e| e["type"] == "agent_settled").count(), 1, "expected one terminal for {case}: {events:?}");
            assert!(events.iter().any(|e| e["type"] == "error" || e["type"] == "stream_error" || e["isError"] == true || e["status"] == "failed" || e.get("error").is_some()), "malformed {case} lacked failure event");
        }

        let error_events = client.turn(&sid, "HTTP_ERROR").await;
        assert!(error_events.iter().any(|e| e["type"] == "error" || e["type"] == "stream_error" || e["status"] == "failed" || e.get("error").is_some()), "HTTP error did not fail turn: {error_events:?}");
        let recovered = client.turn(&sid, "PLAIN").await;
        assert!(serde_json::to_string(&recovered).unwrap().contains("deterministic provider recovery"), "same-session recovery produced no normal response: {recovered:?}");

        let _ = client.rpc("shutdown", json!({})).await;
        let status = tokio::time::timeout(Duration::from_secs(10), child.wait()).await.expect("daemon shutdown timeout").unwrap();
        assert!(status.success(), "daemon exited unsuccessfully: {status}");
        drop(provider);
        let _ = std::fs::remove_dir_all(root);
    }).await.expect("black-box test timeout");
}
