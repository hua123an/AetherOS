pub mod agent_loop;
pub mod backend;
pub mod backends;
pub mod codex_bridge;
pub mod config;
pub mod llm_client;
pub mod memory_worker;
pub mod protocol;
pub mod session_journal;
pub mod session_manager;
pub mod skill_synthesizer;
pub mod title_summarizer;
pub mod tool_registry;
pub mod turn_guard;

pub use agent_loop::AgentLoop;
pub use backend::{BackendKind, BackendRun, BackendRuntime, TurnReport, TurnRequest};
pub use backends::BackendPaths;
pub use config::{EngineConfig, ModelConfig, PersonaConfig, ReviewerConfig};
pub use llm_client::LlmClient;
pub use session_manager::EngineSessionManager;
pub use skill_synthesizer::{
    format_skills_prompt_directive, save_synthesized_skill, scan_all_skills,
    select_skills_for_prompt, SKILL_INJECTION_CAP, SynthesizedSkill,
};
pub use tool_registry::ToolRegistry;

pub fn engine_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

/// 基于当前工程与用户提示词，安全提取个人记忆上下文切片 (Personal Intelligence Context)
pub fn build_personal_context_directive(cwd: &str, user_prompt: &str) -> String {
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());
    let db_path =
        std::env::var("OPENPI_DB_PATH").unwrap_or_else(|_| format!("{}/.openpi/openpi.db", home));
    if let Ok(storage) = openpi_storage::Storage::open(&db_path) {
        let active_project = std::path::Path::new(cwd)
            .file_name()
            .and_then(|n| n.to_str());
        if let Ok(pkg) =
            openpi_memory::ContextBuilder::build(&storage, user_prompt, active_project, 1500)
        {
            if !pkg.prompt_fragment.is_empty() {
                return format!("\n\n{}", pkg.prompt_fragment);
            }
        }
    }
    String::new()
}

#[cfg(test)]
mod tests {
    use super::*;
    use openpi_jev::JevCoordinator;
    use openpi_memory::CodebaseMemoryManager;
    use serde_json::json;
    use std::sync::Arc;

    #[test]
    fn test_engine_config_load() {
        let config = EngineConfig::load().unwrap();
        // Should resolve configured default or test model
        if let Some(ref def) = config.default_model {
            let resolved = config.resolve_model(Some(def)).unwrap();
            assert!(!resolved.base_url.is_empty());
        }
    }

    #[test]
    fn test_session_journal_roundtrip() {
        let sid = format!("test_session_{}", uuid::Uuid::new_v4());
        let mut journal = session_journal::SessionJournal::open(&sid);

        let user_id = journal
            .append_user_message("Hello world from Rust engine")
            .unwrap();
        assert!(!user_id.is_empty());

        let tc = protocol::ToolCall {
            id: "call_123".into(),
            r#type: "function".into(),
            function: protocol::FunctionCall {
                name: "read".into(),
                arguments: json!({"path": "Cargo.toml"}).to_string(),
            },
        };

        let asst_id = journal
            .append_assistant_message(
                "I will read Cargo.toml",
                "thinking deeply",
                &[tc],
                "自建",
                "gemini-3.8-flash-high",
                1000,
                25,
                768,
                0,
                "toolUse",
            )
            .unwrap();
        assert!(!asst_id.is_empty());

        // Cache accounting must survive the round-trip to disk: the usage panel
        // reads its stats straight from this journal file.
        let raw = std::fs::read_to_string(&journal.file_path).unwrap();
        let assistant_entry = raw
            .lines()
            .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
            .find(|entry| entry.get("id").and_then(|v| v.as_str()) == Some(asst_id.as_str()))
            .expect("assistant entry present in journal");
        let usage = &assistant_entry["message"]["usage"];
        assert_eq!(usage["cacheRead"], 768);
        assert_eq!(usage["cacheWrite"], 0);
        assert_eq!(usage["input"], 232, "input must exclude the cached portion");

        let tool_res_id = journal
            .append_tool_result("call_123", "read", "[package]\nname = ...", false)
            .unwrap();
        assert!(!tool_res_id.is_empty());

        // Load back
        let history = journal.load_history_messages();
        assert_eq!(history.len(), 3);
        assert_eq!(history[0].role, "user");
        assert_eq!(history[1].role, "assistant");
        assert_eq!(history[2].role, "tool");

        // Cleanup test journal file
        let _ = std::fs::remove_file(&journal.file_path);
    }

    #[tokio::test]
    async fn test_tool_registry_native_execution() {
        let jev = Arc::new(JevCoordinator::new());
        let memory = Arc::new(CodebaseMemoryManager::new());
        let registry = ToolRegistry::new(jev, memory);

        let cwd = env!("CARGO_MANIFEST_DIR");

        // 1. Test read
        let res = registry
            .execute("read", &json!({"path": "Cargo.toml"}), cwd)
            .await
            .unwrap();
        assert!(!res.is_error);
        assert!(res.output.contains("openpi-engine"));

        // 2. Test find
        let res = registry
            .execute("find", &json!({"pattern": "Cargo.toml"}), cwd)
            .await
            .unwrap();
        assert!(!res.is_error);
        assert!(res.output.contains("Cargo.toml"));

        // 3. Test grep
        let res = registry
            .execute("grep", &json!({"query": "openpi-engine"}), cwd)
            .await
            .unwrap();
        assert!(!res.is_error);
        assert!(res.output.contains("Cargo.toml"));

        // 4. Test SafetyGate blocks broad grep
        let res = registry
            .execute("bash", &json!({"command": "grep -rn 'hello' ~"}), cwd)
            .await
            .unwrap();
        assert!(res.is_error);
        assert!(res.output.contains("SafetyGate"));

        // 5. Test save_skill
        let res = registry
            .execute(
                "save_skill",
                &json!({
                    "name": "test-auto-synth-skill",
                    "description": "测试自动合成技能",
                    "content": "# Test Auto Synth\n\n- step 1: test\n- step 2: done"
                }),
                cwd,
            )
            .await
            .unwrap();
        assert!(!res.is_error);
        assert!(res.output.contains("test-auto-synth-skill"));

        // 6. Test unknown tool self-healing suggestion (upstream 1.0 Leaner Codemode feature)
        let res = registry
            .execute("Bash", &json!({"command": "echo 1"}), cwd)
            .await
            .unwrap();
        assert!(res.is_error);
        assert!(res.output.contains("Did you mean 'bash'?"));
    }

    #[test]
    fn test_persona_directive_generation() {
        let persona = PersonaConfig {
            user_name: Some("Huaan".into()),
            user_role: Some("Full-stack Architect".into()),
            user_habits: Some("Prefers minimal atomic edits, direct execution".into()),
            assistant_name: Some("OpenPI".into()),
            assistant_role: Some("Senior Pair Engineer".into()),
            tone: Some("concise".into()),
            custom_tone_prompt: Some("No pleasantries, explain root cause directly".into()),
            code_style: Some("Clean Rust & TS, MDL law".into()),
            response_language: Some("zh-CN".into()),
        };

        let directive = persona.to_prompt_directive();
        assert!(directive.contains("Huaan"));
        assert!(directive.contains("Full-stack Architect"));
        assert!(directive.contains("Prefers minimal atomic edits"));
        assert!(directive.contains("极简干练"));
        assert!(directive.contains("No pleasantries"));
    }
}
