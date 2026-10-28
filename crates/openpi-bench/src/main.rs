//! `openpi-bench` — three-backend benchmark and smoke suite.
//!
//! ```sh
//! cargo run -p openpi-bench -- smoke        # correctness: does each backend answer, use tools, stay in budget
//! cargo run -p openpi-bench -- bench        # performance: wall time, tool calls, model rounds, tokens
//! cargo run -p openpi-bench -- all          # both
//! ```
//!
//! All three backends run through the same entry point and the same model, so
//! the numbers describe the backends themselves.

mod harness;
mod scenarios;

use std::time::Duration;

use anyhow::Result;

use harness::{run_turn, to_json, verdict};
use scenarios::{scenarios, BACKENDS};

const DEFAULT_TIMEOUT_SECS: u64 = 180;

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "warn".into()),
        )
        .with_writer(std::io::stderr)
        .init();

    let mut args = std::env::args().skip(1);
    let command = args.next().unwrap_or_else(|| "all".to_string());
    let timeout = Duration::from_secs(
        args.next()
            .and_then(|v| v.parse().ok())
            .unwrap_or(DEFAULT_TIMEOUT_SECS),
    );
    let cwd = std::env::current_dir()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| ".".to_string());

    harness::pin_bundled_backends();

    match command.as_str() {
        "smoke" => {
            let rows = run_matrix(&cwd, timeout).await?;
            report_smoke(&rows);
            Ok(())
        }
        "bench" => {
            let rows = run_matrix(&cwd, timeout).await?;
            report_bench(&rows);
            Ok(())
        }
        "all" => {
            // One matrix, two views. Running the matrix twice would double the
            // model spend for the same numbers.
            let rows = run_matrix(&cwd, timeout).await?;
            report_smoke(&rows);
            report_bench(&rows);
            Ok(())
        }
        other => {
            eprintln!("unknown command {other:?} (use smoke | bench | all)");
            std::process::exit(2);
        }
    }
}

/// One measured cell of the matrix.
struct Row {
    backend: String,
    scenario: String,
    metrics: Option<harness::Metrics>,
    error: Option<String>,
}

/// Runs every (backend, scenario) pair exactly once.
async fn run_matrix(cwd: &str, timeout: Duration) -> Result<Vec<Row>> {
    let mut rows = Vec::new();
    for backend in BACKENDS {
        for scenario in scenarios() {
            if !selected(backend, scenario.name) {
                continue;
            }
            print!("{:<7} {:<14} ", backend, scenario.name);
            let _ = std::io::stdout().flush();
            let t0 = std::time::Instant::now();
            match run_turn(backend, &scenario, cwd, timeout).await {
                Ok(m) => {
                    println!(
                        "{:>7}ms  工具{:<3} 往返{:<3} in {:>7}  out {:>6}  缓存 {:>7}",
                        m.wall_ms,
                        m.tool_calls,
                        m.model_rounds,
                        m.input_tokens,
                        m.output_tokens,
                        m.cached_tokens
                    );
                    rows.push(Row {
                        backend: backend.to_string(),
                        scenario: scenario.name.to_string(),
                        metrics: Some(m),
                        error: None,
                    });
                }
                Err(err) => {
                    println!("ERROR — {err}  ({:?})", t0.elapsed());
                    rows.push(Row {
                        backend: backend.to_string(),
                        scenario: scenario.name.to_string(),
                        metrics: None,
                        error: Some(err.to_string()),
                    });
                }
            }
        }
    }
    Ok(rows)
}

/// Correctness report: every backend must answer every scenario, use the
/// tools it is supposed to use, and stay inside its tool budget.
fn report_smoke(rows: &[Row]) {
    println!("# 三底座冒烟测试\n");
    let mut failures = 0usize;
    let mut checked = 0usize;
    for row in rows {
        match &row.metrics {
            None => {
                failures += 1;
                checked += 1;
                println!(
                    "{:<7} {:<14} FAIL — {}",
                    row.backend,
                    row.scenario,
                    row.error.as_deref().unwrap_or("unknown error")
                );
            }
            Some(m) => {
                let scenario = scenarios()
                    .into_iter()
                    .find(|s| s.name == row.scenario)
                    .expect("scenario exists");
                let (ok, note) = verdict(m, &scenario);
                if !ok {
                    failures += 1;
                }
                checked += 1;
                println!(
                    "{:<7} {:<14} {}  {:>6}ms  工具{} 往返{}  {}",
                    row.backend,
                    row.scenario,
                    if ok { "PASS" } else { "FAIL" },
                    m.wall_ms,
                    m.tool_calls,
                    m.model_rounds,
                    note
                );
            }
        }
    }
    println!("\n## 冒烟结论\n");
    if failures == 0 {
        println!("✅ 全部通过（{checked} 组）");
    } else {
        println!("❌ {failures} / {checked} 组失败");
    }
}

