//! Pluggable turn executors: OpenPI can run a conversation on two external
//! agent runtimes, or on the built-in Rust loop.
//!
//! * [`BackendKind::Pi`] — the bundled `pi` binary in RPC mode. Long-lived
//!   child process per conversation, JSONL commands/events on stdin/stdout.
//!   Its event vocabulary (`message_update`/`assistantMessageEvent`,
//!   `tool_execution_*`) is already what the desktop UI consumes, so its
//!   events are forwarded almost verbatim.
//! * [`BackendKind::Codex`] — the bundled `codex app-server`, a JSON-RPC 2.0
//!   server over a unix socket. Threads live in `CODEX_HOME`, so history,
//!   cancellation (`turn/interrupt`) and tool execution are owned by codex.
//! * [`BackendKind::Native`] — `openpi-engine`'s own agent loop.
//!
//! Both external backends keep their *own* session store (pi session file,
//! codex thread) for model context, and also write the shared journal so the
//! desktop history, usage panel and memory worker see one conversation.

pub mod codex;
pub mod pi;
pub mod routing;

use std::sync::{Arc, Mutex};

use anyhow::Result;
use serde_json::{json, Value};
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;
use tracing::warn;
use std::collections::HashMap;
use std::path::Path;

use crate::backends::BackendPaths;
use crate::config::ModelConfig;
use crate::session_journal::SessionJournal;

/// Overrides the configured backend (`pi` / `codex` / `native`).
pub const BACKEND_ENV: &str = "OPENPI_BACKEND";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BackendKind {
    Native,
    Pi,
    Codex,
}

impl BackendKind {
    pub fn as_str(self) -> &'static str {
        match self {
            BackendKind::Native => "native",
            BackendKind::Pi => "pi",
            BackendKind::Codex => "codex",
        }
    }

    /// Lenient parse so settings files can spell it `pi`, `Pi`, `pi-rpc`…
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "pi" | "pi-rpc" | "pi_rpc" => Some(BackendKind::Pi),
            "codex" | "codex-app-server" | "codex_app_server" => Some(BackendKind::Codex),
            "native" | "builtin" | "legacy" | "openpi" => Some(BackendKind::Native),
            _ => None,
        }
    }

    /// `OPENPI_BACKEND` wins, then `settings.json`/`app_settings.json`'s
    /// `backend`, and `native` otherwise. `OPENPI_USE_LEGACY_LOOP` (the old
    /// escape hatch) also forces the built-in loop.
    ///
    /// The default stays `native` on purpose: silently moving existing
    /// conversations onto a different runtime is not something an upgrade should
    /// do. Users opt into `pi`/`codex`, or into `auto` for "first installed".
    pub fn resolve(configured: Option<&str>) -> Self {
        if std::env::var("OPENPI_USE_LEGACY_LOOP").is_ok() {
            return BackendKind::Native;
        }
        if let Ok(raw) = std::env::var(BACKEND_ENV) {
            if let Some(kind) = BackendKind::parse(&raw) {
                return kind;
            }
            if !raw.trim().is_empty() {
                tracing::warn!("unknown {}={}, ignoring the override", BACKEND_ENV, raw);
            }
        }
        match configured.map(str::trim).filter(|s| !s.is_empty()) {
            Some(value) if value.eq_ignore_ascii_case("auto") => BackendKind::auto(),
            Some(value) => BackendKind::parse(value).unwrap_or(BackendKind::Native),
            None => BackendKind::Native,
        }
    }

    /// Prefer the backend that is actually installed (used by the `auto` choice).
    pub fn auto() -> Self {
        let paths = BackendPaths::resolve();
        if paths.pi_bin.is_some() {
            BackendKind::Pi
        } else if paths.codex_bin.is_some() {
            BackendKind::Codex
        } else {
            BackendKind::Native
        }
    }
}

/// Sandbox level a backend should run its tools under. Maps 1:1 to codex's
/// sandbox modes; pi/native enforce it via their own tool gating.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum SandboxLevel {
    ReadOnly,
    /// Tools may write inside the workspace only. Sensible default for
    /// day-to-day turns; full access must be opted into.
    #[default]
    WorkspaceWrite,
    DangerFullAccess,
}

impl SandboxLevel {
    pub fn as_codex_str(self) -> &'static str {
        match self {
            SandboxLevel::ReadOnly => "read-only",
            SandboxLevel::WorkspaceWrite => "workspace-write",
            SandboxLevel::DangerFullAccess => "danger-full-access",
        }
    }
}

/// One stdio MCP server, spec'd once in OpenPI and materialised into every
/// backend that supports MCP (codex `config.toml` today).
#[derive(Debug, Clone)]
pub struct McpServerSpec {
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
    pub env: HashMap<String, String>,
}

/// Cross-backend safety and capability policy for one turn (L3/L4 planes).
/// Defaults preserve legacy behaviour (unlimited, full access) until routing
/// (P3) starts tightening them.
#[derive(Debug, Clone)]
pub struct TurnPolicy {
    pub sandbox: SandboxLevel,
    /// 0 = unlimited.
    pub max_tool_calls: usize,
    /// 0 = unlimited.
    pub time_budget_secs: u64,
    /// Composed skills directive (same content native injects into its system
    /// prompt), prepended to the prompt external backends receive.
    pub skills_directive: Option<String>,
    /// Composed persona contract (same content native injects into its system
    /// prompt). Placed right after the runtime facts so the contract outranks
    /// the skill list, which is large and mostly irrelevant per turn.
    pub persona_directive: Option<String>,
    /// Retrieved memory / project context for this turn (native's
    /// `build_personal_context_directive`). Without it an external backend runs
    /// the same conversation with none of the user's accumulated context.
    pub personal_directive: Option<String>,
    /// Character budget for the handoff digest. One knob for every backend, so
    /// switching backends does not silently change how much context survives.
    pub digest_budget_chars: usize,
    pub mcp_servers: Vec<McpServerSpec>,
}

impl Default for TurnPolicy {
    fn default() -> Self {
        Self {
            sandbox: SandboxLevel::DangerFullAccess,
            max_tool_calls: 0,
            time_budget_secs: 0,
            skills_directive: None,
            persona_directive: None,
            personal_directive: None,
            digest_budget_chars: DEFAULT_DIGEST_BUDGET,
            mcp_servers: Vec::new(),
        }
    }
}

/// Loads MCP server specs from `$OPENPI_DIR/mcp.json` (Claude-style
/// `{"mcpServers": {name: {command, args, env}}}`). Missing file → empty list.
pub fn load_mcp_servers(openpi_dir: &Path) -> Vec<McpServerSpec> {
    let Ok(raw) = std::fs::read_to_string(openpi_dir.join("mcp.json")) else {
        return Vec::new();
    };
    let Ok(value) = serde_json::from_str::<Value>(&raw) else {
        warn!("mcp.json is not valid JSON; ignoring MCP servers");
        return Vec::new();
    };
    let Some(servers) = value.get("mcpServers").and_then(Value::as_object) else {
        return Vec::new();
    };
    servers
        .iter()
        .filter_map(|(name, cfg)| {
            let command = cfg.get("command").and_then(Value::as_str)?.to_string();
            let args = cfg
                .get("args")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            let env = cfg
                .get("env")
                .and_then(Value::as_object)
                .map(|m| {
                    m.iter()
                        .filter_map(|(k, v)| {
                            v.as_str().map(|s| (k.clone(), s.to_string()))
                        })
                        .collect()
                })
                .unwrap_or_default();
            Some(McpServerSpec {
                name: name.clone(),
                command,
                args,
                env,
            })
        })
        .collect()
}

/// Default character budget for a cross-backend handoff digest (see
/// [`context_digest`]). Sized so the previous few user instructions survive but
/// a huge tool transcript does not.
///
/// Trade-off: a digest is re-sent on *every* turn that a joined backend runs,
/// so its size is not a one-off cost. 8k chars is roughly 2–3k tokens, which is
/// enough for [`DIGEST_TURNS`] instructions plus their conclusions at their
/// per-turn caps ([`DIGEST_USER_CHARS`] + [`DIGEST_ANSWER_CHARS`] ≈ 2.1k each);
/// the sum of those caps slightly overshoots this budget on purpose, so the
/// budget — not the per-turn caps — is the binding limit and it trims the
/// *oldest* turn first. Raising it buys older history at a per-request cost;
/// lowering it starts dropping user intent, the one thing the next backend
/// cannot re-derive.
pub const DEFAULT_DIGEST_BUDGET: usize = 8000;

/// The operating rules every backend shares (native composes its system prompt
/// from this same text through [`native_system_prompt`]). Without them an
/// external backend treats a status question — "which backend am I on?" — as a
/// code-archaeology task and burns dozens of tool calls re-deriving facts the
/// runtime already handed it.
pub const OPERATING_RULES: &str = "\
OpenPI operating rules — they override your default exploration habits:

1. Answer the question that was asked, first. A question about current state
   (which backend/model/config is active, what a setting is, whether something
   is installed, how much budget is left) is answered from the runtime facts
   given to you, or with ONE targeted command. Never read source code to
   answer it.
