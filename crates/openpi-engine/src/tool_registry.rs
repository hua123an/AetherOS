use anyhow::Result;
use openpi_jev::types::GateVerdict;
use openpi_jev::JevCoordinator;
use openpi_tools::file_ops::FileOps;
use openpi_tools::managed_bash::ManagedBash;
use openpi_tools::search_ops::SearchOps;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio_util::sync::CancellationToken;
use tracing::{info, warn};

use crate::protocol::ToolDefinition;

#[derive(Debug, Clone)]
pub struct ToolExecutionResult {
    pub output: String,
    pub is_error: bool,
}

#[cfg(feature = "test-support")]
struct TestReadGate {
    ready: tokio::sync::oneshot::Sender<()>,
    release: tokio::sync::oneshot::Receiver<()>,
}

#[derive(Clone)]
pub struct ToolRegistry {
    pub jev: Arc<JevCoordinator>,
    pub memory: Arc<openpi_memory::CodebaseMemoryManager>,
    pub read_only: bool,
    #[cfg(feature = "test-support")]
    read_gates: Arc<std::sync::Mutex<std::collections::HashMap<PathBuf, TestReadGate>>>,
}

impl ToolRegistry {
    pub fn new(
        jev: Arc<JevCoordinator>,
        memory: Arc<openpi_memory::CodebaseMemoryManager>,
    ) -> Self {
        Self {
            jev,
            memory,
            read_only: false,
            #[cfg(feature = "test-support")]
            read_gates: Arc::default(),
        }
    }

    #[cfg(feature = "test-support")]
    pub(crate) fn hold_read_for_test(
        &self,
        path: PathBuf,
    ) -> (
        tokio::sync::oneshot::Receiver<()>,
        tokio::sync::oneshot::Sender<()>,
    ) {
        let (ready, wait_ready) = tokio::sync::oneshot::channel();
        let (release, wait_release) = tokio::sync::oneshot::channel();
        assert!(
            self.read_gates
                .lock()
                .unwrap()
                .insert(
                    path,
                    TestReadGate {
                        ready,
                        release: wait_release,
                    }
                )
                .is_none(),
            "duplicate test read gate"
        );
        (wait_ready, release)
    }

