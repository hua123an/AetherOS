//! Benchmark + smoke scenarios shared by the three backends.
//!
//! Every scenario is a plain prompt: the same prompt is handed to `native`,
//! `pi` and `codex` through the **same** entry point
//! (`AgentLoop::run_turn`), so the numbers compare the backends, not the
//! plumbing around them.

/// What a scenario expects from the tool layer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToolExpect {
    /// The answer must be produced without touching the workspace. A backend
    /// that starts reading source code here is doing archaeology — that is the
    /// regression this scenario exists to catch.
    ///
    /// Kept even though no scenario uses it right now: it names the strictest
    /// expectation, and dropping it would make the enum silently lose a case.
    #[allow(dead_code)]
    None,
    /// At least this many tool calls must happen (the scenario cannot be
    /// answered without them).
    AtLeast(usize),
    /// A soft ceiling: more than this means the backend over-explored.
    AtMost(usize),
}

#[derive(Debug, Clone)]
pub struct Scenario {
    pub name: &'static str,
    /// Human-readable label for reports. Kept alongside `name` so a report can
    /// show Chinese titles without parsing the prompt.
    #[allow(dead_code)]
    pub title: &'static str,
    pub prompt: &'static str,
    pub expect: ToolExpect,
    /// How the answer must look for the scenario to count as passed.
    pub must_contain: &'static [&'static str],
    /// A file that must exist (and contain the answer's marker) once the turn
    /// ends. Result-shaped assertions beat counting tool calls: one `bash`
    /// call can write *and* read back, so "2 tools" is a wish, not a contract.
    pub expect_file: Option<&'static str>,
    /// How many turns to run **in the same session**. The reported metrics come
    /// from the last turn. Two turns in one session is how the prompt cache is
    /// measured: the second turn's input repeats the first turn's prefix.
    pub runs: usize,
}

/// The scenario set. Three shapes, because three failure modes need catching:
///
/// * `status_lookup` — a question the runtime already answered. A backend that
///   explores here is the "62 tool calls for one question" bug.
/// * `code_lookup` — needs the workspace, but only a little of it.
/// * `tool_exec` — needs to actually run something (write + read back).
pub fn scenarios() -> Vec<Scenario> {
    vec![
        Scenario {
            name: "status_lookup",
            title: "状态查询（不该翻代码）",
            prompt: "当前这一轮用的是哪个执行底座？模型名是什么？直接回答，不用查代码。",
            expect: ToolExpect::AtMost(3),
            must_contain: &[],
            expect_file: None,
            runs: 1,
        },
        Scenario {
            name: "code_lookup",
            title: "代码定位（少量工具）",
            prompt: "crates/openpi-engine/src/backend/mod.rs 里的 TurnRequest 结构体有哪些字段？读一下这个文件回答。",
            expect: ToolExpect::AtLeast(1),
            must_contain: &["prompt"],
            expect_file: None,
            runs: 1,
        },
        Scenario {
            name: "tool_exec",
            title: "工具执行（写文件，读回内容）",
            prompt: "在 /tmp 下创建文件 openpi-bench-marker.txt，内容写 hello bench，然后读回来确认内容。",
            // The model may do this in one bash call (write && cat) or in two
            // (write, then read). Assert the *result*, not the tool count.
            expect: ToolExpect::AtLeast(1),
            must_contain: &[],
            expect_file: Some("/tmp/openpi-bench-marker.txt"),
            runs: 1,
        },
        Scenario {
            name: "cache_warm",
            title: "缓存连续性（同 session 两轮，量 prompt cache）",
            prompt: "用一句话说明这个仓库是做什么的，不要读代码。",
            expect: ToolExpect::AtMost(3),
            must_contain: &[],
            expect_file: None,
            runs: 2,
        },
    ]
}

/// The three backends under test, in report order.
pub const BACKENDS: [&str; 3] = ["native", "pi", "codex"];