2. Explore only to change something or to diagnose a concrete failure.
   \"Verifying by reading the code\" is not a default step.
3. Every tool call must buy information you do not already have. Batch related
   questions into a single command (e.g. `grep -n foo file && sed -n '1,40p'
   file`), never one call per question.
4. Stop as soon as the answer is known. Do not re-verify with a second tool,
   do not re-read the same file, do not narrate the exploration.
5. Budget discipline: a status/lookup question should cost at most 3 tool
   calls, a normal change at most 20. Going far past that means you are
   circling — stop and answer with what you have.
6. Prefer one precise command over broad recursive scans. Never scan the home
   directory or a whole repository when a path is known.";

/// Facts about *this* turn that the model would otherwise go dig for. Cheap to
/// emit, and it removes the main reason an external backend over-explores.
pub fn runtime_facts(req: &TurnRequest, kind: BackendKind) -> String {
    let spec = req
        .spec
        .as_ref()
        .map(|s| format!("{} (provider: {})", s.id, s.provider))
        .unwrap_or_else(|| req.model.clone());
    runtime_facts_for(
        kind,
        &spec,
        req.policy.sandbox,
        req.policy.max_tool_calls,
        req.policy.time_budget_secs,
        &req.cwd,
        req.policy
            .skills_directive
            .as_ref()
            .map(|d| if d.is_empty() { "0" } else { "see skill list below" })
            .unwrap_or("0"),
    )
}

/// The same block, built from plain values — the native loop assembles its
/// system prompt *before* the `TurnRequest` exists, and it must not need to
/// explore the workspace to learn which model and budget it is running with.
#[allow(clippy::too_many_arguments)]
pub fn runtime_facts_for(
    kind: BackendKind,
    model: &str,
    sandbox: SandboxLevel,
    max_tool_calls: usize,
    time_budget_secs: u64,
    cwd: &str,
    skills_hint: &str,
) -> String {
    let budget = if max_tool_calls == 0 {
        "unlimited".to_string()
    } else {
        max_tool_calls.to_string()
    };
    let time = if time_budget_secs == 0 {
        "unlimited".to_string()
    } else {
        format!("{time_budget_secs}s")
    };
    format!(
        "Runtime facts for this turn (authoritative — do not re-derive them):\n\
         - backend: {} (the runtime executing this turn)\n\
         - model: {model}\n\
         - sandbox: {}\n\
         - tool budget: {budget} calls / {time}\n\
         - workspace: {cwd}\n\
         - skills available: {skills_hint}",
        kind.as_str(),
        sandbox.as_codex_str(),
    )
}

/// Everything machine-generated for this turn *except* the user's own words:
/// runtime facts, the persona directive and the skills directive. Backends with
/// a non-user channel (codex `thread/inject_items`, `developerInstructions`)
/// send this out separately, so the transcript shows only what the user typed.
pub fn runtime_overlay(req: &TurnRequest, kind: BackendKind) -> String {
    let mut out = runtime_facts(req, kind);
    if let Some(directive) = req.policy.persona_directive.as_deref() {
        if !directive.is_empty() {
            out.push_str("\n\n");
            out.push_str(directive);
        }
    }
    if let Some(directive) = req.policy.personal_directive.as_deref() {
        if !directive.is_empty() {
            out.push_str("\n\n");
            out.push_str(directive);
        }
    }
    if let Some(directive) = req.policy.skills_directive.as_deref() {
        if !directive.is_empty() {
            out.push_str("\n\n");
            out.push_str(directive);
        }
    }
    out
}

/// Composes the prompt for the one backend left with **no** per-turn non-user
/// channel — pi (codex sends the overlay through `thread/inject_items` and the
/// digest through `developer_instructions`, so nothing machine-made touches its
/// user turn): runtime facts, the shared operating rules, the skills directive
/// and the user prompt.
pub fn prompt_for_backend(req: &TurnRequest, kind: BackendKind) -> String {
    let mut out = runtime_facts(req, kind);
    if let Some(directive) = req.policy.persona_directive.as_deref() {
        if !directive.is_empty() {
            out.push_str("\n\n");
            out.push_str(directive);
        }
    }
    if let Some(directive) = req.policy.personal_directive.as_deref() {
        if !directive.is_empty() {
            out.push_str("\n\n");
            out.push_str(directive);
        }
    }
    if kind != BackendKind::Codex {
        // Only pi still reaches `prompt_for_backend` (codex moved to
        // `thread/inject_items` + `developerInstructions`). The guard stays as a
        // contract for any future codex caller: its rules ride the thread-level
        // developer instructions, so pushing them here would duplicate them.
        out.push_str("\n\n");
        out.push_str(OPERATING_RULES);
    }
    if let Some(directive) = req.policy.skills_directive.as_deref() {
        if !directive.is_empty() {
            out.push_str("\n\n");
            out.push_str(directive);
        }
    }
    out.push_str("\n\n---\n\n");
    out.push_str(&req.prompt);
    out
}

/// The one instruction block that is *native only*, appended after
/// [`OPERATING_RULES`] rather than merged into it.
///
/// Kept separate on purpose: everything above it is policy all three backends
/// share (codex gets it as `developerInstructions`, pi as
/// `--append-system-prompt`), so a reader must be able to tell at a glance which
/// lines only exist because the built-in loop is the one carrying the RSI prior.
pub const NATIVE_ONLY_ADDENDUM: &str =
    "Focus strictly on solving the assigned task with low churn and high precision.";

/// The native loop's system prompt, composed **from** [`OPERATING_RULES`].
///
/// Why this lives here instead of inline in `agent_loop`: the native loop used
/// to phrase its own version of the operating rules, so the text codex received
/// and the text the default backend received drifted apart with no test to
/// notice (docs/backend-abstraction-gaps.md B2). Composing from the shared
/// constant makes one edit change every backend, and
/// `native_system_prompt_is_built_from_the_shared_operating_rules` fails if a
/// future rewrite drops it.
pub fn native_system_prompt(
    cwd: &str,
    runtime_facts: &str,
    ctx_label: &str,
    beta: f64,
    persona_directive: &str,
    skills_directive: &str,
    personal_directive: &str,
) -> String {
    let mut out = format!(
        "You are OpenPI, an autonomous AI software engineer running on the native Rust engine (openpi-engine).\n\
         Workspace: {cwd}\n\
         {runtime_facts}\n\
         {OPERATING_RULES}\n\
         [Dream-RSI Prior ({ctx_label}, Beta* = {beta:.2})]: {NATIVE_ONLY_ADDENDUM}"
    );
    // Per-turn overlays last: they are the most specific instruction, and they
    // are the parts that change every turn (so they must not sit in the shared
    // prefix that prompt caching keys on).
    for directive in [persona_directive, skills_directive, personal_directive] {
        if !directive.is_empty() {
            out.push_str(directive);
        }
    }
    out
}

/// One image the user attached to a turn.
///
/// Kept as base64 rather than a path so a turn stays self-contained: the
/// attachment may have come from a paste, a phone upload or a document
/// thumbnail, and none of those exist on disk in a form the model could read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnImage {
    /// IANA media type, e.g. `image/png`.
    pub media_type: String,
    /// Raw base64 payload, *without* the `data:` URL prefix.
    pub data_base64: String,
}

impl TurnImage {
    /// `data:<mime>;base64,<payload>` — the shape every multimodal provider
    /// accepts for inline images.
    pub fn data_url(&self) -> String {
        format!("data:{};base64,{}", self.media_type, self.data_base64)
    }
}

/// Everything one turn needs, independent of which backend runs it.
#[derive(Clone)]
pub struct TurnRequest {
    pub session_id: String,
    pub cwd: String,
    pub prompt: String,
    /// Images attached to this turn, in the order the user added them.
    ///
    /// `prompt` stays the text channel even for multimodal turns: pi and codex
    /// have no image path at all, and keeping the text separate means their
    /// adapters (and the digest/journal writers) need no change. Only a backend
    /// declaring [`BackendCapabilities::image_attachments`] may consume this;
    /// everyone else must report the loss instead of dropping it silently.
    pub images: Vec<TurnImage>,
    pub provider: String,
    pub model: String,
    /// The resolved model configuration — the single credential/provider
    /// source (L1 model plane). External backends compile this into their
    /// native format (pi `set_model` payload, codex `config.toml`) instead of
    /// reading `~/.pi` / `~/.codex` credentials.
    pub spec: Option<ModelConfig>,
    /// Cross-backend safety/capability policy (sandbox, budgets, skills, MCP).
    pub policy: TurnPolicy,
    pub cancel: CancellationToken,
    pub event_tx: broadcast::Sender<(String, Value)>,
}

impl TurnRequest {
    /// `provider/model` when the provider is known, `model` otherwise.
    pub fn model_label(&self) -> String {
        if self.provider.is_empty() {
            self.model.clone()
        } else {
            format!("{}/{}", self.provider, self.model)
        }
    }

    pub fn has_images(&self) -> bool {
        !self.images.is_empty()
    }
}

#[derive(Debug, Default)]
pub struct TurnReport {
    pub text: String,
    pub aborted: bool,
    pub usage: TurnUsage,
}

