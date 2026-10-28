//! L4 policy plane: rule-based backend routing with graceful degradation.
//!
//! Rules live in `$OPENPI_DIR/routing.json`:
//!
//! ```json
//! {
//!   "rules": [
//!     { "backend": "codex", "promptContains": ["重构", "refactor"],
//!       "sandbox": "workspace-write", "maxToolCalls": 80 },
//!     { "backend": "pi", "promptContains": ["技能"] }
//!   ]
//! }
//! ```
//!
//! The first rule whose matchers all pass wins. Within a matcher list any
//! value counts as a hit. The winning rule may tighten the turn's policy
//! (sandbox / budgets). Whatever it picks is tried first; the remaining
//! external backends form the degradation chain — `Unavailable` moves down the
//! chain, a real `Err` aborts it (the turn already ran; replaying would double
//! work). When the chain is exhausted the caller falls back to the native
//! loop, which is always available.

use std::path::Path;

use serde::Deserialize;

use super::{BackendKind, SandboxLevel, TurnRequest};

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RouteConfig {
    #[serde(default)]
    pub rules: Vec<RouteRule>,
}

impl RouteConfig {
    pub fn load(openpi_dir: &Path) -> Self {
        match std::fs::read_to_string(openpi_dir.join("routing.json")) {
            Ok(raw) => match serde_json::from_str(&raw) {
                Ok(config) => config,
                Err(err) => {
                    tracing::warn!("routing.json is invalid ({err}); using default routing");
                    Self::default()
                }
            },
            Err(_) => Self::default(),
        }
    }
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RouteRule {
    backend: String,
    #[serde(default)]
    prompt_contains: Vec<String>,
    #[serde(default)]
    model_contains: Vec<String>,
    #[serde(default)]
    provider_contains: Vec<String>,
    #[serde(default)]
    cwd_contains: Vec<String>,
    sandbox: Option<String>,
    max_tool_calls: Option<usize>,
    time_budget_secs: Option<u64>,
}

/// One step of the degradation chain: which backend to try, and what policy
/// overrides the winning rule pinned onto the turn.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RouteStep {
    pub kind: BackendKind,
    pub sandbox: Option<SandboxLevel>,
    pub max_tool_calls: Option<usize>,
    pub time_budget_secs: Option<u64>,
}

impl RouteStep {
    pub fn apply(&self, policy: &mut super::TurnPolicy) {
        if let Some(sandbox) = self.sandbox {
            policy.sandbox = sandbox;
        }
        if let Some(max) = self.max_tool_calls {
            policy.max_tool_calls = max;
        }
        if let Some(secs) = self.time_budget_secs {
            policy.time_budget_secs = secs;
        }
    }
}

impl SandboxLevel {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "read-only" | "readonly" => Some(SandboxLevel::ReadOnly),
            "workspace-write" | "workspace" => Some(SandboxLevel::WorkspaceWrite),
            "danger-full-access" | "full" | "danger" => Some(SandboxLevel::DangerFullAccess),
            _ => None,
        }
    }
}

fn matches_any(haystack: &str, needles: &[String]) -> bool {
    needles.is_empty() || needles.iter().any(|n| haystack.contains(n))
}

fn rule_matches(rule: &RouteRule, req: &TurnRequest) -> bool {
    matches_any(&req.prompt, &rule.prompt_contains)
        && matches_any(&req.model, &rule.model_contains)
        && matches_any(&req.provider, &rule.provider_contains)
        && matches_any(&req.cwd, &rule.cwd_contains)
}

fn parse_backend(raw: &str) -> Option<BackendKind> {
    match BackendKind::parse(raw) {
        Some(kind @ (BackendKind::Codex | BackendKind::Pi)) => Some(kind),
        // The native loop is not part of the external degradation chain —
        // agent_loop always has it as the final fallback.
        _ => None,
    }
}

fn step_from_rule(rule: &RouteRule) -> Option<RouteStep> {
    Some(RouteStep {
        kind: parse_backend(&rule.backend)?,
        sandbox: rule.sandbox.as_deref().and_then(SandboxLevel::parse),
        max_tool_calls: rule.max_tool_calls,
        time_budget_secs: rule.time_budget_secs,
    })
}

