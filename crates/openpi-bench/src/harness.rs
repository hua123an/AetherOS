//! The measurement harness: one turn, one backend, one set of numbers.
//!
//! All three backends are driven through the **same** entry point
//! (`AgentLoop::run_turn`), so the comparison is apples-to-apples: same
//! model config, same policy, same journal, same event stream.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use openpi_engine::session_journal::SessionJournal;
use openpi_engine::{AgentLoop, EngineConfig, ToolRegistry};
use openpi_jev::JevCoordinator;
use openpi_memory::CodebaseMemoryManager;
use serde_json::{json, Value};
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;

use crate::scenarios::{Scenario, ToolExpect};

/// One measured turn.
#[derive(Debug, Clone, Default)]
pub struct Metrics {
    pub backend: String,
    pub scenario: String,
    pub wall_ms: u128,
    /// Tool executions observed on the event stream.
    pub tool_calls: usize,
    /// Assistant messages in the journal (= model round trips for this turn).
    pub model_rounds: usize,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_tokens: u64,
    pub answer_chars: usize,
    /// The turn degraded to another backend (routing chain kicked in).
    pub fell_back: bool,
    pub answer: String,
}

impl Metrics {
    /// Tokens that had to be prefilled fresh (the journal's `input` already
    /// excludes the cached portion, so the *total* input is input + cached).
    pub fn fresh_input_tokens(&self) -> u64 {
        self.input_tokens
    }

    /// Total input the model saw, cached portion included.
    pub fn total_input_tokens(&self) -> u64 {
        self.input_tokens + self.cached_tokens
    }

    /// Share of the input that the prompt cache served.
    pub fn cache_rate(&self) -> f64 {
        let total = self.total_input_tokens();
        if total == 0 {
            0.0
        } else {
            self.cached_tokens as f64 * 100.0 / total as f64
        }
    }
}

/// Points the backend binaries at the installed app bundle when it exists.
///
/// `BackendPaths::resolve()` falls back to `$PATH`, and the `codex` on a
/// developer PATH is frequently the upstream 0.160 release build — whose
/// `app-server --listen` speaks a different protocol. The bundle copy is the
/// one the engine is actually tested against, so prefer it.
pub fn pin_bundled_backends() {
    let bundle = std::path::Path::new("/Applications/OpenPI.app/Contents/Resources/openpi/bin");
    let pi = bundle.join("pi/pi");
    let codex = bundle.join("codex");
    if pi.is_file() && std::env::var("OPENPI_PI_BIN").is_err() {
        std::env::set_var("OPENPI_PI_BIN", &pi);
    }
    if codex.is_file() && std::env::var("OPENPI_CODEX_BIN").is_err() {
        std::env::set_var("OPENPI_CODEX_BIN", &codex);
    }
}

/// Runs one scenario on one backend and returns the measurements.
///
/// A scenario may ask for several turns **in the same session** (`runs`): the
/// reported numbers come from the last turn, which is how the prompt cache is
/// measured — the second turn's input repeats the first turn's prefix.
pub async fn run_turn(
    backend: &str,
    scenario: &Scenario,
    cwd: &str,
    timeout: Duration,
) -> Result<Metrics> {
    // The engine resolves the backend from the environment first, so this is
    // the switch that makes all three backends comparable.
    std::env::set_var("OPENPI_BACKEND", backend);

    let config = EngineConfig::load().context("loading engine config (models.json)")?;
    let registry = ToolRegistry::new(
        Arc::new(JevCoordinator::new()),
        Arc::new(CodebaseMemoryManager::new()),
    );
    // One runtime for the whole scenario: a real session keeps its backend
    // process alive across turns, and the cache measurement needs that.
    let runtime = Arc::new(openpi_engine::backend::BackendRuntime::new());

    let session_id = format!(
        "bench-{backend}-{}-{}",
        scenario.name,
        uuid_like()
    );

    let mut last: Option<Metrics> = None;
    for round in 0..scenario.runs.max(1) {
        let metrics = run_one_round(
            backend,
            scenario,
            cwd,
            timeout,
            &session_id,
            config.clone(),
            registry.clone(),
            runtime.clone(),
            round,
        )
        .await?;
        last = Some(metrics);
    }
    last.context("scenario ran no rounds")
}