/// Uniform per-turn accounting. External backends each report usage in their
/// own shape (`message_end.usage`, `turn/completed.turn.usage`); normalising
/// here is what makes the usage panel comparable across backends.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TurnUsage {
    pub input_tokens: usize,
    pub output_tokens: usize,
    pub cache_read_tokens: usize,
    pub cache_write_tokens: usize,
    /// Tool invocations the backend actually executed this turn.
    pub tool_calls: usize,
    pub duration_ms: u64,
    /// Model that actually served the turn, when the backend reports one.
    pub model: Option<String>,
}

impl TurnUsage {
    /// Accumulates another backend-shaped usage payload onto this record.
    pub fn absorb(&mut self, message: &Value) {
        let (input, output, cache_read, cache_write) = usage_counts(message);
        self.input_tokens = self.input_tokens.max(input);
        self.output_tokens = self.output_tokens.max(output);
        self.cache_read_tokens = self.cache_read_tokens.max(cache_read);
        self.cache_write_tokens = self.cache_write_tokens.max(cache_write);
    }

    /// Absorbs codex's out-of-band accounting (`thread/tokenUsage/updated`).
    ///
    /// `turn/completed`'s turn object carries **no** usage at all in the app
    /// server protocol, and the numbers live in their own camelCase
    /// notification (`tokenUsage.last.{inputTokens,cachedInputTokens,…}`), so
    /// absorbing only the turn object billed every codex turn as zero tokens —
    /// silently, since zeroes look like "backend didn't report".
    ///
    /// `last` is the turn that just finished; `total` is the whole thread, so
    /// it is only a fallback (it would double-count across turns).
    pub fn absorb_codex_token_usage(&mut self, params: &Value) {
        let root = params.get("tokenUsage").unwrap_or(&Value::Null);
        let window = root
            .get("last")
            .or_else(|| root.get("total"))
            .unwrap_or(&Value::Null);
        let read = |keys: [&str; 2]| -> usize {
            keys.iter()
                .find_map(|k| window.get(*k).and_then(Value::as_u64))
                .unwrap_or(0) as usize
        };
        // codex `inputTokens` is the full prompt (cached portion included), the
        // same convention the journal expects.
        self.input_tokens = self.input_tokens.max(read(["inputTokens", "input_tokens"]));
        self.output_tokens = self.output_tokens.max(read(["outputTokens", "output_tokens"]));
        self.cache_read_tokens = self
            .cache_read_tokens
            .max(read(["cachedInputTokens", "cached_input_tokens"]));
        self.cache_write_tokens = self
            .cache_write_tokens
            .max(read(["cacheWriteInputTokens", "cache_write_input_tokens"]));
    }
}

/// The single construction point for the `turn_usage` event.
///
/// Both paths that can finish a turn call this: the routed external branch in
/// `agent_loop` and the native loop's own accounting guard. Building the JSON in
/// two places is how the panel went blind — the native path (the *default*
/// backend) simply had no emitter at all, so the journal recorded tokens while
/// the usage panel saw nothing (docs/backend-abstraction-gaps.md C1). One
/// helper means the two shapes cannot drift again.
pub fn turn_usage_event(kind: BackendKind, usage: &TurnUsage) -> Value {
    json!({
        "type": "turn_usage",
        "backend": kind.as_str(),
        "inputTokens": usage.input_tokens,
        "outputTokens": usage.output_tokens,
        "cacheReadTokens": usage.cache_read_tokens,
        "cacheWriteTokens": usage.cache_write_tokens,
        "toolCalls": usage.tool_calls,
        "durationMs": usage.duration_ms,
        "model": usage.model,
    })
}

pub enum BackendRun {
    Completed(TurnReport),
    /// The backend could not start at all (missing binary, immediate exit).
    /// Nothing was executed, so the caller may safely fall back to the native
    /// loop.
    Unavailable(String),
}

/// The plug interface for external agent runtimes (L3 execution plane).
/// Implementing this + registering in [`BackendRuntime`] is all a new backend
/// needs — routing, policy enforcement, degradation and the desktop UI come
/// for free.
pub trait Backend: Send + Sync {
    fn kind(&self) -> BackendKind;
    /// What this backend can actually accept. Callers use it to disable UI
    /// affordances instead of discovering the limit by failing a turn.
    fn capabilities(&self) -> BackendCapabilities {
        BackendCapabilities::default()
    }
    fn run_turn<'a>(
        &'a self,
        req: &'a TurnRequest,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<BackendRun>> + Send + 'a>>;
    fn abort<'a>(&'a self, session_id: &'a str) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + 'a>>;
}

/// Declarative limits of one backend. Deliberately conservative: a capability
/// that is merely *sometimes* available must be reported as unavailable, so the
/// caller never promises what the backend may refuse.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendCapabilities {
    /// Accepts inline image content blocks (multimodal turns).
    ///
    /// Only images need declaring: document attachments are inlined into the
    /// prompt as text (`attachment-prompt.ts`), so every backend takes them.
    pub image_attachments: bool,
    /// Has a per-turn non-user channel (codex `thread/inject_items`), so the
    /// handoff digest does not have to touch the user's message.
    pub inject_channel: bool,
    /// Keeps its own session store, i.e. a resume can skip the journal replay.
    pub native_resume: bool,
    /// Honours `TurnPolicy` tool/time budgets mid-turn.
    pub budget_enforced: bool,
}

impl BackendCapabilities {
    /// The only capability table in the codebase.
    ///
    /// The trait impls below, the daemon's `agent_backend_status` and the
    /// desktop UI all resolve through here, because the alternative — a table
    /// here, a JSON blob there, a hard-coded chip list in the UI — is exactly
    /// how a UI ends up offering an affordance the backend cannot honour. A
    /// drifted copy silently makes the UI lie; one function makes that
    /// impossible.
    pub fn for_kind(kind: BackendKind) -> Self {
        match kind {
            BackendKind::Native => Self {
                // End-to-end true: the daemon parses the `images` field of the
                // `prompt` command into `TurnRequest.images`, and the loop turns
                // each one into an `image_url` content part
                // (`ChatMessage::user_with_image_urls`).
                image_attachments: true,
                // The loop builds its own system prompt, so the digest never
                // has to ride the user message.
                inject_channel: true,
                // Its "own store" *is* the journal: resuming with it is a
                // replay, not a shortcut.
                native_resume: false,
                budget_enforced: true,
            },
            BackendKind::Pi => Self {
                // `TurnRequest.images` has no way into pi's RPC turn (the
                // adapter sends `prompt` text), so declaring this would promise
                // something the adapter cannot keep.
                image_attachments: false,
                // pi has no per-turn developer channel: the overlay rides the
                // prompt (`--append-system-prompt` at spawn, prompt after that).
                inject_channel: false,
                native_resume: true,
                budget_enforced: true,
            },
            BackendKind::Codex => Self {
                // codex app-server (and our adapter) takes text turns only.
                image_attachments: false,
                inject_channel: true,
                native_resume: true,
                budget_enforced: true,
            },
        }
    }

    /// Every backend in display order, so callers do not invent their own list.
    pub fn table() -> [(BackendKind, Self); 3] {
        [
            (BackendKind::Native, Self::for_kind(BackendKind::Native)),
            (BackendKind::Pi, Self::for_kind(BackendKind::Pi)),
            (BackendKind::Codex, Self::for_kind(BackendKind::Codex)),
        ]
    }
}

/// What one backend does with a declared `ModelConfig` capability field.
///
/// `context_window` / `max_tokens` / `reasoning` are declared once in
/// `models.json` and consumed by whichever backend serves the turn. Before this
/// table existed each backend decided on its own — native honoured all three,
/// pi forwarded two, codex ignored all three — so the same model truncated and
/// budgeted differently depending on which runtime ran the turn. That is a
/// behavioural difference no user could see, which is exactly the class of bug
/// the backend abstraction is supposed to remove (docs/backend-abstraction-gaps.md
/// A4).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModelFieldSupport {
    /// Consumed by the backend. The payload names the channel it rides, so a
    /// reader can go and check the code that sends it.
    Honoured(&'static str),
    /// Genuinely unsupported here; the payload says *why*. A dropped field is
    /// reported through [`report_dropped_model_params`] — never silently
    /// ignored.
    Dropped(&'static str),
}

impl ModelFieldSupport {
    pub fn is_honoured(self) -> bool {
        matches!(self, Self::Honoured(_))
    }

    /// The channel it rides, or the reason it cannot be honoured.
    pub fn detail(self) -> &'static str {
        match self {
            Self::Honoured(detail) | Self::Dropped(detail) => detail,
        }
    }
}

/// The model-capability plane: one row per backend, per declared field.
///
/// Same shape and purpose as [`BackendCapabilities`] — a single table with
/// `for_kind`/`table()` so no caller invents its own answer — but kept separate
/// because these fields are `ModelFieldSupport` values (with a human-readable
/// channel/reason), not booleans the UI gates an affordance on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ModelCapabilities {
    pub context_window: ModelFieldSupport,
    pub max_tokens: ModelFieldSupport,
    pub reasoning: ModelFieldSupport,
}