/// Builds the ordered degradation chain for one turn: the first matching
/// rule's backend leads, followed by every other external backend.
pub fn plan(req: &TurnRequest, configured: Option<&str>, config: &RouteConfig) -> Vec<RouteStep> {
    let mut steps: Vec<RouteStep> = Vec::new();

    for rule in &config.rules {
        if rule_matches(rule, req) {
            if let Some(step) = step_from_rule(rule) {
                if !steps.contains(&step) {
                    steps.push(step);
                }
                break;
            }
        }
    }

    if steps.is_empty() {
        if let Some(kind) = configured.and_then(parse_backend) {
            steps.push(RouteStep {
                kind,
                sandbox: None,
                max_tool_calls: None,
                time_budget_secs: None,
            });
        }
    }

    for kind in [BackendKind::Codex, BackendKind::Pi] {
        if !steps.iter().any(|s| s.kind == kind) {
            steps.push(RouteStep {
                kind,
                sandbox: None,
                max_tool_calls: None,
                time_budget_secs: None,
            });
        }
    }
    steps
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backend::TurnPolicy;
    use tokio_util::sync::CancellationToken;
    use tokio::sync::broadcast;

    fn req(prompt: &str) -> TurnRequest {
        let (event_tx, _) = broadcast::channel(8);
        TurnRequest {
            session_id: "s".into(),
            cwd: "/tmp".into(),
            prompt: prompt.into(),
            images: Vec::new(),
            provider: "selfhosted".into(),
            model: "gemini-3.8-flash-high".into(),
            spec: None,
            policy: TurnPolicy::default(),
            cancel: CancellationToken::new(),
            event_tx,
        }
    }

    fn config(rules: serde_json::Value) -> RouteConfig {
        serde_json::from_value(rules).expect("routing config should parse")
    }

    #[test]
    fn first_matching_rule_wins_and_carries_policy_overrides() {
        let config = config(serde_json::json!({
            "rules": [
                { "backend": "codex", "promptContains": ["重构", "refactor"],
                  "sandbox": "workspace-write", "maxToolCalls": 80 },
                { "backend": "pi" }
            ]
        }));
        let steps = plan(&req("请重构这个模块"), Some("pi"), &config);
        assert_eq!(steps[0].kind, BackendKind::Codex);
        assert_eq!(steps[0].sandbox, Some(SandboxLevel::WorkspaceWrite));
        assert_eq!(steps[0].max_tool_calls, Some(80));
        // Degradation chain: the rule's pick leads, the other follows.
        assert_eq!(steps[1].kind, BackendKind::Pi);
        // Overrides apply onto the turn's policy.
        let mut policy = TurnPolicy::default();
        steps[0].apply(&mut policy);
        assert_eq!(policy.sandbox, SandboxLevel::WorkspaceWrite);
        assert_eq!(policy.max_tool_calls, 80);
    }

    #[test]
    fn no_match_falls_back_to_the_configured_backend() {
        let config = config(serde_json::json!({
            "rules": [{ "backend": "codex", "promptContains": ["refactor"] }]
        }));
        let steps = plan(&req("普通问答"), Some("pi"), &config);
        assert_eq!(steps[0].kind, BackendKind::Pi);
        assert_eq!(steps[0].sandbox, None);
        assert_eq!(steps.len(), 2, "the other external backend trails");
    }

    #[test]
    fn native_is_never_routed_to_and_cannot_lead_the_chain() {
        let config = config(serde_json::json!({
            "rules": [{ "backend": "native" }]
        }));
        let steps = plan(&req("anything"), Some("native"), &config);
        assert!(
            steps.iter().all(|s| s.kind != BackendKind::Native),
            "the native loop stays agent_loop's own final fallback"
        );
    }

    #[test]
    fn missing_routing_file_yields_a_default_chain() {
        let steps = plan(&req("anything"), Some("codex"), &RouteConfig::default());
        assert_eq!(steps[0].kind, BackendKind::Codex);
        assert_eq!(steps[1].kind, BackendKind::Pi);
    }
}