/// One turn inside a scenario.
#[allow(clippy::too_many_arguments)]
async fn run_one_round(
    backend: &str,
    scenario: &Scenario,
    cwd: &str,
    timeout: Duration,
    session_id: &str,
    config: EngineConfig,
    registry: ToolRegistry,
    runtime: Arc<openpi_engine::backend::BackendRuntime>,
    round: usize,
) -> Result<Metrics> {
    let (tx, mut rx) = broadcast::channel::<(String, Value)>(4096);

    let tool_calls = Arc::new(AtomicUsize::new(0));
    let fell_back = Arc::new(AtomicUsize::new(0));

    // Collect events while the turn runs.
    let collector = {
        let tool_calls = tool_calls.clone();
        let fell_back = fell_back.clone();
        tokio::spawn(async move {
            while let Ok((_sid, event)) = rx.recv().await {
                let kind = event.get("type").and_then(Value::as_str).unwrap_or("");
                match kind {
                    "tool_execution_start" => {
                        tool_calls.fetch_add(1, Ordering::SeqCst);
                    }
                    "backend_fallback" => {
                        fell_back.fetch_add(1, Ordering::SeqCst);
                    }
                    _ => {}
                }
            }
        })
    };

    let agent = AgentLoop::with_runtime(config, registry, tx, runtime);
    let cancel = CancellationToken::new();

    let started = Instant::now();
    let outcome = tokio::time::timeout(
        timeout,
        // Benchmarks drive the native loop with text scenarios only, so no
        // images: `run_turn` takes them as a slice (D1b).
        agent.run_turn(session_id, scenario.prompt, &[], cwd, None, cancel),
    )
    .await
    .map_err(|_| anyhow::anyhow!("timeout after {}s", timeout.as_secs()))?;
    let wall_ms = started.elapsed().as_millis();

    // Give the collector a moment to drain the tail of the stream.
    tokio::time::sleep(Duration::from_millis(120)).await;
    collector.abort();

    outcome.context("agent turn failed")?;

    let journal = SessionJournal::open(session_id);
    let ctx = journal.replay();
    let usage = ctx.usage;
    // The journal is the authority for what was said (all three backends write
    // into it), so the answer text comes from there rather than from whichever
    // event shape a backend happens to use.
    let answer = last_assistant_text(&journal.file_path);
    let _ = round;

    Ok(Metrics {
        backend: backend.to_string(),
        scenario: scenario.name.to_string(),
        wall_ms,
        tool_calls: tool_calls.load(Ordering::SeqCst),
        model_rounds: usage.assistant_messages,
        input_tokens: usage.input_tokens,
        output_tokens: usage.output_tokens,
        cached_tokens: usage.cache_read_tokens,
        answer_chars: answer.len(),
        fell_back: fell_back.load(Ordering::SeqCst) > 0,
        answer,
    })
}

/// The pass/fail verdict for a measured turn.
pub fn verdict(metrics: &Metrics, scenario: &Scenario) -> (bool, String) {
    if metrics.fell_back {
        return (false, "底座降级了（这一轮不是它自己跑的）".to_string());
    }
    if metrics.answer_chars == 0 {
        return (false, "没有产出任何文本".to_string());
    }
    for needle in scenario.must_contain {
        if !metrics.answer.contains(needle) {
            return (false, format!("回答里缺 {needle:?}"));
        }
    }
    // Result-shaped assertion: the side effect must be real, whatever route the
    // backend took to produce it.
    if let Some(path) = scenario.expect_file {
        match std::fs::read_to_string(path) {
            Ok(content) => {
                if !content.contains("hello") {
                    return (false, format!("{path} 内容不对：{content:?}"));
                }
            }
            Err(err) => return (false, format!("{path} 没被创建：{err}")),
        }
    }
    match scenario.expect {
        ToolExpect::None => {
            if metrics.tool_calls == 0 {
                (true, "未使用工具（正确）".to_string())
            } else {
                (
                    false,
                    format!("不该用工具却用了 {} 次", metrics.tool_calls),
                )
            }
        }
        ToolExpect::AtLeast(n) => {
            if metrics.tool_calls >= n {
                (true, format!("工具 {} 次（≥{n}）", metrics.tool_calls))
            } else {
                (
                    false,
                    format!("工具 {} 次，少于要求的 {n}", metrics.tool_calls),
                )
            }
        }
        ToolExpect::AtMost(n) => {
            if metrics.tool_calls <= n {
                (true, format!("工具 {} 次（≤{n}）", metrics.tool_calls))
            } else {
                (
                    false,
                    format!("工具 {} 次，超过上限 {n}（又开始考古了）", metrics.tool_calls),
                )
            }
        }
    }
}

/// The text of the last assistant message in a journal file.
fn last_assistant_text(path: &std::path::Path) -> String {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return String::new();
    };
    let mut text = String::new();
    for line in raw.lines() {
        let Ok(entry) = serde_json::from_str::<Value>(line.trim()) else {
            continue;
        };
        let Some(message) = entry.get("message") else {
            continue;
        };
        if message.get("role").and_then(Value::as_str) != Some("assistant") {
            continue;
        }
        let mut chunk = String::new();
        if let Some(content) = message.get("content").and_then(Value::as_array) {
            for part in content {
                if part.get("type").and_then(Value::as_str) == Some("text") {
                    if let Some(t) = part.get("text").and_then(Value::as_str) {
                        chunk.push_str(t);
                    }
                }
            }
        }
        if !chunk.is_empty() {
            text = chunk;
        }
    }
    text
}

/// A cheap unique suffix for session ids (no uuid dependency in this crate).
fn uuid_like() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{nanos:x}")
}

/// Machine-readable record for a measured turn.
pub fn to_json(m: &Metrics) -> Value {
    json!({
        "backend": m.backend,
        "scenario": m.scenario,
        "wall_ms": m.wall_ms,
        "tool_calls": m.tool_calls,
        "model_rounds": m.model_rounds,
        "input_tokens": m.input_tokens,
        "output_tokens": m.output_tokens,
        "cached_tokens": m.cached_tokens,
        "fresh_input_tokens": m.fresh_input_tokens(),
        "answer_chars": m.answer_chars,
        "fell_back": m.fell_back,
    })
}