impl ModelCapabilities {
    /// The only model-capability table in the codebase. Each entry names the
    /// place the field is consumed, so changing a backend without changing this
    /// table is immediately visible.
    pub fn for_kind(kind: BackendKind) -> Self {
        match kind {
            BackendKind::Native => Self {
                // The loop has no token window to bind this to: history is
                // windowed by user turns and bytes (`session_journal`'s tail
                // window, `AgentLoop::compact_inflight_messages`), and the
                // value reaches only the desktop context meter. (The gap audit
                // claimed native used it as a compaction threshold; it does
                // not.) Declared as dropped so the difference is visible
                // instead of implied — reported once per process, see
                // `report_dropped_model_params`.
                context_window: ModelFieldSupport::Dropped(
                    "the native loop windows history by user turns and bytes, not tokens \
                     (session_journal tail window + compact_inflight_messages)",
                ),
                max_tokens: ModelFieldSupport::Honoured(
                    "llm_client::build_request_body → chat-completions `max_tokens`",
                ),
                reasoning: ModelFieldSupport::Honoured(
                    "llm_client::is_reasoning_model → the `high` sampling preset (temperature/top_p)",
                ),
            },
            BackendKind::Pi => Self {
                context_window: ModelFieldSupport::Honoured(
                    "`set_model.contextWindow` → pi's own auto-compaction threshold",
                ),
                max_tokens: ModelFieldSupport::Honoured(
                    "`set_model.maxTokens` → pi's per-request output cap",
                ),
                reasoning: ModelFieldSupport::Honoured(
                    "`set_thinking_level` → `high` when declared, `off` when not",
                ),
            },
            BackendKind::Codex => Self {
                context_window: ModelFieldSupport::Honoured(
                    "config.toml `model_context_window` → codex's auto-compaction threshold",
                ),
                max_tokens: ModelFieldSupport::Honoured(
                    "config.toml `model_max_output_tokens` → Responses `max_output_tokens`",
                ),
                reasoning: ModelFieldSupport::Honoured(
                    "config.toml `model_reasoning_effort`/`model_reasoning_summary` when declared",
                ),
            },
        }
    }

    /// Every backend in display order, so callers do not invent their own list.
    pub fn table() -> [(BackendKind, Self); 3] {
        [
            (BackendKind::Native, Self::for_kind(BackendKind::Native)),
            (BackendKind::Pi, Self::for_kind(BackendKind::Pi)),
            (BackendKind::Codex, Self::for_kind(BackendKind::Codex)),
        ]
    }

    /// Fields this backend cannot honour, as `(field, reason)` pairs.
    pub fn dropped(&self) -> Vec<(&'static str, &'static str)> {
        let mut out = Vec::new();
        for (field, support) in [
            ("context_window", self.context_window),
            ("max_tokens", self.max_tokens),
            ("reasoning", self.reasoning),
        ] {
            if let ModelFieldSupport::Dropped(reason) = support {
                out.push((field, reason));
            }
        }
        out
    }
}

/// Fields a declared model asks for that `kind` cannot honour.
///
/// A turn with no resolved spec (SDK/IPC callers that only pass provider and
/// model id) declared nothing, so nothing can be dropped.
pub fn dropped_model_fields(
    spec: Option<&ModelConfig>,
    kind: BackendKind,
) -> Vec<(&'static str, &'static str)> {
    if spec.is_none() {
        return Vec::new();
    }
    ModelCapabilities::for_kind(kind).dropped()
}


impl Backend for pi::PiRuntime {
    fn kind(&self) -> BackendKind {
        BackendKind::Pi
    }
    fn capabilities(&self) -> BackendCapabilities {
        BackendCapabilities::for_kind(BackendKind::Pi)
    }
    fn run_turn<'a>(
        &'a self,
        req: &'a TurnRequest,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<BackendRun>> + Send + 'a>> {
        Box::pin(pi::PiRuntime::run_turn(self, req))
    }
    fn abort<'a>(
        &'a self,
        session_id: &'a str,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + 'a>> {
        Box::pin(pi::PiRuntime::abort(self, session_id))
    }
}

impl Backend for codex::CodexRuntime {
    fn kind(&self) -> BackendKind {
        BackendKind::Codex
    }
    fn capabilities(&self) -> BackendCapabilities {
        BackendCapabilities::for_kind(BackendKind::Codex)
    }
    fn run_turn<'a>(
        &'a self,
        req: &'a TurnRequest,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<BackendRun>> + Send + 'a>> {
        Box::pin(codex::CodexRuntime::run_turn(self, req))
    }
    fn abort<'a>(
        &'a self,
        session_id: &'a str,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + 'a>> {
        Box::pin(codex::CodexRuntime::abort(self, session_id))
    }
}

pub struct BackendRuntime {
    pi: pi::PiRuntime,
    codex: codex::CodexRuntime,
}

impl Default for BackendRuntime {
    fn default() -> Self {
        Self::new()
    }
}

impl BackendRuntime {
    pub fn new() -> Self {
        Self {
            pi: pi::PiRuntime::new(),
            codex: codex::CodexRuntime::new(),
        }
    }

    /// Dispatches through the [`Backend`] trait so future runtimes plug in
    /// without touching this match.
    fn backend(&self, kind: BackendKind) -> Option<&dyn Backend> {
        match kind {
            BackendKind::Pi => Some(&self.pi),
            BackendKind::Codex => Some(&self.codex),
            BackendKind::Native => None,
        }
    }

    /// Runs one turn. `Err` means the turn started and then failed — the caller
    /// must not replay the prompt, or the work would happen twice.
    pub async fn run_turn(&self, kind: BackendKind, req: &TurnRequest) -> Result<BackendRun> {
        match kind {
            BackendKind::Pi => self.pi.run_turn(req).await,
            BackendKind::Codex => self.codex.run_turn(req).await,
            BackendKind::Native => Ok(BackendRun::Unavailable(
                "native loop is not an external backend".to_string(),
            )),
        }
    }

    /// L4 policy plane: plans the degradation chain from `routing.json`,
    /// tries each backend in order (applying the rule's policy overrides),
    /// and returns the first [`BackendRun::Completed`]. An exhausted chain
    /// yields the last `Unavailable` so the caller can fall back to native.
    pub async fn run_turn_routed(
        &self,
        req: &TurnRequest,
        configured: Option<&str>,
    ) -> Result<(BackendKind, BackendRun)> {
        let config = routing::RouteConfig::load(&crate::config::openpi_dir());
        let steps = routing::plan(req, configured, &config);
        let mut last_kind = steps
            .first()
            .map(|s| s.kind)
            .unwrap_or(BackendKind::Native);
        let mut last_reason = "no external backend configured".to_string();
        for step in &steps {
            let mut req = req.clone();
            step.apply(&mut req.policy);
            last_kind = step.kind;
            let Some(backend) = self.backend(step.kind) else {
                continue;
            };
            // An adapter that cannot take images says so once, out loud, right
            // where the turn is actually served. Silence here is exactly the bug
            // D1b recorded: the user asks about a screenshot the model never got.
            let images_dropped =
                req.has_images() && !backend.capabilities().image_attachments;
            match backend.run_turn(&req).await {
                Ok(BackendRun::Unavailable(reason)) => {
                    warn!(
                        "{} backend unavailable ({}); degrading down the chain",
                        step.kind.as_str(),
                        reason
                    );
                    last_reason = reason;
                    continue;
                }
                Ok(run) => {
                    if images_dropped {
                        report_dropped_images(&req, step.kind);
                    }
                    // The model plane is reported the same way: a field this
                    // backend cannot honour is said out loud where the turn is
                    // actually served, not left for the user to infer from a
                    // different answer length than native gave.
                    report_dropped_model_params(&req, step.kind);
                    return Ok((step.kind, run));
                }
                Err(err) => {
                    // The turn started and failed, but the images were still
                    // never sent — report before surfacing the error.
                    if images_dropped {
                        report_dropped_images(&req, step.kind);
                    }
                    report_dropped_model_params(&req, step.kind);
                    return Err(err);
                }
            }
        }
        // Chain exhausted: the caller replays this turn on the native loop, so
        // *that* is the backend the model's metadata meets. Reporting here is
        // what keeps native's one dropped field visible instead of implied.
        report_dropped_model_params(req, BackendKind::Native);
        Ok((last_kind, BackendRun::Unavailable(last_reason)))
    }

    /// Best-effort interrupt for the conversation (pi `abort`, codex
    /// `turn/interrupt`). Called in addition to cancelling the token.
    pub async fn abort(&self, session_id: &str) {
        self.pi.abort(session_id).await;
        self.codex.abort(session_id).await;
    }

    pub async fn shutdown(&self) {
        self.pi.shutdown().await;
        self.codex.shutdown().await;
    }
}

pub type SharedRuntime = Arc<BackendRuntime>;

// ---------------------------------------------------------------------------
// Helpers shared by the adapters
// ---------------------------------------------------------------------------

pub(crate) fn emit(req: &TurnRequest, event: Value) {
    let _ = req.event_tx.send((req.session_id.clone(), event));
}