/// Performance report: the same matrix, reported as numbers.
fn report_bench(rows: &[Row]) {
    println!("\n# 三底座基准\n");
    let measured: Vec<&harness::Metrics> = rows.iter().filter_map(|r| r.metrics.as_ref()).collect();
    println!("| 底座 | 场景 | 墙钟 ms | 工具 | 往返 | 新输入 tok | 缓存 tok | 总输入 tok | 缓存率 | 输出 tok |");
    println!("|---|---|---|---|---|---|---|---|---|---|");
    for m in &measured {
        println!(
            "| {} | {} | {} | {} | {} | {} | {} | {} | {:.0}% | {} |",
            m.backend,
            m.scenario,
            m.wall_ms,
            m.tool_calls,
            m.model_rounds,
            m.fresh_input_tokens(),
            m.cached_tokens,
            m.total_input_tokens(),
            m.cache_rate(),
            m.output_tokens
        );
    }

    println!("\n| 底座 | 场景数 | 总墙钟 ms | 总工具 | 总往返 | 新输入 tok | 总缓存 tok | 总输入 tok | 缓存率 |");
    println!("|---|---|---|---|---|---|---|---|---|");
    for backend in BACKENDS {
        let set: Vec<_> = measured.iter().filter(|m| m.backend == backend).collect();
        if set.is_empty() {
            continue;
        }
        let wall: u128 = set.iter().map(|m| m.wall_ms).sum();
        let tools: usize = set.iter().map(|m| m.tool_calls).sum();
        let rounds: usize = set.iter().map(|m| m.model_rounds).sum();
        let input: u64 = set.iter().map(|m| m.input_tokens).sum();
        let cached: u64 = set.iter().map(|m| m.cached_tokens).sum();
        let total_input: u64 = set.iter().map(|m| m.total_input_tokens()).sum();
        // The journal's `input` already EXCLUDES the cached portion, so the
        // denominator is input + cached. Dividing by `input` alone yields
        // nonsense (codex showed 222% — the cache was larger than the fresh
        // input, which is perfectly normal).
        let total = input + cached;
        let rate = if total == 0 {
            0.0
        } else {
            cached as f64 * 100.0 / total as f64
        };
        println!(
            "| {backend} | {} | {wall} | {tools} | {rounds} | {input} | {cached} | {total_input} | {rate:.0}% |",
            set.len()
        );
    }

    if let Ok(path) = std::env::var("OPENPI_BENCH_JSON") {
        let payload: Vec<_> = measured.iter().map(|m| to_json(m)).collect();
        if let Err(err) = std::fs::write(&path, serde_json::to_string_pretty(&payload).unwrap_or_default()) {
            eprintln!("could not write {path}: {err}");
        } else {
            println!("\nJSON: {path}");
        }
    }
}

use std::io::Write;

/// Optional filter: `OPENPI_BENCH_ONLY="codex/status_lookup"` (or just
/// `"codex"`) — handy when iterating on a single cell of the matrix.
fn selected(backend: &str, scenario: &str) -> bool {
    let Ok(spec) = std::env::var("OPENPI_BENCH_ONLY") else {
        return true;
    };
    if spec.trim().is_empty() {
        return true;
    }
    if spec.contains('/') {
        let mut it = spec.splitn(2, '/');
        let b = it.next().unwrap_or("").trim();
        let s = it.next().unwrap_or("").trim();
        (b.is_empty() || b == backend) && (s.is_empty() || s == scenario)
    } else {
        spec.trim() == backend
    }
}