    pub fn tool_names(&self) -> Vec<&'static str> {
        vec![
            "read",
            "write",
            "search_replace",
            "edit",
            "grep",
            "find",
            "bash",
            "code_search",
            "repo_map",
            "jev_sentinel_status",
            "save_skill",
            "skill_scan",
        ]
    }

    /// 保持既有的工具名字典序，确保同一工具集的 Prompt Cache 前缀稳定。
    /// 工具集发生变化时允许前缀变化；不要仅为调整展示顺序改变此契约。
    pub fn stable_definitions(&self) -> Vec<ToolDefinition> {
        let mut defs = self.definitions();
        if self.read_only {
            defs.retain(|d| {
                !matches!(
                    d.function.name.as_str(),
                    "bash" | "write" | "edit" | "search_replace" | "save_skill"
                )
            });
        }
        // 保留已发布的字典序，避免哈希表迭代无序或注册顺序变化。
        defs.sort_by(|a, b| a.function.name.cmp(&b.function.name));
        defs
    }

    pub fn definitions(&self) -> Vec<ToolDefinition> {
        vec![
            ToolDefinition::new(
                "read",
                "Read the contents of a file with line numbers. Use offset and limit for large files. Automatically windowed and bounded for maximum speed.",
                json!({
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Path to the file to read (relative or absolute)" },
                        "offset": { "type": "number", "description": "Line number to start reading from (1-indexed)" },
                        "limit": { "type": "number", "description": "Maximum number of lines to read (default 200, max 2000)" }
                    },
                    "required": ["path"]
                }),
            ),
            ToolDefinition::new(
                "write",
                "Write content to a file. Creates the file if it doesn't exist, overwrites if it does. Automatically creates parent directories.",
                json!({
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Path to the file to write (relative or absolute)" },
                        "content": { "type": "string", "description": "Full content to write to the file" }
                    },
                    "required": ["path", "content"]
                }),
            ),
            ToolDefinition::new(
                "search_replace",
                "Surgically replaces exact text in a file. Guaranteed deterministic atomic modification without modifying unrelated lines.",
                json!({
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Path to the target file to modify" },
                        "old_string": { "type": "string", "description": "The exact existing text chunk to find and replace. Must match uniquely." },
                        "new_string": { "type": "string", "description": "The new replacement text." }
                    },
                    "required": ["path", "old_string", "new_string"]
                }),
            ),
            ToolDefinition::new(
                "edit",
                "Edit a file using targeted replacements. Compatible with single edit or multiple targeted edits.",
                json!({
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Path to the file to edit" },
                        "oldText": { "type": "string", "description": "Exact text to find and replace" },
                        "newText": { "type": "string", "description": "Replacement text" },
                        "edits": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "oldText": { "type": "string" },
                                    "newText": { "type": "string" }
                                },
                                "required": ["oldText", "newText"]
                            }
                        }
                    },
                    "required": ["path"]
                }),
            ),
            ToolDefinition::new(
                "grep",
                "Search code files for an exact string or regex pattern. Lightning fast, skips noise and binary folders.",
                json!({
                    "type": "object",
                    "properties": {
                        "query": { "type": "string", "description": "Search string or regular expression" },
                        "path": { "type": "string", "description": "Optional subpath or directory to scope the search (default: current workspace)" },
                        "is_regex": { "type": "boolean", "description": "Whether to treat query as regex (default false)" },
                        "limit": { "type": "number", "description": "Max matching lines to return (default 50)" }
                    },
                    "required": ["query"]
                }),
            ),
            ToolDefinition::new(
                "find",
                "Find files by glob pattern or filename. Bounded depth and automatically skips heavy noise directories (.git, node_modules, target, etc.).",
                json!({
                    "type": "object",
                    "properties": {
                        "pattern": { "type": "string", "description": "File name pattern or glob to find (e.g. '*.rs' or 'Cargo.toml')" },
                        "path": { "type": "string", "description": "Optional root directory to search in (default: current workspace)" },
                        "max_depth": { "type": "number", "description": "Maximum directory traversal depth (default 5)" },
                        "limit": { "type": "number", "description": "Maximum number of files to return (default 50)" }
                    },
                    "required": ["pattern"]
                }),
            ),
            ToolDefinition::new(
                "bash",
                "Execute an OS bash command in the current working directory. Governed by Jev SafetyGate with execution timeouts (default 20s) and stream output caps.",
                json!({
                    "type": "object",
                    "properties": {
                        "command": { "type": "string", "description": "Shell command to execute" },
                        "timeout": { "type": "number", "description": "Timeout in seconds (optional, default 20s)" }
                    },
                    "required": ["command"]
                }),
            ),
            ToolDefinition::new(
                "code_search",
                "Search the codebase using BM25 and semantic index (openpi-memory). Returns relevant code chunks, exact file paths, line ranges, and relevance scores.",
                json!({
                    "type": "object",
                    "properties": {
                        "query": { "type": "string", "description": "The search query (function name, symbol, error message, or feature description)" },
                        "path": { "type": "string", "description": "Optional subpath or directory to scope the search" },
                        "limit": { "type": "number", "description": "Max number of matching code snippets to return (default 5, max 20)" }
                    },
                    "required": ["query"]
                }),
            ),
            ToolDefinition::new(
                "repo_map",
                "Generate a compact architectural map and file outline of the current workspace or subfolder.",
                json!({
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Optional folder path to inspect (defaults to current workspace)" },
                        "depth": { "type": "number", "description": "Exploration directory depth (default 3)" }
                    }
                }),
            ),
            ToolDefinition::new(
                "jev_sentinel_status",
                "Inspect OpenPI Jev System 1 instincts, SafetyGate statistics, LeakHunter redactions, ActKV savings, Proactive Diagnostics, and log compression.",
                json!({
                    "type": "object",
                    "properties": {}
                }),
            ),
            ToolDefinition::new(
                "save_skill",
                "Persist a newly discovered troubleshooting resolution, framework workflow, or engineering SOP as a reusable Skill in the Synthesized Skills Hub (~/.openpi/memories/skills/). This skill will automatically guide future tasks.",
                json!({
                    "type": "object",
                    "properties": {
                        "name": { "type": "string", "description": "Short identifier/slug for the skill (e.g. 'tauri-sqlite-build', 'macports-node22-env')" },
                        "description": { "type": "string", "description": "Clear 1-2 sentence description of when this skill applies and what it solves" },
                        "content": { "type": "string", "description": "Complete SKILL.md Markdown content detailing root cause, anti-patterns, and step-by-step SOP" }
                    },
                    "required": ["name", "description", "content"]
                }),
            ),
            ToolDefinition::new(
                "skill_scan",
                "Statically scan OpenPI stored skills or arbitrary skill content for security risks: prompt injection, data exfiltration, privilege escalation, supply chain, excessive agency, memory poisoning. Pure static regex analysis — the scanned skill code is never executed. Use before trusting a skill, or to audit the Skills Hub.",
                json!({
                    "type": "object",
                    "properties": {
                        "dir": { "type": "string", "description": "Directory to scan (default: ~/.openpi/memories/skills)" },
                        "content": { "type": "string", "description": "Optional raw SKILL.md content to scan instead of a directory" },
                        "min": { "type": "string", "description": "Minimum severity to report: low|medium|high|critical (default: medium)" }
                    },
                    "required": []
                }),
            ),
        ]
    }

    fn resolve_path(cwd: &str, p: &str) -> PathBuf {
        let path = Path::new(p);
        if path.is_absolute() {
            path.to_path_buf()
        } else {
            Path::new(cwd).join(path)
        }
    }

    fn file_change_allowed(&self, path: &Path) -> bool {
        let absolute = if path.is_absolute() {
            path.to_path_buf()
        } else {
            let Ok(cwd) = std::env::current_dir() else {
                return false;
            };
            cwd.join(path)
        };
        // Resolve the nearest existing ancestor before normalizing '..': doing
        // lexical normalization first would misinterpret a symlink/../ sequence.
        let mut ancestor = absolute.as_path();
        let mut suffix = Vec::new();
        let mut resolved = loop {
            match std::fs::canonicalize(ancestor) {
                Ok(path) => break path,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    let Some(name) = ancestor.file_name() else {
                        return false;
                    };
                    suffix.push(name.to_os_string());
                    let Some(parent) = ancestor.parent() else {
                        return false;
                    };
                    ancestor = parent;
                }
                Err(_) => return false,
            }
        };
        for component in suffix.into_iter().rev() {
            resolved.push(component);
        }
        matches!(
            self.jev.pre_check_file_path(&absolute.to_string_lossy()),
            GateVerdict::Allow
        ) && matches!(
            self.jev.pre_check_file_path(&resolved.to_string_lossy()),
            GateVerdict::Allow
        )
    }

    pub fn with_read_only(mut self, read_only: bool) -> Self {
        self.read_only = read_only;
        self
    }

    pub async fn execute(
        &self,
        name: &str,
        args: &Value,
        cwd: &str,
    ) -> Result<ToolExecutionResult> {
        self.execute_with_token(name, args, cwd, CancellationToken::new())
            .await
    }

    pub async fn execute_with_token(
        &self,
        name: &str,
        args: &Value,
        cwd: &str,
        cancel_token: CancellationToken,
    ) -> Result<ToolExecutionResult> {
        if cancel_token.is_cancelled() {
            anyhow::bail!("tool execution cancelled");
        }
        if self.read_only
            && matches!(
                name,
                "bash" | "write" | "edit" | "search_replace" | "save_skill"
            )
        {
            return Ok(ToolExecutionResult {
                output: format!("read-only subagent policy denied tool '{}'", name),
                is_error: true,
            });
        }
        match name {
            "read" => {
                let path_str = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
                let full_path = Self::resolve_path(cwd, path_str);
                #[cfg(feature = "test-support")]
                {
                    let gate = self.read_gates.lock().unwrap().remove(&full_path);
                    if let Some(gate) = gate {
                        // Deliberately model an uncooperative tool future. The
                        // real abort/join barrier must wait, without depending
                        // on a production vulnerability such as FIFO reads.
                        let _ = gate.ready.send(());
                        let _ = gate.release.await;
                    }
                }
                let offset = args
                    .get("offset")
                    .and_then(|v| v.as_u64())
                    .map(|n| n as usize);
                let limit = args
                    .get("limit")
                    .and_then(|v| v.as_u64())
                    .map(|n| n as usize);

                match FileOps::read_file(&full_path, offset, limit, None) {
                    Ok(res) => {
                        let mut out = format!(
                            "File: {} (Lines {}-{} of {})\n\n{}",
                            res.path, res.start_line, res.end_line, res.total_lines, res.content
                        );
                        if res.is_truncated {
                            out.push_str("\n\n[Output truncated: use offset to read further]");
                        }
                        Ok(ToolExecutionResult {
                            output: out,
                            is_error: false,
                        })
                    }
                    Err(e) => Ok(ToolExecutionResult {
                        output: format!("Error reading file: {}", e),
                        is_error: true,
                    }),
                }
            }

            "write" => {
                let path_str = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
                let content = args.get("content").and_then(|v| v.as_str()).unwrap_or("");
                let full_path = Self::resolve_path(cwd, path_str);

                if !self.file_change_allowed(&full_path) {
                    return Ok(ToolExecutionResult {
                        output: "🛑 文件写入被安全门阻止：该路径需要明确用户确认或不安全".into(),
                        is_error: true,
                    });
                }

                match FileOps::write_file(&full_path, content, true) {
                    Ok(res) => Ok(ToolExecutionResult {
                        output: format!(
                            "Successfully wrote {} bytes to {}",
                            res.bytes_written, res.path
                        ),
                        is_error: false,
                    }),
                    Err(e) => Ok(ToolExecutionResult {
                        output: format!("Error writing file: {}", e),
                        is_error: true,
                    }),
                }
            }

            "search_replace" => {
                let path_str = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
                let old_str = args
                    .get("old_string")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let new_str = args
                    .get("new_string")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let full_path = Self::resolve_path(cwd, path_str);

                if !self.file_change_allowed(&full_path) {
                    return Ok(ToolExecutionResult {
                        output: "🛑 文件修改被安全门阻止：该路径需要明确用户确认或不安全".into(),
                        is_error: true,
                    });
                }

                match FileOps::search_replace(&full_path, old_str, new_str, false) {
                    Ok(res) => Ok(ToolExecutionResult {
                        output: format!(
                            "Successfully replaced exact chunk in {}. Applied {} replacement, {} lines changed.",
                            res.path, res.replacements_count, res.lines_changed
                        ),
                        is_error: false,
                    }),
                    Err(e) => Ok(ToolExecutionResult {
                        output: format!("Error replacing text: {}", e),
                        is_error: true,
                    }),
                }
            }

            "edit" => {
                let path_str = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
                let full_path = Self::resolve_path(cwd, path_str);

                if !self.file_change_allowed(&full_path) {
                    return Ok(ToolExecutionResult {
                        output: "🛑 文件编辑被安全门阻止：该路径需要明确用户确认或不安全".into(),
                        is_error: true,
                    });
                }

                if let Some(edits) = args.get("edits").and_then(|e| e.as_array()) {
                    let replacements: Vec<(String, String)> = edits
                        .iter()
                        .map(|edit| {
                            (
                                edit.get("oldText")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string(),
                                edit.get("newText")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string(),
                            )
                        })
                        .collect();
                    let count = match FileOps::search_replace_many(&full_path, &replacements) {
                        Ok(n) => n,
                        Err(e) => {
                            return Ok(ToolExecutionResult {
                                output: format!("Error validating edits: {}", e),
                                is_error: true,
                            })
                        }
                    };
                    Ok(ToolExecutionResult {
                        output: format!("Successfully applied {} edits to {}", count, path_str),
                        is_error: false,
                    })
                } else {
                    let old_text = args
                        .get("oldText")
                        .or_else(|| args.get("old_string"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let new_text = args
                        .get("newText")
                        .or_else(|| args.get("new_string"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    match FileOps::search_replace(&full_path, old_text, new_text, false) {
                        Ok(res) => Ok(ToolExecutionResult {
                            output: format!(
                                "Successfully applied edit to {}. Applied {} replacement, {} lines changed.",
                                res.path, res.replacements_count, res.lines_changed
                            ),
                            is_error: false,
                        }),
                        Err(e) => Ok(ToolExecutionResult {
                            output: format!("Error in edit: {}", e),
                            is_error: true,
                        }),
                    }
                }
            }

            "grep" => {
                let query = args.get("query").and_then(|v| v.as_str()).unwrap_or("");
                let is_regex = args
                    .get("is_regex")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let path_str = args.get("path").and_then(|v| v.as_str()).unwrap_or(".");
                let limit = args.get("limit").and_then(|v| v.as_u64()).unwrap_or(50) as usize;
                let full_path = Self::resolve_path(cwd, path_str);

                match SearchOps::grep_search_mode(&full_path, query, None, limit, is_regex) {
                    Ok(res) => {
                        if res.matches.is_empty() {
                            Ok(ToolExecutionResult {
                                output: format!("No matches found for '{}' in {}", query, path_str),
                                is_error: false,
                            })
                        } else {
                            let mut out =
                                format!("Found {} matches for '{}':\n\n", res.total_matches, query);
                            for m in res.matches {
                                out.push_str(&format!(
                                    "{}:{}: {}\n",
                                    m.file_path, m.line_number, m.line_content
                                ));
                            }
                            if res.is_truncated {
                                out.push_str("\n... [Output capped at limit] ...");
                            }
                            Ok(ToolExecutionResult {
                                output: out,
                                is_error: false,
                            })
                        }
                    }
                    Err(e) => Ok(ToolExecutionResult {
                        output: format!("Error in grep search: {}", e),
                        is_error: true,
                    }),
                }
            }

            "find" => {
                let pattern = args.get("pattern").and_then(|v| v.as_str()).unwrap_or("*");
                let path_str = args.get("path").and_then(|v| v.as_str()).unwrap_or(".");
                let max_depth =
                    args.get("max_depth").and_then(|v| v.as_u64()).unwrap_or(5) as usize;
                let limit = args.get("limit").and_then(|v| v.as_u64()).unwrap_or(50) as usize;
                let full_path = Self::resolve_path(cwd, path_str);

                let files = SearchOps::find_files(&full_path, pattern, max_depth, limit);
                if files.is_empty() {
                    Ok(ToolExecutionResult {
                        output: format!("No files found matching '{}' in {}", pattern, path_str),
                        is_error: false,
                    })
                } else {
                    let mut out =
                        format!("Found {} files matching '{}':\n\n", files.len(), pattern);
                    for f in files {
                        out.push_str(&format!("{}\n", f));
                    }
                    Ok(ToolExecutionResult {
                        output: out,
                        is_error: false,
                    })
                }
            }

            "bash" => {
                let raw_cmd = args.get("command").and_then(|v| v.as_str()).unwrap_or("");
                let custom_timeout = args.get("timeout").and_then(|v| v.as_u64());

                // Jev SafetyGate Pre-execution Check
                let effective_cmd = match self.jev.pre_check_command(raw_cmd) {
                    GateVerdict::Deny { reason } => {
                        warn!("🛑 [Jev SafetyGate] Intercepted blocked bash command: `{}`. Reason: {}", raw_cmd, reason);
                        return Ok(ToolExecutionResult {
                            output: format!("🛑 [Jev SafetyGate] Command execution DENIED for safety: {}\nReason: {}", raw_cmd, reason),
                            is_error: true,
                        });
                    }
                    GateVerdict::ModifyCommand {
                        safe_command,
                        reason,
                    } => {
                        info!(
                            "💡 [Jev SafetyGate] Auto-patched command: `{}` -> `{}` (Reason: {})",
                            raw_cmd, safe_command, reason
                        );
                        match self.jev.pre_check_command(&safe_command) {
                            GateVerdict::Allow | GateVerdict::Warn { .. } => safe_command,
                            GateVerdict::Deny { reason } => {
                                return Ok(ToolExecutionResult {
                                    output: format!("🛑 改写后的命令仍被安全门阻止：{}", reason),
                                    is_error: true,
                                });
                            }
                            GateVerdict::RequireConfirmation {
                                prompt, reasons, ..
                            } => {
                                return Ok(ToolExecutionResult {
                                    output: format!(
                                        "🛑 命令需要用户确认，当前通道未提供确认：{} ({})",
                                        prompt,
                                        reasons.join("; ")
                                    ),
                                    is_error: true,
                                });
                            }
                            GateVerdict::ModifyCommand { .. } => {
                                return Ok(ToolExecutionResult {
                                    output: "🛑 命令需要多次改写，安全门拒绝执行".into(),
                                    is_error: true,
                                });
                            }
                        }
                    }
                    GateVerdict::RequireConfirmation {
                        prompt, reasons, ..
                    } => {
                        return Ok(ToolExecutionResult {
                            output: format!(
                                "🛑 命令需要用户确认，当前通道未提供确认：{} ({})",
                                prompt,
                                reasons.join("; ")
                            ),
                            is_error: true,
                        });
                    }
                    GateVerdict::Warn { reasons } => {
                        warn!("[Jev SafetyGate] command warning: {}", reasons.join("; "));
                        raw_cmd.to_string()
                    }
                    GateVerdict::Allow => raw_cmd.to_string(),
                };

                let cwd_path = Path::new(cwd);
                let res = ManagedBash::execute(
                    &effective_cmd,
                    cwd_path,
                    custom_timeout,
                    None,
                    cancel_token.clone(),
                )
                .await;

                match res {
                    Ok(bash_res) => {
                        let combined = if bash_res.exit_code == 0 {
                            if bash_res.stdout.trim().is_empty()
                                && !bash_res.stderr.trim().is_empty()
                            {
                                bash_res.stderr
                            } else {
                                bash_res.stdout
                            }
                        } else {
                            format!(
                                "{}\n{}\n(Command exited with code {})",
                                bash_res.stdout.trim(),
                                bash_res.stderr.trim(),
                                bash_res.exit_code
                            )
                        };

                        // Jev Output Compression & Leak Masking
                        let (compressed, leak) = self.jev.process_command_output(&combined);
                        let final_output = if compressed.was_compressed || leak.has_leaks {
                            compressed.content
                        } else {
                            combined
                        };

                        // Jev Loop Breaker Recording
                        let is_err = bash_res.exit_code != 0;
                        if let Some(loop_res) = self
                            .jev
                            .record_command_result(&effective_cmd, !is_err, &final_output)
                            .await
                        {
                            if loop_res.should_break {
                                warn!("🛑 [Jev LoopBreaker] Tripped for bash: `{}`", effective_cmd);
                                return Ok(ToolExecutionResult {
                                    output: format!(
                                        "{}\n\n🛑 [Jev LoopBreaker] Recurring command error pattern detected! (Tripped {} times)\nCorrective guidance: {}",
                                        final_output,
                                        loop_res.loop_count,
                                        loop_res.corrective_hint.as_deref().unwrap_or("none")
                                    ),
                                    is_error: true,
                                });
                            }
                        }

                        Ok(ToolExecutionResult {
                            output: if final_output.trim().is_empty() {
                                "(no output)".to_string()
                            } else {
                                final_output
                            },
                            is_error: is_err,
                        })
                    }
                    Err(e) => Ok(ToolExecutionResult {
                        output: format!("Execution failed: {}", e),
                        is_error: true,
                    }),
                }
            }

            "code_search" | "semantic_search" => {
                let query = args.get("query").and_then(|v| v.as_str()).unwrap_or("");
                let path_str = args.get("path").and_then(|v| v.as_str()).unwrap_or(".");
                let limit = args.get("limit").and_then(|v| v.as_u64()).unwrap_or(5) as usize;
                let full_path = Self::resolve_path(cwd, path_str);

                match SearchOps::grep_search(&full_path, query, None, limit * 4) {
                    Ok(res) => {
                        if res.matches.is_empty() {
                            Ok(ToolExecutionResult {
                                output: format!("No code matches found for '{}'", query),
                                is_error: false,
                            })
                        } else {
                            let mut out = format!("Code search results for '{}':\n\n", query);
                            for m in res.matches.into_iter().take(limit * 3) {
                                out.push_str(&format!(
                                    "{}:{}: {}\n",
                                    m.file_path, m.line_number, m.line_content
                                ));
                            }
                            Ok(ToolExecutionResult {
                                output: out,
                                is_error: false,
                            })
                        }
                    }
                    Err(e) => Ok(ToolExecutionResult {
                        output: format!("Search error: {}", e),
                        is_error: true,
                    }),
                }
            }

            "repo_map" => {
                let path_str = args.get("path").and_then(|v| v.as_str()).unwrap_or(".");
                let depth = args.get("depth").and_then(|v| v.as_u64()).unwrap_or(3) as usize;
                let full_path = Self::resolve_path(cwd, path_str);

                let files = SearchOps::find_files(&full_path, "*", depth, 150);
                let mut out = format!(
                    "Repository map for {} ({} items):\n\n",
                    path_str,
                    files.len()
                );
                for f in files {
                    out.push_str(&format!("  - {}\n", f));
                }
                Ok(ToolExecutionResult {
                    output: out,
                    is_error: false,
                })
            }

            "jev_sentinel_status" => {
                let stats = json!({
                    "jev_status": "active",
                    "engine": "openpi-engine-native-rust",
                    "execution_sovereignty": true,
                    "zero_node_dependency": true
                });
                Ok(ToolExecutionResult {
                    output: serde_json::to_string_pretty(&stats).unwrap_or_default(),
                    is_error: false,
                })
            }

            "save_skill" => {
                let name = args
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                let desc = args
                    .get("description")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                let content = args
                    .get("content")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();

                if name.is_empty() || content.is_empty() {
                    return Ok(ToolExecutionResult {
                        output:
                            "Failed: 'name' and 'content' must not be empty when saving a skill."
                                .to_string(),
                        is_error: true,
                    });
                }

                let registered_tool_names = self.tool_names();
                let findings: Vec<_> = openpi_security::scan_content_with_tools(
                    std::path::Path::new(&format!("{}.md", name)),
                    content,
                    &registered_tool_names,
                )
                .into_iter()
                .filter(|f| {
                    f.severity >= openpi_security::Severity::High || f.rule_id == "TOOL-ALIGN-01"
                })
                .collect();
                if !findings.is_empty() {
                    let detail: Vec<String> = findings
                        .iter()
                        .map(|f| {
                            format!(
                                "[{}] {} L{}: {}",
                                f.severity.label(),
                                f.rule_id,
                                f.line,
                                f.snippet
                            )
                        })
                        .collect();
                    return Ok(ToolExecutionResult {
                        output: format!(
                            "Refused: skill '{}' contains {} high-risk or unaligned pattern(s) and was NOT persisted:\n{}\n\nFix the flagged content (prompt injection / tool hallucination / destructive commands) and retry.",
                            name,
                            findings.len(),
                            detail.join("\n")
                        ),
                        is_error: true,
                    });
                }

                match crate::skill_synthesizer::save_synthesized_skill(name, desc, content) {
                    Ok(path) => Ok(ToolExecutionResult {
                        output: format!(
                            "Successfully synthesized and persisted skill '{}' to '{}'.\nThis skill is now active in the Synthesized Skills Hub and will automatically guide future tasks.",
                            name,
                            path.display()
                        ),
                        is_error: false,
                    }),
                    Err(e) => Ok(ToolExecutionResult {
                        output: format!("Failed to persist skill: {}", e),
                        is_error: true,
                    }),
                }
            }

            "skill_scan" => {
                let min = match args.get("min").and_then(|v| v.as_str()).unwrap_or("medium") {
                    "low" => openpi_security::Severity::Low,
                    "medium" => openpi_security::Severity::Medium,
                    "high" => openpi_security::Severity::High,
                    "critical" => openpi_security::Severity::Critical,
                    other => {
                        return Ok(ToolExecutionResult {
                            output: format!(
                                "Invalid 'min' severity '{}'; use low|medium|high|critical.",
                                other
                            ),
                            is_error: true,
                        });
                    }
                };

                let mut report = if let Some(content) = args.get("content").and_then(|v| v.as_str())
                {
                    let registered_tool_names = self.tool_names();
                    openpi_security::ScanReport {
                        files_scanned: 1,
                        findings: openpi_security::scan_content_with_tools(
                            std::path::Path::new("<inline>"),
                            content,
                            &registered_tool_names,
                        ),
                    }
                } else {
                    let dir = args
                        .get("dir")
                        .and_then(|v| v.as_str())
                        .map(PathBuf::from)
                        .unwrap_or_else(openpi_security::skills_dir);
                    if !dir.exists() {
                        return Ok(ToolExecutionResult {
                            output: format!(
                                "Failed: directory '{}' does not exist.",
                                dir.display()
                            ),
                            is_error: true,
                        });
                    }
                    openpi_security::scan_dir(&dir)
                };

                report.findings.retain(|f| f.severity >= min);
                let mut out = format!(
                    "🛡️ skill_scan: {} file(s), {} rule(s)\n",
                    report.files_scanned,
                    openpi_security::rule_count()
                );
                if report.findings.is_empty() {
                    out.push_str("✅ No risk findings.");
                } else {
                    for f in &report.findings {
                        out.push_str(&format!(
                            "\n{} [{}] {} · {} ({}:L{})\n   {} — {}",
                            f.severity.emoji(),
                            f.severity.label(),
                            f.rule_id,
                            f.category,
                            f.file,
                            f.line,
                            f.description,
                            f.snippet
                        ));
                    }
                    out.push_str(&format!(
                        "\n\nSummary: 🟥{} 🟧{} 🟨{} ⬜{}  total {}  | blocking: {}",
                        report.count(openpi_security::Severity::Critical),
                        report.count(openpi_security::Severity::High),
                        report.count(openpi_security::Severity::Medium),
                        report.count(openpi_security::Severity::Low),
                        report.findings.len(),
                        report.has_blocking(),
                    ));
                }

                Ok(ToolExecutionResult {
                    output: out,
                    is_error: false,
                })
            }

            other => {
                // 上游 1.0 Leaner Codemode 启发：工具未命中自愈引导 (Self-healing tool recovery suggestion)
                let available_tools = [
                    "read",
                    "write",
                    "edit",
                    "search_replace",
                    "find",
                    "grep",
                    "bash",
                    "code_search",
                    "repo_map",
                    "web_search",
                    "fetch_web_page",
                    "jev_sentinel_status",
                    "save_skill",
                    "skill_scan",
                ];
                let suggestion = available_tools
                    .iter()
                    .filter(|t| {
                        t.starts_with(other)
                            || other.starts_with(*t)
                            || t.to_lowercase() == other.to_lowercase()
                    })
                    .copied()
                    .next();

                let hint = match suggestion {
                    Some(sugg) => format!(" Unknown tool '{}'. Did you mean '{}'?", other, sugg),
                    None => format!(
                        " Unknown tool '{}'. Available tools: {}",
                        other,
                        available_tools.join(", ")
                    ),
                };

                Ok(ToolExecutionResult {
                    output: hint,
                    is_error: true,
                })
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn registry() -> ToolRegistry {
        ToolRegistry::new(
            Arc::new(JevCoordinator::new()),
            Arc::new(openpi_memory::CodebaseMemoryManager::new()),
        )
    }

    #[test]
    fn advertised_tools_are_unique_and_each_has_a_definition() {
        let reg = registry();
        let names = reg.tool_names();

        let mut seen = std::collections::HashSet::new();
        for name in &names {
            assert!(
                seen.insert(*name),
                "duplicate advertised tool name: {}",
                name
            );
        }

        let defined: std::collections::HashSet<String> = reg
            .stable_definitions()
            .into_iter()
            .map(|d| d.function.name)
            .collect();
        for name in &names {
            assert!(
                defined.contains(*name),
                "tool '{}' is advertised to the model but has no definition",
                name
            );
        }
    }

    #[test]
    fn stable_definitions_keep_a_deterministic_sorted_order() {
        // Prompt-cache preservation depends on this order never shuffling between
        // calls; a HashMap iteration leak here would silently bust the cache prefix.
        let reg = registry();
        let order: Vec<String> = reg
            .stable_definitions()
            .into_iter()
            .map(|d| d.function.name)
            .collect();
        let mut sorted = order.clone();
        sorted.sort();
        assert_eq!(order, sorted);
        assert_eq!(
            order,
            reg.stable_definitions()
                .into_iter()
                .map(|d| d.function.name)
                .collect::<Vec<_>>()
        );
    }

    #[tokio::test]
    async fn unknown_tool_returns_an_actionable_error() {
        let res = registry().execute("reade", &json!({}), ".").await.unwrap();
        assert!(res.is_error, "unknown tool must be reported as an error");
        assert!(
            res.output.contains("Did you mean 'read'"),
            "expected a self-healing suggestion, got: {}",
            res.output
        );
    }

    #[tokio::test]
    async fn bash_enforces_its_timeout_instead_of_hanging() {
        // The registry must surface a timeout rather than block on a long command.
        let res = registry()
            .execute("bash", &json!({ "command": "sleep 5", "timeout": 1 }), ".")
            .await
            .unwrap();
        assert!(
            res.output.contains("timed out"),
            "a timed-out bash call must report it, got: {}",
            res.output
        );
    }
}

#[cfg(all(test, unix))]
mod resolved_path_regressions {
    use super::*;
    struct Fixture(PathBuf);
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn fixture() -> Fixture {
        let p = std::env::temp_dir().join(format!("opi-path-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(p.join(".ssh")).unwrap();
        std::fs::write(p.join(".ssh/id_fixture"), "original").unwrap();
        Fixture(p)
    }
    fn registry() -> ToolRegistry {
        ToolRegistry::new(
            Arc::new(JevCoordinator::new()),
            Arc::new(openpi_memory::CodebaseMemoryManager::new()),
        )
    }
    #[tokio::test]
    async fn relative_write_from_sensitive_cwd_is_denied() {
        let fixture = fixture();
        let result = registry()
            .execute(
                "write",
                &json!({"path":"id_fixture", "content":"changed"}),
                fixture.0.join(".ssh").to_str().unwrap(),
            )
            .await
            .unwrap();
        assert!(
            result.is_error,
            "relative path bypassed credential protection"
        );
        assert_eq!(
            std::fs::read_to_string(fixture.0.join(".ssh/id_fixture")).unwrap(),
            "original"
        );
    }
    #[tokio::test]
    async fn symlink_parent_and_dot_components_cannot_bypass_file_gate() {
        let fixture = fixture();
        std::os::unix::fs::symlink(fixture.0.join(".ssh"), fixture.0.join("alias")).unwrap();
        for path in ["alias/id_fixture", ".ssh/./id_fixture"] {
            for tool in ["write", "search_replace", "edit"] {
                let args = json!({"path":path, "content":"changed", "oldText":"original", "newText":"changed", "old_string":"original", "new_string":"changed"});
                let result = registry()
                    .execute(tool, &args, fixture.0.to_str().unwrap())
                    .await
                    .unwrap();
                assert!(
                    result.is_error,
                    "{tool} bypassed credential protection with {path}"
                );
                assert_eq!(
                    std::fs::read_to_string(fixture.0.join(".ssh/id_fixture")).unwrap(),
                    "original"
                );
            }
        }
    }
    #[tokio::test]
    async fn safe_new_nested_path_is_still_writable() {
        let fixture = fixture();
        let result = registry()
            .execute(
                "write",
                &json!({"path":"new/deep/file.txt", "content":"safe"}),
                fixture.0.to_str().unwrap(),
            )
            .await
            .unwrap();
        assert!(!result.is_error, "{}", result.output);
        assert_eq!(
            std::fs::read_to_string(fixture.0.join("new/deep/file.txt")).unwrap(),
            "safe"
        );
    }
}