/// Announces images an adapter cannot carry, instead of dropping them silently.
///
/// The composer already refuses to attach images to a backend whose
/// [`BackendCapabilities::image_attachments`] is false, so this is the backstop
/// for the paths that cannot ask first (IPC/SDK/mobile clients, and a turn that
/// routes to pi/codex after the user attached images in native).
pub(crate) fn report_dropped_images(req: &TurnRequest, kind: BackendKind) {
    let count = req.images.len();
    if count == 0 {
        return;
    }
    warn!(
        "{} backend cannot carry images: dropping {} image(s) for session {}",
        kind.as_str(),
        count,
        req.session_id
    );
    emit(
        req,
        json!({
            "type": "images_dropped",
            "backend": kind.as_str(),
            "count": count,
            "capability": "imageAttachments",
            // The text turn still ran; say what the user has to do about it.
            "message": format!(
                "{} 底座不支持图片，本轮已忽略 {} 张图片（文字部分照常发送）",
                kind.as_str(),
                count
            ),
        }),
    );
}

/// Fields already reported, so a long conversation warns once per (backend,
/// field) instead of once per turn. A native turn drops `context_window` every
/// single time; a per-turn warning would be noise nobody reads.
static REPORTED_MODEL_FIELDS: Mutex<Vec<(BackendKind, &'static str)>> = Mutex::new(Vec::new());

/// Returns `true` the first time `kind`/`field` is seen in `store`.
///
/// Split out from the static so the dedup rule itself is testable without
/// touching process-global state.
fn first_report(
    store: &Mutex<Vec<(BackendKind, &'static str)>>,
    kind: BackendKind,
    field: &'static str,
) -> bool {
    let mut seen = match store.lock() {
        Ok(guard) => guard,
        // A panicking test thread must not turn every later report into a panic.
        Err(poisoned) => poisoned.into_inner(),
    };
    if seen.contains(&(kind, field)) {
        return false;
    }
    seen.push((kind, field));
    true
}

/// The event the UI reads when a declared capability had no effect.
fn model_params_reduced_event(
    kind: BackendKind,
    dropped: &[(&'static str, &'static str)],
) -> Value {
    let fields = dropped
        .iter()
        .map(|(field, reason)| json!({ "field": field, "reason": reason }))
        .collect::<Vec<_>>();
    let names = dropped
        .iter()
        .map(|(field, _)| *field)
        .collect::<Vec<_>>()
        .join(", ");
    json!({
        "type": "model_params_reduced",
        "backend": kind.as_str(),
        "fields": fields,
        // The turn still runs; say what did not apply and why.
        "message": format!(
            "{} 底座不消费模型声明的 {}（本轮照常执行，但该字段在此底座的预算/截断行为上与 native 不同）",
            kind.as_str(),
            names
        ),
    })
}

/// Announces declared model capabilities a backend cannot honour, instead of
/// dropping them silently.
///
/// Mirrors [`report_dropped_images`]: one `warn!` per (backend, field) so the
/// log explains the cross-backend behavioural difference, plus an event so the
/// UI can show it. Returns what it reported this call, which is how the tests
/// prove the path is not silent.
pub(crate) fn report_dropped_model_params(
    req: &TurnRequest,
    kind: BackendKind,
) -> Vec<(&'static str, &'static str)> {
    let fresh: Vec<(&'static str, &'static str)> = dropped_model_fields(req.spec.as_ref(), kind)
        .into_iter()
        .filter(|(field, _)| first_report(&REPORTED_MODEL_FIELDS, kind, field))
        .collect();
    for (field, reason) in &fresh {
        warn!(
            "{} backend drops the model's `{}`: {} (the turn still runs; the declared \
             window/budget does not apply on this backend)",
            kind.as_str(),
            field,
            reason
        );
    }
    if !fresh.is_empty() {
        emit(req, model_params_reduced_event(kind, &fresh));
    }
    fresh
}

/// Journals an assistant message built from pi's message shape:
/// `{content:[{type:"text"|"thinking"|"toolCall"}], usage:{...}, stopReason}`
pub(crate) fn journal_pi_assistant(
    journal: &mut SessionJournal,
    req: &TurnRequest,
    message: &Value,
) {
    let content = message
        .get("content")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut text = String::new();
    let mut reasoning = String::new();
    let mut calls = Vec::new();
    for block in &content {
        match block.get("type").and_then(Value::as_str) {
            Some("text") => {
                if let Some(t) = block.get("text").and_then(Value::as_str) {
                    text.push_str(t);
                }
            }
            Some("thinking") => {
                if let Some(t) = block.get("thinking").and_then(Value::as_str) {
                    reasoning.push_str(t);
                }
            }
            Some("toolCall") => {
                let id = block
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("call")
                    .to_string();
                let name = block
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("tool")
                    .to_string();
                let args = block.get("arguments").cloned().unwrap_or(Value::Null);
                calls.push(crate::protocol::ToolCall {
                    id,
                    r#type: "function".to_string(),
                    function: crate::protocol::FunctionCall {
                        name,
                        arguments: args.to_string(),
                    },
                });
            }
            _ => {}
        }
    }
    let (input, output, cache_read, cache_write) = usage_counts(message);
    let stop = message
        .get("stopReason")
        .and_then(Value::as_str)
        .unwrap_or("stop")
        .to_string();
    let _ = journal.append_assistant_message(
        &text,
        &reasoning,
        &calls,
        &req.provider,
        &req.model,
        input,
        output,
        cache_read,
        cache_write,
        &stop,
    );
}

pub(crate) fn usage_counts(message: &Value) -> (usize, usize, usize, usize) {
    let usage = message.get("usage").unwrap_or(&Value::Null);
    let read = |key: &str| {
        usage
            .get(key)
            .and_then(Value::as_u64)
            .or_else(|| {
                usage
                    .get("cost")
                    .and_then(|c| c.get(key))
                    .and_then(Value::as_u64)
            })
            .unwrap_or(0) as usize
    };
    (
        read("input"),
        read("output"),
        read("cacheRead").max(read("cache_read")),
        read("cacheWrite").max(read("cache_write")),
    )
}

/// A compact transcript of the conversation so far, for a backend that joins an
/// existing conversation (the user just switched backends, or a backend session
/// binding was lost). Without it a switch silently drops all context.
///
/// Returns `None` for a fresh conversation, so the first turn is never polluted.
pub(crate) fn context_digest(session_id: &str, max_chars: usize) -> Option<String> {
    // `load_raw_history_messages`, not `load_history_messages`: the latter is
    // the *native* context window (last 5 turns, already collapsed into a
    // summary), so re-summarising it loses the user's own words twice over.
    let history = SessionJournal::open(session_id).load_raw_history_messages();
    build_digest(&history, max_chars)
}

/// How many user instructions the handoff carries. One instruction expands into
/// dozens of journal entries, so this is a turn count, never a message count.
///
/// Trade-off: each turn costs its instruction plus its conclusion
/// ([`DIGEST_USER_CHARS`] + [`DIGEST_ANSWER_CHARS`]), so this is the main lever
/// on digest size. Four is where a backend that just took over still sees the
/// line of work without the digest growing past
/// [`DEFAULT_DIGEST_BUDGET`].
const DIGEST_TURNS: usize = 4;
/// Upper bound for one user instruction inside the digest.
///
/// Trade-off: a user message can be a pasted log of tens of KB. Cutting at 1200
/// chars keeps the *intent* (which is stated in the first lines) and drops the
/// pasted body — the part the previous backend already acted on.
const DIGEST_USER_CHARS: usize = 1200;
/// Upper bound for the assistant message that closed a turn.
///
/// Trade-off: the conclusion is what stops the next backend from redoing the
/// work, but the conclusion is also where the model rambles. 900 chars keeps a
/// verdict plus a few bullets.
const DIGEST_ANSWER_CHARS: usize = 900;
/// Upper bound for the one-line reminder of the session's opening instruction.
///
/// Trade-off: the opening instruction defines the goal, yet it is history, so it
/// gets a quarter of a normal instruction's budget and is dropped outright when
/// it would eat the room the newest turns need.
const DIGEST_OPENING_CHARS: usize = 400;

/// One user instruction plus whatever the assistant concluded while handling it.
struct DigestTurn {
    user: String,
    /// Text of the last assistant message that actually carried prose — the
    /// turn's conclusion, not the "let me run X" preamble before the last tool.
    answer: Option<String>,
    tool_results: usize,
}

/// Groups a journal history into user turns.
///
/// Sampling by message count is what broke the handoff: measured on a real
/// session of 18 user / 269 assistant / 320 toolResult entries, "the last 8
/// messages" is seven tool results plus one fragment of prose. The user's
/// intent — the only part the next backend cannot re-derive — was dropped
/// every single time, which is the amnesia reported after a backend switch.
fn digest_turns(history: &[crate::protocol::ChatMessage]) -> Vec<DigestTurn> {
    let mut turns: Vec<DigestTurn> = Vec::new();
    for message in history {
        match message.role.as_str() {
            "user" => {
                let Some(text) = message_text(message) else {
                    continue;
                };
                let text = flatten(&text);
                if text.is_empty() {
                    continue;
                }
                turns.push(DigestTurn {
                    user: text,
                    answer: None,
                    tool_results: 0,
                });
            }
            "assistant" => {
                let Some(turn) = turns.last_mut() else {
                    continue;
                };
                if let Some(text) = message_text(message) {
                    let text = flatten(&text);
                    // Keep the newest non-empty prose: later messages in a turn
                    // are the ones written after the final tool call.
                    if !text.is_empty() {
                        turn.answer = Some(text);
                    }
                }
            }
            "tool" | "toolResult" => {
                if let Some(turn) = turns.last_mut() {
                    turn.tool_results += 1;
                }
            }
            _ => {}
        }
    }
    turns
}

fn flatten(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn build_digest(history: &[crate::protocol::ChatMessage], max_chars: usize) -> Option<String> {
    let mut turns = digest_turns(history);
    // The caller already appended the prompt we are about to send: a trailing
    // turn with no answer and no tool activity is *this* turn, not history.
    if turns
        .last()
        .map(|t| t.answer.is_none() && t.tool_results == 0)
        == Some(true)
    {
        turns.pop();
    }
    if turns.is_empty() || !turns.iter().any(|t| t.answer.is_some()) {
        return None;
    }

    let start = turns.len().saturating_sub(DIGEST_TURNS);
    // Newest turns first: the instruction in flight matters more than history.
    // The first block is added even when it alone exceeds the budget —
    // truncating the newest instruction to nothing is exactly the failure this
    // digest exists to prevent.
    let mut blocks: Vec<String> = Vec::new();
    let mut used = 0usize;
    for turn in turns[start..].iter().rev() {
        let block = render_digest_turn(turn);
        let len = block.chars().count();
        if !blocks.is_empty() && used + len > max_chars {
            break;
        }
        used += len;
        blocks.push(block);
    }
    blocks.reverse();

    let mut body = String::new();
    // The opening instruction is what defines the actual goal; a long session's
    // tail reads as busywork without it. Added only when it does not eat the
    // budget the newest instructions need.
    if start > 0 {
        let opening = format!(
            "- 会话起点: {}\n",
            truncate_chars(&turns[0].user, DIGEST_OPENING_CHARS)
        );
        if used + opening.chars().count() <= max_chars {
            body.push_str(&opening);
        }
    }
    for block in &blocks {
        body.push_str(block);
    }
    Some(format!(
        "[OpenPI 上下文接力] 以下是本对话已有的进展（此前的轮次由另一个执行底座完成）。直接接着用户的指令继续，不要重述、不要重复执行已完成的工作：\n{body}"
    ))
}

fn render_digest_turn(turn: &DigestTurn) -> String {
    let mut block = format!("- 用户: {}\n", truncate_chars(&turn.user, DIGEST_USER_CHARS));
    if let Some(answer) = &turn.answer {
        block.push_str(&format!(
            "  助手结论: {}\n",
            truncate_chars(answer, DIGEST_ANSWER_CHARS)
        ));
    }
    if turn.tool_results > 0 {
        block.push_str(&format!("  （本轮执行了 {} 次工具调用）\n", turn.tool_results));
    }
    block
}

fn message_text(message: &crate::protocol::ChatMessage) -> Option<String> {
    use crate::protocol::ChatContent;
    match message.content.as_ref()? {
        ChatContent::Text(text) => Some(text.clone()),
        ChatContent::Parts(parts) => {
            let joined = parts
                .iter()
                .filter_map(|part| match part {
                    crate::protocol::ChatContentPart::Text { text, .. } => Some(text.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n");
            Some(joined)
        }
    }
}

fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max).collect();
    out.push('…');
    out
}

/// Tool result text for the journal from a pi `tool_execution_end` event.
pub(crate) fn pi_tool_result_text(event: &Value) -> (String, bool) {
    let is_error = event
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let text = event
        .get("result")
        .and_then(|r| r.get("content"))
        .and_then(Value::as_array)
        .map(|blocks| {
            blocks
                .iter()
                .filter_map(|b| b.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("\n")
        })
        .filter(|s| !s.is_empty())
        .or_else(|| {
            event
                .get("result")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_default();
    (text, is_error)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn model_spec(context_window: usize, max_tokens: usize, reasoning: bool) -> ModelConfig {
        ModelConfig {
            id: "m".into(),
            name: None,
            provider: "gateway".into(),
            base_url: "https://relay.example.test/v1".into(),
            api_key: "sk".into(),
            context_window,
            max_tokens,
            reasoning,
            sampling_params_by_thinking_level: None,
            prompt_cache: crate::config::PromptCacheMode::Auto,
        }
    }

    /// A4: one table answers "what does this backend do with context_window /
    /// max_tokens / reasoning", and every entry names the channel it rides (or
    /// why it cannot be honoured). Without it the same model silently truncated
    /// and budgeted differently per backend.
    #[test]
    fn model_capability_table_names_a_channel_or_a_reason() {
        for (kind, caps) in ModelCapabilities::table() {
            assert_eq!(caps, ModelCapabilities::for_kind(kind), "{} missing", kind.as_str());
            for support in [caps.context_window, caps.max_tokens, caps.reasoning] {
                // Every cell is documented: a channel, or a reason. Never blank.
                assert!(
                    support.detail().len() > 10,
                    "{} has an undocumented model-capability cell",
                    kind.as_str()
                );
            }
        }
    }

    /// The two external backends consume all three fields; the native loop is
    /// honest about the one it cannot (`context_window` reaches only the desktop
    /// context meter — its history window is counted in turns and bytes).
    #[test]
    fn native_is_the_only_backend_that_drops_a_declared_capability() {
        let spec = model_spec(200_000, 8_192, true);

        let native = dropped_model_fields(Some(&spec), BackendKind::Native);
        assert_eq!(native.len(), 1, "{native:?}");
        assert_eq!(native[0].0, "context_window");
        assert!(native[0].1.contains("turns"), "{}", native[0].1);

        for kind in [BackendKind::Pi, BackendKind::Codex] {
            assert!(
                dropped_model_fields(Some(&spec), kind).is_empty(),
                "{} must honour every declared field",
                kind.as_str()
            );
        }

        // A turn that declares nothing drops nothing, whatever the backend.
        for kind in [BackendKind::Native, BackendKind::Pi, BackendKind::Codex] {
            assert!(dropped_model_fields(None, kind).is_empty());
        }
    }

    /// The warning path itself: a dropped field is named on the session channel
    /// (for the UI) and in the log, instead of vanishing. D1b's lesson — silence
    /// is the bug.
    #[test]
    fn a_dropped_capability_is_announced_not_silent() {
        let dropped = dropped_model_fields(Some(&model_spec(200_000, 8_192, true)), BackendKind::Native);
        let event = model_params_reduced_event(BackendKind::Native, &dropped);
        assert_eq!(event["type"], "model_params_reduced");
        assert_eq!(event["backend"], "native");
        assert_eq!(event["fields"][0]["field"], "context_window");
        assert!(event["fields"][0]["reason"]
            .as_str()
            .unwrap()
            .contains("turns"));
        assert!(event["message"].as_str().unwrap().contains("context_window"));

        // Reported through the real entry point as well: a fresh store reports
        // it, and the same (backend, field) is never warned twice — a native turn
        // would otherwise warn on every single turn.
        let store: Mutex<Vec<(BackendKind, &'static str)>> = Mutex::new(Vec::new());
        assert!(first_report(&store, BackendKind::Native, "context_window"));
        assert!(!first_report(&store, BackendKind::Native, "context_window"));
        // Different backend, same field name: its own report.
        assert!(first_report(&store, BackendKind::Pi, "context_window"));
    }

    #[test]
    fn parse_accepts_known_spellings() {
        assert_eq!(BackendKind::parse("pi"), Some(BackendKind::Pi));
        assert_eq!(BackendKind::parse(" PI "), Some(BackendKind::Pi));
        assert_eq!(BackendKind::parse("codex"), Some(BackendKind::Codex));
        assert_eq!(BackendKind::parse("native"), Some(BackendKind::Native));
        assert_eq!(BackendKind::parse("gpt5"), None);
        assert_eq!(BackendKind::parse(""), None);
    }

    #[test]
    fn resolve_defaults_to_native_and_accepts_explicit_choices() {
        // No env override in this test process; explicit choices win.
        assert_eq!(BackendKind::resolve(Some("pi")), BackendKind::Pi);
        assert_eq!(BackendKind::resolve(Some(" Codex ")), BackendKind::Codex);
        assert_eq!(BackendKind::resolve(Some("native")), BackendKind::Native);
        // An unset or unrecognised value must never silently move the runtime.
        assert_eq!(BackendKind::resolve(None), BackendKind::Native);
        assert_eq!(BackendKind::resolve(Some("gpt5")), BackendKind::Native);
    }

    #[test]
    fn model_label_omits_unknown_provider() {
        let (tx, _rx) = broadcast::channel(8);
        let mut req = TurnRequest {
            session_id: "s".into(),
            cwd: ".".into(),
            prompt: "hi".into(),
            images: Vec::new(),
            provider: "gateway".into(),
            model: "m".into(),
            spec: None,
            policy: TurnPolicy::default(),
            cancel: CancellationToken::new(),
            event_tx: tx,
        };
        assert_eq!(req.model_label(), "gateway/m");
        req.provider.clear();
        assert_eq!(req.model_label(), "m");
    }

    #[test]
    fn overlay_carries_runtime_facts_persona_personal_and_skills() {
        let (tx, _rx) = broadcast::channel(8);
        let policy = TurnPolicy {
            persona_directive: Some("PERSONA-CONTRACT".into()),
            personal_directive: Some("RETRIEVED-MEMORY".into()),
            skills_directive: Some("SKILL-LIST".into()),
            ..TurnPolicy::default()
        };
        let req = TurnRequest {
            session_id: "s".into(),
            cwd: ".".into(),
            prompt: "hi".into(),
            images: Vec::new(),
            provider: "gateway".into(),
            model: "m".into(),
            spec: None,
            policy,
            cancel: CancellationToken::new(),
            event_tx: tx,
        };
        let overlay = runtime_overlay(&req, BackendKind::Codex);
        assert!(overlay.contains("Runtime facts for this turn"));
        assert!(overlay.contains("PERSONA-CONTRACT"), "{overlay}");
        // Retrieved memory is per-turn context: an external backend that never
        // sees it runs the same conversation with none of the user's history.
        assert!(overlay.contains("RETRIEVED-MEMORY"), "{overlay}");
        assert!(overlay.contains("SKILL-LIST"), "{overlay}");
        // The user's own words never enter the overlay.
        assert!(!overlay.contains("\nhi"), "{overlay}");
    }

    #[test]
    fn usage_reads_pi_shape() {
        let msg = serde_json::json!({
            "usage": {"input": 100, "output": 20, "cacheRead": 30, "cacheWrite": 5}
        });
        assert_eq!(usage_counts(&msg), (100, 20, 30, 5));
        assert_eq!(usage_counts(&serde_json::json!({})), (0, 0, 0, 0));
    }

    fn msg(role: &str, text: &str) -> crate::protocol::ChatMessage {
        let mut message = crate::protocol::ChatMessage::user(text);
        message.role = role.to_string();
        message
    }

    #[test]
    fn usage_absorb_takes_the_max_across_backend_shapes() {
        // pi nests usage under `usage`; codex nests its payload under `turn`.
        let mut usage = TurnUsage::default();
        usage.absorb(&serde_json::json!({
            "usage": {"input": 100, "output": 20, "cacheRead": 30}
        }));
        usage.absorb(&serde_json::json!({
            "usage": {"input": 120, "output": 15, "cost": {"cache_read": 40, "cache_write": 7}}
        }));
        assert_eq!(usage.input_tokens, 120);
        assert_eq!(usage.output_tokens, 20);
        assert_eq!(usage.cache_read_tokens, 40);
        assert_eq!(usage.cache_write_tokens, 7);
    }

    #[test]
    fn backends_declare_their_non_user_channel() {
        // Only codex has a per-turn developer channel; pi keeps its overlay on
        // the prompt. Getting this backwards would push machine text back into
        // the user's own message.
        assert!(codex::CodexRuntime::default().capabilities().inject_channel);
        assert!(!pi::PiRuntime::default().capabilities().inject_channel);
    }

    #[test]
    fn capability_table_is_the_single_source_of_truth() {
        // The runtimes, the daemon payload and the desktop UI must never
        // disagree: if someone edits a runtime's capabilities without the
        // table (or the reverse), the UI starts offering what the backend
        // refuses. Pin them together.
        use super::Backend as _;
        assert_eq!(
            pi::PiRuntime::default().capabilities(),
            BackendCapabilities::for_kind(BackendKind::Pi)
        );
        assert_eq!(
            codex::CodexRuntime::default().capabilities(),
            BackendCapabilities::for_kind(BackendKind::Codex)
        );
        for (kind, caps) in BackendCapabilities::table() {
            assert_eq!(
                caps,
                BackendCapabilities::for_kind(kind),
                "{} is missing from the table",
                kind.as_str()
            );
        }
    }

    #[test]
    fn native_declares_no_separate_store_but_a_real_channel() {
        // The built-in loop's "store" *is* the journal, so a resume replays it;
        // claiming native_resume would make the daemon skip that replay and
        // hand the loop an empty history.
        let caps = BackendCapabilities::for_kind(BackendKind::Native);
        assert!(!caps.native_resume);
        assert!(caps.inject_channel);
    }

    #[test]
    fn external_adapters_declare_no_image_path() {
        // `TurnRequest.images` has no route into pi's RPC turn or codex's
        // `turn/start`: both adapters send the text prompt and nothing else.
        // Declaring pi as capable (its CLI can take images) would only describe
        // the binary, not our adapter — the user would attach a screenshot and
        // watch it vanish.
        assert!(!BackendCapabilities::for_kind(BackendKind::Pi).image_attachments);
        assert!(!BackendCapabilities::for_kind(BackendKind::Codex).image_attachments);
        assert!(BackendCapabilities::for_kind(BackendKind::Native).image_attachments);
    }

    #[test]
    fn images_build_an_inline_data_url() {
        let image = TurnImage {
            media_type: "image/webp".into(),
            data_base64: "QUJD".into(),
        };
        assert_eq!(image.data_url(), "data:image/webp;base64,QUJD");
    }

    #[test]
    fn dropped_images_are_announced_on_the_session_channel() {
        // D1b's actual failure mode was silence: the turn ran, the answer
        // ignored the picture, and nothing said why. A text-only adapter now has
        // to say it on the channel the UI already listens to.
        let (tx, mut rx) = broadcast::channel(8);
        let req = TurnRequest {
            session_id: "s1".into(),
            cwd: ".".into(),
            prompt: "这是什么报错？".into(),
            images: vec![
                TurnImage {
                    media_type: "image/png".into(),
                    data_base64: "AAA".into(),
                },
                TurnImage {
                    media_type: "image/png".into(),
                    data_base64: "BBB".into(),
                },
            ],
            provider: "gateway".into(),
            model: "m".into(),
            spec: None,
            policy: TurnPolicy::default(),
            cancel: CancellationToken::new(),
            event_tx: tx.clone(),
        };
        assert!(req.has_images());

        report_dropped_images(&req, BackendKind::Pi);
        let (session, event) = rx.try_recv().expect("the drop must be reported");
        assert_eq!(session, "s1");
        assert_eq!(event["type"], "images_dropped");
        assert_eq!(event["backend"], "pi");
        assert_eq!(event["count"], 2);
        assert_eq!(event["capability"], "imageAttachments");
        assert!(
            event["message"].as_str().unwrap().contains("2"),
            "the notice has to name how many were lost: {event}"
        );

        // A text-only turn must not invent an event.
        let (tx2, mut rx2) = broadcast::channel(8);
        let text_only = TurnRequest {
            images: Vec::new(),
            event_tx: tx2,
            ..req.clone()
        };
        assert!(!text_only.has_images());
        report_dropped_images(&text_only, BackendKind::Codex);
        assert!(rx2.try_recv().is_err());
    }

    #[test]
    fn capabilities_serialize_as_camel_case_for_the_ui() {
        // The desktop reads these keys verbatim; snake_case silently yields
        // `undefined`, which the UI would treat as "supported".
        let value = serde_json::to_value(BackendCapabilities::for_kind(BackendKind::Codex)).unwrap();
        assert_eq!(value["imageAttachments"], serde_json::json!(false));
        assert_eq!(value["injectChannel"], serde_json::json!(true));
        assert_eq!(value["nativeResume"], serde_json::json!(true));
        assert_eq!(value["budgetEnforced"], serde_json::json!(true));
        assert!(
            value.get("image_attachments").is_none(),
            "snake_case key leaked: {value}"
        );
    }

    #[test]
    fn codex_token_usage_is_read_from_its_own_notification() {
        // `thread/tokenUsage/updated` is codex's only accounting channel; the
        // `turn/completed` turn object has no usage field, so absorbing just the
        // turn left every codex turn at 0 tokens (and 0 in the journal).
        let params = serde_json::json!({
            "threadId": "t",
            "turnId": "u",
            "tokenUsage": {
                "total": {"totalTokens": 99_000, "inputTokens": 99_000,
                          "cachedInputTokens": 99_000, "outputTokens": 99_000},
                // `last` wins: `total` is the whole thread and would
                // double-count across turns.
                "last": {"totalTokens": 1230, "inputTokens": 1200,
                         "cachedInputTokens": 200, "cacheWriteInputTokens": 5,
                         "outputTokens": 30},
            },
        });
        let mut usage = TurnUsage::default();
        usage.absorb_codex_token_usage(&params);
        assert_eq!(
            (
                usage.input_tokens,
                usage.output_tokens,
                usage.cache_read_tokens,
                usage.cache_write_tokens
            ),
            (1200, 30, 200, 5)
        );

        // A thread that only reports `total` still yields numbers instead of
        // silently staying at zero.
        let only_total = serde_json::json!({
            "tokenUsage": {"total": {"inputTokens": 700, "outputTokens": 7}},
        });
        let mut usage = TurnUsage::default();
        usage.absorb_codex_token_usage(&only_total);
        assert_eq!((usage.input_tokens, usage.output_tokens), (700, 7));

        // Unknown shapes must not panic or invent numbers.
        let mut usage = TurnUsage::default();
        usage.absorb_codex_token_usage(&serde_json::json!({}));
        assert_eq!(usage, TurnUsage::default());
    }

    #[test]
    fn digest_is_absent_until_the_assistant_has_replied() {
        // First turn of a conversation: only the user prompt so far.
        assert!(build_digest(&[msg("user", "hello")], 2000).is_none());
        assert!(build_digest(&[], 2000).is_none());
        // A turn that only produced tool output has no conclusion to hand over.
        assert!(build_digest(
            &[msg("user", "hello"), msg("toolResult", "ok")],
            2000
        )
        .is_none());
    }

    #[test]
    fn digest_keeps_user_intent_through_tool_noise() {
        // Regression: a real session measured 18 user / 269 assistant / 320
        // toolResult entries. Sampling "the last 8 messages" therefore handed
        // the next backend seven tool results and one fragment of prose — the
        // user's instructions were silently dropped on every backend switch.
        let mut history = Vec::new();
        for turn in 1..=6 {
            history.push(msg("user", &format!("第 {turn} 个需求：把索引改成增量更新")));
            for step in 0..10 {
                history.push(msg("assistant", &format!("第 {turn} 轮第 {step} 步，跑一下")));
                history.push(msg("toolResult", &format!("tool output {step}")));
            }
            history.push(msg("assistant", &format!("第 {turn} 轮结论：改完了")));
        }
        let digest = build_digest(&history, DEFAULT_DIGEST_BUDGET).unwrap();
        // The four most recent turns survive, with the user's own words intact.
        for turn in 3..=6 {
            assert!(
                digest.contains(&format!("第 {turn} 个需求")),
                "turn {turn} lost from the handoff:\n{digest}"
            );
            assert!(digest.contains(&format!("第 {turn} 轮结论")));
        }
        assert!(!digest.contains("第 2 个需求"), "older turns should be dropped");
        // ...but the opening instruction (the actual goal) is always kept.
        assert!(
            digest.contains("会话起点: 第 1 个需求"),
            "the session's opening goal was dropped:\n{digest}"
        );
        // Tool activity is summarised, never echoed.
        assert!(digest.contains("次工具调用"));
        assert!(!digest.contains("tool output"));
        // Assistant preambles lose to the turn's actual conclusion.
        assert!(!digest.contains("第 6 轮第 0 步"));
    }

    #[test]
    fn digest_ignores_the_prompt_that_is_about_to_be_sent() {
        // agent_loop appends the user message before dispatching the turn, so
        // the digest must not echo the prompt in flight back to the backend.
        let history = vec![
            msg("user", "第一轮问题"),
            msg("assistant", "第一轮回答"),
            msg("user", "第二轮问题"),
        ];
        let digest = build_digest(&history, 2000).unwrap();
        assert!(digest.contains("第一轮问题"));
        assert!(digest.contains("助手结论: 第一轮回答"));
        assert!(!digest.contains("第二轮问题"), "prompt in flight was echoed");
    }

    #[test]
    fn digest_respects_the_character_budget() {
        let history: Vec<_> = (0..6)
            .flat_map(|i| {
                [
                    msg("user", &format!("问题{i} {}", "a".repeat(300))),
                    msg("assistant", &format!("回答{i} {}", "b".repeat(300))),
                ]
            })
            .collect();
        let digest = build_digest(&history, 200).unwrap();
        assert!(digest.contains("上下文接力"));
        // The newest instruction always survives — a turn truncated to nothing
        // is the failure mode this digest exists to prevent.
        assert!(digest.contains("- 用户: 问题5"));
        // ...but a single oversized turn must not drag older ones in with it.
        assert!(
            !digest.contains("问题4") && !digest.contains("问题0"),
            "older turns leaked past the budget:\n{digest}"
        );
        assert!(
            digest.chars().count() < 700,
            "digest was not bounded: len={} out={digest}",
            digest.chars().count()
        );
    }

    #[test]
    fn digest_respects_the_default_budget() {
        // Pinned to the *exported* constant: every backend's handoff is paid for
        // on each turn it runs, so a digest that quietly grows past the budget
        // inflates every request after a backend switch.
        let mut history = Vec::new();
        for i in 0..12 {
            history.push(msg("user", &format!("需求{i} {}", "u".repeat(900))));
            history.push(msg("assistant", &format!("结论{i} {}", "a".repeat(700))));
            for _ in 0..5 {
                history.push(msg("toolResult", &"t".repeat(2_000)));
            }
        }
        // The prompt in flight: already journaled, must not be echoed.
        history.push(msg("user", "这次的新需求"));
        let digest = build_digest(&history, DEFAULT_DIGEST_BUDGET).unwrap();

        // The body (everything after the one-line header) is what the builder caps.
        let body = digest.split_once('\n').map(|(_, rest)| rest).unwrap_or("");
        assert!(
            body.chars().count() <= DEFAULT_DIGEST_BUDGET,
            "digest body blew past DEFAULT_DIGEST_BUDGET: len={} budget={DEFAULT_DIGEST_BUDGET}",
            body.chars().count()
        );
        // The cap must bind on the turn *count*, not by emptying the newest turn.
        assert_eq!(
            digest.matches("- 用户:").count(),
            DIGEST_TURNS,
            "expected exactly DIGEST_TURNS turns in the handoff:\n{digest}"
        );
        assert!(digest.contains("- 用户: 需求11"));
        // Older turns are the ones dropped, and the goal survives as the opening line.
        assert!(!digest.contains("需求6"));
        assert!(digest.contains("会话起点: 需求0"));
        // No tool output leaks into a digest: it is summarised as a count.
        assert!(!digest.contains("ttttt"));
    }

    #[test]
    fn native_system_prompt_is_built_from_the_shared_operating_rules() {
        let prompt = native_system_prompt(
            "/tmp/ws",
            "Runtime facts for this turn (authoritative — do not re-derive them):",
            "综合稳健（General）",
            0.42,
            "\n\nPERSONA",
            "\n\nSKILLS",
            "\n\nPERSONAL",
        );
        // The distinctive sentence of OPERATING_RULES must be there exactly once:
        // this is the drift guard for B2 (native used a reworded copy before).
        assert_eq!(
            prompt
                .matches("Answer the question that was asked, first.")
                .count(),
            1,
            "native prompt must carry the shared rules verbatim and only once:\n{prompt}"
        );
        assert!(prompt.contains(OPERATING_RULES));
        // Native-only material is appended *after* the shared rules, not mixed in.
        let rules_at = prompt.find(OPERATING_RULES).unwrap();
        let addendum_at = prompt.find(NATIVE_ONLY_ADDENDUM).unwrap();
        assert!(addendum_at > rules_at);
        // Context and per-turn overlays still reach the model.
        for needle in ["/tmp/ws", "Runtime facts", "Beta* = 0.42", "PERSONA", "SKILLS", "PERSONAL"]
        {
            assert!(prompt.contains(needle), "native prompt lost {needle:?}");
        }
        // Empty overlays contribute nothing (no stray separators).
        let bare = native_system_prompt(".", "facts", "General", 0.0, "", "", "");
        assert!(bare.trim_end().ends_with(NATIVE_ONLY_ADDENDUM));
    }

    #[test]
    fn turn_usage_event_has_one_shape_for_every_backend() {
        let usage = TurnUsage {
            input_tokens: 11,
            output_tokens: 22,
            cache_read_tokens: 33,
            cache_write_tokens: 44,
            tool_calls: 5,
            duration_ms: 678,
            model: Some("gpt-5".into()),
        };
        let keys = |value: &Value| {
            let mut keys: Vec<String> = value
                .as_object()
                .unwrap()
                .keys()
                .map(|k| k.to_string())
                .collect();
            keys.sort();
            keys
        };
        let native = turn_usage_event(BackendKind::Native, &usage);
        // The usage panel keys off the same field names whatever ran the turn.
        assert_eq!(
            keys(&native),
            keys(&turn_usage_event(BackendKind::Codex, &usage)),
        );
        assert_eq!(native["type"], json!("turn_usage"));
        assert_eq!(native["backend"], json!("native"));
        assert_eq!(native["inputTokens"], json!(11));
        assert_eq!(native["outputTokens"], json!(22));
        assert_eq!(native["cacheReadTokens"], json!(33));
        assert_eq!(native["cacheWriteTokens"], json!(44));
        assert_eq!(native["toolCalls"], json!(5));
        assert_eq!(native["durationMs"], json!(678));
        assert_eq!(native["model"], json!("gpt-5"));
        // A backend that never reported a model id must serialise as null, not vanish.
        let unknown = turn_usage_event(BackendKind::Pi, &TurnUsage::default());
        assert!(unknown.get("model").is_some());
        assert_eq!(unknown["model"], Value::Null);
    }

    #[test]
    fn tool_result_text_joins_blocks() {
        let ev = serde_json::json!({
            "result": {"content": [{"type":"text","text":"a"},{"type":"text","text":"b"}]},
            "isError": true
        });
        assert_eq!(pi_tool_result_text(&ev), ("a\nb".to_string(), true));
        assert_eq!(pi_tool_result_text(&serde_json::json!({})).0, "");
    }
}
