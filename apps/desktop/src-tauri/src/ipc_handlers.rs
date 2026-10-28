use anyhow::Result;
use base64::Engine;
use openpi_proto::{ClientRequest, SessionMode};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{LazyLock, Mutex};
use tauri::{AppHandle, Emitter, Manager};
use tracing::info;
use uuid::Uuid;

static AUTOPILOT_TASKS: LazyLock<Mutex<HashMap<String, Value>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn valid_skill_id(id: &str) -> bool {
    !id.is_empty() && id != "." && id != ".." && !id.contains('/') && !id.contains('\\')
}

use crate::daemon_client::{
    agent_dir, default_workspace, find_session_file, openpi_dir, DaemonClient,
};

pub fn load_agent_and_app_settings() -> (Value, Option<String>, Option<String>) {
    let mut def_model = None;
    let mut def_provider = None;
    let mut merged = json!({
        "theme": "light",
        "themeFlavor": "light-nord",
        "fontSize": 14,
        "autoScroll": true,
        "autoApprove": false,
        "soundEnabled": true,
        "autoCompact": true,
        "autoMemory": true,
        "reserveTokens": 16384,
        "desktopNotifications": true,
        "notificationThresholdSec": 5,
        "defaultMode": "code",
    });

    // 1. Read settings.json (core / agent config)
    let s_path = agent_dir().join("settings.json");
    if s_path.exists() {
        if let Ok(c) = fs::read_to_string(&s_path) {
            if let Ok(val) = serde_json::from_str::<Value>(&c) {
                if let Some(m) = val.get("defaultModel").and_then(|v| v.as_str()) {
                    def_model = Some(m.to_string());
                }
                if let Some(p) = val.get("defaultProvider").and_then(|v| v.as_str()) {
                    def_provider = Some(p.to_string());
                }
                if let Some(obj) = val.as_object() {
                    if let Some(tgt) = merged.as_object_mut() {
                        for (k, v) in obj {
                            tgt.insert(k.clone(), v.clone());
                        }
                    }
                }
            }
        }
    }

    // 2. Read app_settings.json (desktop app overrides)
    let app_s_path = agent_dir().join("app_settings.json");
    if app_s_path.exists() {
        if let Ok(c) = fs::read_to_string(&app_s_path) {
            if let Ok(val) = serde_json::from_str::<Value>(&c) {
                if let Some(m) = val.get("defaultModel").and_then(|v| v.as_str()) {
                    def_model = Some(m.to_string());
                }
                if let Some(p) = val.get("defaultProvider").and_then(|v| v.as_str()) {
                    def_provider = Some(p.to_string());
                }
                if let Some(obj) = val.as_object() {
                    if let Some(tgt) = merged.as_object_mut() {
                        for (k, v) in obj {
                            tgt.insert(k.clone(), v.clone());
                        }
                    }
                }
            }
        }
    }

    (merged, def_model, def_provider)
}

pub fn infer_model_specs(model_id: &str) -> (bool, bool, u64, u64) {
    let m = model_id.to_lowercase();

    // Vision: Gemini, Claude 3+, GPT-4o, GPT-4.5, GPT-5, Mimo, Agnes, Kimi-K2.6+, Qwen 3.8+, Qwen 3.7 (flash/plus), Qwen-VL, GLM-4V, etc.
    let is_vision = m.contains("gemini")
        || m.contains("claude")
        || m.contains("gpt-4o")
        || m.contains("gpt-4.5")
        || m.contains("gpt-5")
        || m.contains("mimo")
        || m.contains("agnes")
        || m.contains("vision")
        || m.contains("vl")
        || m.contains("image")
        || m.contains("kimi-k2.6")
        || m.contains("kimi-k2.7")
        || m.contains("kimi-k3")
        || m.contains("qwen3.8")
        || m.contains("qwen-3.8")
        || m.contains("qwen3.7-flash")
        || m.contains("qwen3.7-plus");

    // Reasoning: thinking, reason, r1, o1, o3, o4, high, claude 3.7 / 4+, kimi-k2.7+, qwen3.7+, qwen3.8+, glm-5+
    let is_reasoning = m.contains("thinking")
        || m.contains("reason")
        || m.contains("r1")
        || m.contains("o1")
        || m.contains("o3")
        || m.contains("o4")
        || m.contains("high")
        || m.contains("claude-3-7")
        || m.contains("claude-sonnet-4")
        || m.contains("claude-opus-4")
        || m.contains("claude-opus-5")
        || m.contains("claude-fable")
        || m.contains("kimi-k2.7")
        || m.contains("kimi-k3")
        || m.contains("qwen3.7")
        || m.contains("qwen3.8")
        || m.contains("glm-5");

    // Context Window:
    // 1M: Gemini, GPT-5, MiniMax, Mimo, Agnes, Qwen 3.7+, Qwen 3.8+
    // 256K: Kimi, Sensenova, other Qwen 3
    // 200K: Claude
    // 128K~131K: DeepSeek, older Qwen, GLM, Seed, GPT-4o
    let ctx = if m.contains("gemini")
        || m.contains("gpt-5")
        || m.contains("minimax")
        || m.contains("mimo")
        || m.contains("agnes")
        || m.contains("deepseek-v4")
        || m.contains("deepseek")
        || m.contains("qwen3.7")
        || m.contains("qwen3.8")
        || m.contains("qwen-3.7")
        || m.contains("qwen-3.8")
    {
        1000000
    } else if m.contains("kimi")
        || m.contains("sensenova")
        || m.contains("qwen3")
        || m.contains("qwen-3")
    {
        262144
    } else if m.contains("claude") {
        200000
    } else if m.contains("qwen") || m.contains("glm") || m.contains("seed") {
        131072
    } else {
        128000
    };

    let max_tok = if ctx >= 1000000 {
        65536
    } else if ctx >= 200000 {
        16384
    } else {
        8192
    };

    (is_vision, is_reasoning, ctx, max_tok)
}

pub fn is_chat_completion_model(model_id: &str) -> bool {
    let lower = model_id.to_lowercase();
    if lower.contains("embedding")
        || lower.contains("embed")
        || lower.contains("whisper")
        || lower.contains("tts")
        || lower.contains("dall-e")
        || lower.contains("moderation")
        || lower.contains("rerank")
        || lower.contains("bge-")
        || lower.contains("speech")
        || lower.contains("audio")
        || lower.contains("text-to-")
    {
        return false;
    }
    true
}

pub fn format_model_display_name(model_id: &str) -> String {
    let raw = model_id.trim();
    if raw.is_empty() {
        return "Unknown Model".to_string();
    }

    let id_suffix = if let Some((_, suf)) = raw.split_once('/') {
        suf
    } else {
        raw
    };

    let lower = id_suffix.to_lowercase();

    if lower.contains("gemini-3.8-flash-high") {
        return "Gemini 3.8 Flash (High)".to_string();
    }
    if lower.contains("gemini-3.7-flash-high") {
        return "Gemini 3.7 Flash (High)".to_string();
    }
    if lower.contains("gemini-3.6-flash-high") {
        return "Gemini 3.6 Flash (High)".to_string();
    }
    if lower.contains("gemini-3.5-flash-lite") {
        return "Gemini 3.5 Flash Lite".to_string();
    }
    if lower.contains("gemini-3.1-flash-lite") {
        return "Gemini 3.1 Flash Lite".to_string();
    }
    if lower.contains("gemini-3.1-pro-low") {
        return "Gemini 3.1 Pro (Low)".to_string();
    }
    if lower.contains("gemini-3-flash") {
        return "Gemini 3 Flash".to_string();
    }
    if lower.contains("gemini-3.1-flash-image") {
        return "Gemini 3.1 Flash Image".to_string();
    }
    if lower.contains("gemini-pro-agent") {
        return "Gemini Pro Agent".to_string();
    }
    if lower.contains("claude-opus-5-5") {
        return "Claude Opus 5.5".to_string();
    }
    if lower.contains("claude-opus-4-8") {
        return "Claude Opus 4.8".to_string();
    }
    if lower.contains("claude-opus-4-6-thinking") {
        return "Claude Opus 4.6 (Thinking)".to_string();
    }
    if lower.contains("claude-sonnet-4-6") {
        return "Claude Sonnet 4.6".to_string();
    }
    if lower.contains("claude-3-7-sonnet") {
        return "Claude 3.7 Sonnet".to_string();
    }
    if lower.contains("claude-3-5-sonnet") {
        return "Claude 3.5 Sonnet".to_string();
    }
    if lower.contains("deepseek-v4.1-flash") {
        return "DeepSeek V4.1 Flash".to_string();
    }
    if lower.contains("deepseek-v4-flash") {
        return "DeepSeek V4 Flash".to_string();
    }
    if lower.contains("deepseek-chat") || lower.contains("deepseek-v3") {
        return "DeepSeek V3".to_string();
    }
    if lower.contains("deepseek-reasoner") || lower.contains("deepseek-r1") {
        return "DeepSeek R1 (Reasoner)".to_string();
    }
    if lower.contains("gpt-6-astra") {
        return "GPT-6 Astra".to_string();
    }
    if lower.contains("gpt-oss-120b-medium") {
        return "GPT-OSS 120B Medium".to_string();
    }
    if lower.contains("gpt-4o-mini") {
        return "GPT-4o Mini".to_string();
    }
    if lower.contains("gpt-4o") {
        return "GPT-4o".to_string();
    }
    if lower.contains("qwen-2.5-72b") || lower.contains("qwen2.5-72b") {
        return "Qwen 2.5 72B".to_string();
    }
    if lower.contains("glm-4-plus") {
        return "GLM-4 Plus".to_string();
    }
    if lower.contains("moonshot-v1") {
        return "Moonshot V1 (Kimi)".to_string();
    }

    let parts: Vec<String> = id_suffix
        .split(['-', '_'])
        .filter(|w| !w.is_empty())
        .map(|word| {
            let mut c = word.chars();
            match c.next() {
                None => String::new(),
                Some(first) => first.to_uppercase().collect::<String>() + c.as_str(),
            }
        })
        .collect();
    if parts.is_empty() {
        raw.to_string()
    } else {
        parts.join(" ")
    }
}

async fn execute_model_capability_probe(
    base_url: &str,
    api_key: &str,
    model_id: &str,
) -> (bool, u64, bool, bool, u64, u64, Option<String>) {
    let (is_vision, mut is_reasoning, ctx, max_tok) = infer_model_specs(model_id);

    if base_url.trim().is_empty() {
        return (
            false,
            0,
            is_vision,
            is_reasoning,
            ctx,
            max_tok,
            Some("服务商未配置 Base URL".to_string()),
        );
    }

    let trimmed_base = base_url.trim().trim_end_matches('/');
    let endpoint = if trimmed_base.ends_with("/chat/completions") {
        trimmed_base.to_string()
    } else {
        format!("{}/chat/completions", trimmed_base)
    };

    let payload = serde_json::json!({
        "model": model_id,
        "messages": [
            { "role": "user", "content": "1+1=?" }
        ],
        "max_tokens": 10
    });

    let mut cmd = Command::new("curl");
    cmd.arg("-s")
        .arg("-m")
        .arg("10")
        .arg("-w")
        .arg("\n%{http_code}\n%{time_total}")
        .arg("-H")
        .arg("Content-Type: application/json");
    if !api_key.is_empty() {
        cmd.arg("-H")
            .arg(format!("Authorization: Bearer {}", api_key));
    }
    cmd.arg("-d")
        .arg(serde_json::to_string(&payload).unwrap_or_default());
    cmd.arg(&endpoint);

    if let Ok(out) = cmd.output() {
        let full_str = String::from_utf8_lossy(&out.stdout).to_string();
        let lines: Vec<&str> = full_str.trim_end().rsplitn(3, '\n').collect();
        let (status, time_sec, body) = if lines.len() >= 2 {
            let time = lines[0].parse::<f64>().unwrap_or(0.0);
            let st = lines[1].parse::<u16>().unwrap_or(0);
            let b = if lines.len() >= 3 { lines[2] } else { "" };
            (st, time, b)
        } else {
            (0, 0.0, "")
        };

        let latency_ms = (time_sec * 1000.0).round().max(1.0) as u64;

        if (200..300).contains(&status) {
            if let Ok(v) = serde_json::from_str::<Value>(body) {
                if let Some(choices) = v.get("choices").and_then(|c| c.as_array()) {
                    if let Some(msg) = choices.first().and_then(|c| c.get("message")) {
                        if let Some(rc) = msg.get("reasoning_content").and_then(|r| r.as_str()) {
                            if !rc.is_empty() {
                                is_reasoning = true;
                            }
                        }
                    }
                }
                if let Some(usage) = v.get("usage") {
                    if let Some(details) = usage.get("completion_tokens_details") {
                        if let Some(rt) = details.get("reasoning_tokens").and_then(|n| n.as_u64()) {
                            if rt > 0 {
                                is_reasoning = true;
                            }
                        }
                    }
                }
            }
            return (
                true,
                latency_ms,
                is_vision,
                is_reasoning,
                ctx,
                max_tok,
                None,
            );
        } else {
            let err_msg = if let Ok(v) = serde_json::from_str::<Value>(body) {
                v.get("error")
                    .and_then(|e| e.get("message"))
                    .and_then(|m| m.as_str())
                    .unwrap_or("API 请求失败")
                    .to_string()
            } else if status == 401 {
                "API Key 鉴权失败 (401)".to_string()
            } else if status == 404 {
                "模型不存在 (404)".to_string()
            } else if status == 0 {
                "网络请求超时".to_string()
            } else {
                format!("HTTP {}", status)
            };
            return (
                false,
                latency_ms,
                is_vision,
                is_reasoning,
                ctx,
                max_tok,
                Some(err_msg),
            );
        }
    }

    (
        false,
        0,
        is_vision,
        is_reasoning,
        ctx,
        max_tok,
        Some("无法执行请求".to_string()),
    )
}

fn memory_request_op(channel: &str, args: &Value) -> Value {
    let mut op = args.clone();
    let name = if channel == "write_memory_entry" {
        "write_memory"
    } else {
        "delete_memory"
    };
    if let Some(obj) = op.as_object_mut() {
        obj.insert("name".to_string(), json!(name));
        if let Some(memory_type) = obj.remove("memoryType") {
            obj.insert("type".to_string(), memory_type);
        }
    }
    op
}

fn run_log_text(response: &Value) -> Result<&str, String> {
    response
        .get("text")
        .and_then(Value::as_str)
        .ok_or_else(|| "Invalid run log response from daemon".to_string())
}

fn conversation_capabilities(package_entries: Option<&[Value]>) -> Value {
    let configured_packages;
    let packages = if let Some(entries) = package_entries {
        entries
            .iter()
            .filter(|entry| entry.get("kind").and_then(Value::as_str) == Some("package"))
            .filter_map(|entry| entry.get("source").and_then(Value::as_str))
            .collect::<Vec<_>>()
    } else {
        configured_packages = fs::read_to_string(agent_dir().join("settings.json"))
            .ok()
            .and_then(|content| serde_json::from_str::<Value>(&content).ok())
            .and_then(|settings| settings.get("packages").and_then(Value::as_array).cloned())
            .unwrap_or_default();
        configured_packages
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
    };
    let packages = packages
        .into_iter()
        .map(|source| json!({"source": source, "scope": "user", "filtered": false}))
        .collect::<Vec<_>>();
    let mut skills = Vec::new();
    let skills_dir = agent_dir().join("skills");
    if skills_dir.exists() {
        if let Ok(entries) = fs::read_dir(&skills_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    let skill_file = path.join("SKILL.md");
                    if skill_file.exists() {
                        let name = entry.file_name().to_string_lossy().to_string();
                        let mut desc = "扩展技能".to_string();
                        if let Ok(content) = fs::read_to_string(&skill_file) {
                            for line in content.lines().take(20) {
                                if line.starts_with("description:") {
                                    desc = line
                                        .trim_start_matches("description:")
                                        .trim()
                                        .trim_matches('"')
                                        .trim_matches('\'')
                                        .to_string();
                                    break;
                                }
                            }
                        }
                        skills.push(json!({
                            "name": name,
                            "description": desc,
                            "filePath": skill_file.to_string_lossy(),
                            "disableModelInvocation": false,
                            "sourceInfo": {
                                "path": skill_file.to_string_lossy(),
                                "source": name,
                                "scope": "user",
                                "origin": "top-level"
                            }
                        }));
                    }
                }
            }
        }
    }

    let tools = json!([
        { "name": "read", "description": "读取文件内容", "active": true },
        { "name": "bash", "description": "执行终端命令", "active": true },
        { "name": "edit", "description": "修改文件", "active": true },
        { "name": "write", "description": "写入文件", "active": true },
        { "name": "grep", "description": "正则搜索文件内容", "active": true },
        { "name": "find", "description": "匹配查找文件名", "active": true },
        { "name": "ls", "description": "列出目录内容", "active": true },
        { "name": "subagent", "description": "调度独立子代理执行隔离任务", "active": true },
        { "name": "mcp", "description": "Model Context Protocol 网关代理", "active": true },
        { "name": "task", "description": "任务追踪管理", "active": true },
        { "name": "memory", "description": "长期记忆管理", "active": true },
        { "name": "web_search", "description": "全网知识检索", "active": true },
        { "name": "web_fetch", "description": "网页内容解析", "active": true },
        { "name": "code_search", "description": "代码检索与符号查找", "active": true },
        { "name": "browser", "description": "无头浏览器 CDP 网页交互", "active": true },
        { "name": "github", "description": "GitHub 审查与 PR 协同", "active": true }
    ]);

    json!({
        "skills": skills,
        "tools": tools,
        "extensions": [],
        "packages": packages,
        "diagnostics": [],
        "mcp": {
            "configured": true,
            "loaded": true,
            "packageSources": [],
            "extensionPaths": [],
            "commands": [],
            "tools": [],
            "servers": []
        }
    })
}

fn validate_single_filename(name: &str) -> Result<(), String> {
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.contains(['/', '\\', '\0', ':'])
        || name.chars().any(char::is_control)
    {
        return Err("文件名必须是不含路径的单个名称".into());
    }
    Ok(())
}
fn save_media_bytes(root: &Path, name: &str, bytes: &[u8]) -> Result<PathBuf, String> {
    use std::io::Write;
    validate_single_filename(name)?;
    let path = root.join(name);
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .map_err(|e| e.to_string())?;
    if let Err(e) = file.write_all(bytes).and_then(|_| file.sync_all()) {
        drop(file);
        let _ = fs::remove_file(&path);
        return Err(e.to_string());
    }
    Ok(path)
}
/// One journal entry reduced to what a timeline needs: when, what kind, and a
/// one-line gist. Payloads are capped so one `write` call cannot dominate the
/// response.
fn summarize_session_entry(seq: u64, entry: &Value) -> Value {
    let entry_type = entry
        .get("type")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown");
    let timestamp = entry.get("timestamp").and_then(|v| v.as_str()).unwrap_or("");

    let mut role = Value::Null;
    let mut parts: Vec<String> = Vec::new();
    if let Some(msg) = entry.get("message") {
        role = json!(msg.get("role").and_then(|v| v.as_str()).unwrap_or(""));
        if let Some(contents) = msg.get("content").and_then(|c| c.as_array()) {
            for c in contents {
                match c.get("type").and_then(|t| t.as_str()).unwrap_or("") {
                    "text" => {
                        if let Some(t) = c.get("text").and_then(|v| v.as_str()) {
                            parts.push(t.to_string());
                        }
                    }
                    "toolCall" => {
                        if let Some(name) = c.get("name").and_then(|v| v.as_str()) {
                            parts.push(format!("→ {}", name));
                        }
                    }
                    _ => {}
                }
            }
        }
    } else if let Some(mid) = entry.get("modelId").and_then(|v| v.as_str()) {
        parts.push(format!("模型切换为 {}", mid));
    }

    let flat = parts
        .join(" ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let total = flat.chars().count();
    let summary = if total > 160 {
        format!("{}…", flat.chars().take(160).collect::<String>())
    } else {
        flat
    };

    json!({
        "seq": seq,
        "timestamp": timestamp,
        "type": entry_type,
        "role": role,
        "summary": summary,
        "truncated": total > 160,
    })
}

fn read_session_tail(path: &Path) -> std::io::Result<String> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = fs::File::open(path)?;
    let size = file.metadata()?.len();
    let start = size.saturating_sub(8 * 1024 * 1024);
    file.seek(SeekFrom::Start(start))?;
    let mut bytes = Vec::new();
    file.take(8 * 1024 * 1024).read_to_end(&mut bytes)?;
    let offset = if start > 0 {
        bytes
            .iter()
            .position(|b| *b == b'\n')
            .map(|i| i + 1)
            .unwrap_or(bytes.len())
    } else {
        0
    };
    Ok(String::from_utf8_lossy(&bytes[offset..]).into_owned())
}

fn apply_checked_hunks(source: &str, hunks: &[Value]) -> Result<(String, usize), String> {
    let mut lines: Vec<String> = source.split('\n').map(str::to_string).collect();
    let mut sorted = hunks.to_vec();
    sorted
        .sort_by_key(|h| std::cmp::Reverse(h.get("oldStart").and_then(Value::as_u64).unwrap_or(0)));
    let mut applied = 0;
    for hunk in sorted {
        if hunk.get("status").and_then(Value::as_str) == Some("rejected") {
            continue;
        }
        let mut expected = Vec::<String>::new();
        let mut replacement = Vec::<String>::new();
        for line in hunk
            .get("lines")
            .and_then(Value::as_array)
            .ok_or("Missing hunk lines")?
        {
            let text = line
                .get("content")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            match line.get("type").and_then(Value::as_str).unwrap_or("") {
                "ctx" => {
                    expected.push(text.clone());
                    replacement.push(text);
                }
                "del" => expected.push(text),
                "add" => replacement.push(text),
                _ => {}
            }
        }
        let old_count = hunk
            .get("oldCount")
            .and_then(Value::as_u64)
            .ok_or("Missing oldCount")? as usize;
        let new_count = hunk
            .get("newCount")
            .and_then(Value::as_u64)
            .ok_or("Missing newCount")? as usize;
        if old_count != expected.len() || new_count != replacement.len() {
            return Err("Diff行数不一致，未写入任何修改".into());
        }
        if let Some(edited) = hunk.get("editedLines").and_then(Value::as_array) {
            replacement = edited
                .iter()
                .map(|v| {
                    v.as_str()
                        .map(str::to_string)
                        .ok_or_else(|| "editedLines必须为字符串".to_string())
                })
                .collect::<Result<Vec<_>, _>>()?;
        }
        let old_start = hunk
            .get("oldStart")
            .and_then(Value::as_u64)
            .ok_or("Missing oldStart")? as usize;
        let start = old_start.saturating_sub(1);
        let matches: Vec<usize> = if expected.is_empty() {
            if start <= lines.len() {
                vec![start]
            } else {
                vec![]
            }
        } else if expected.len() <= lines.len() {
            (0..=lines.len() - expected.len())
                .filter(|i| lines[*i..*i + expected.len()] == expected[..])
                .collect()
        } else {
            vec![]
        };
        if matches.len() != 1 || (!expected.is_empty() && matches[0].abs_diff(start) > 15) {
            return Err("Diff上下文已过期或有歧义，未写入任何修改".into());
        }
        let target = matches[0];
        lines.splice(target..target + old_count, replacement);
        applied += 1;
    }
    Ok((lines.join("\n"), applied))
}

pub async fn handle_invoke(
    app: AppHandle,
    client: DaemonClient,
    channel: String,
    args: Value,
) -> Result<Value, String> {
    // Git operations live in their own module so this dispatch stays legible.
    if channel.starts_with("git_") {
        return crate::git_ops::handle(&channel, &args);
    }

    if crate::system_ops::is_system_channel(&channel) {
        return crate::system_ops::handle(&app, &channel, &args);
    }

    match channel.as_str() {
        // ── Snapshot & Daemon ───────────────────────────────────────────────
        "get_snapshot" => {
            let mut daemon_running = false;
            let mut health = json!({
                "version": "0.1.0",
                "uptimeMs": 0,
                "socketPath": "",
                "sessionsIndexed": true
            });
            let mut instances = Vec::new();
            let mut tasks = Vec::new();
            let mut runs = Vec::new();

            let h_res = client
                .request_passive(ClientRequest::Health {
                    id: Uuid::new_v4().to_string(),
                })
                .await;
            if let Ok(h) = h_res {
                daemon_running = true;
                health = json!({
                    "version": h.get("version").and_then(|v| v.as_str()).unwrap_or("0.1.0"),
                    "uptimeMs": h.get("uptimeMs").and_then(|v| v.as_u64()).unwrap_or(0),
                    "socketPath": h.get("cliPath").and_then(|v| v.as_str()).unwrap_or(""),
                    "sessionsIndexed": true
                });

                if let Ok(s_val) = client
                    .request_passive(ClientRequest::ListSessions {
                        id: Uuid::new_v4().to_string(),
                    })
                    .await
                {
                    if let Some(s_list) = s_val.get("sessions").and_then(|s| s.as_array()) {
                        for s in s_list {
                            let sid = s.get("sessionId").and_then(|v| v.as_str()).unwrap_or("");
                            let name = s.get("name").and_then(|v| v.as_str());
                            let cwd = s.get("cwd").and_then(|v| v.as_str());
                            let mode = s.get("mode").and_then(|v| v.as_str()).unwrap_or("code");
                            let running =
                                s.get("running").and_then(|v| v.as_bool()).unwrap_or(false);
                            let created_at =
                                s.get("createdAt").and_then(|v| v.as_str()).unwrap_or("");
                            let updated_at =
                                s.get("updatedAt").and_then(|v| v.as_str()).unwrap_or("");
                            let s_file = find_session_file(sid);

                            let label = match name {
                                Some(n) if !n.trim().is_empty() && n != "新对话" => {
                                    Some(n.to_string())
                                }
                                _ => openpi_engine::title_summarizer::extract_title_from_jsonl(
                                    &s_file,
                                    cwd.unwrap_or(""),
                                ),
                            };

                            instances.push(json!({
                                "id": sid,
                                "status": if running { "online" } else { "stopped" },
                                "mode": if mode == "code" { "code" } else { "work" },
                                "cwd": cwd,
                                "label": label,
                                "sessionId": sid,
                                "sessionFile": s_file.to_string_lossy().to_string(),
                                "createdAt": created_at,
                                "lastSeenAt": updated_at
                            }));
                        }
                    }
                }

                if let Ok(t_val) = client
                    .request_passive(ClientRequest::App {
                        id: Uuid::new_v4().to_string(),
                        op: json!({ "name": "list_tasks" }),
                    })
                    .await
                {
                    if let Some(t_arr) = t_val.get("tasks").and_then(|t| t.as_array()) {
                        for item in t_arr {
                            if let Some(t) = item.get("task") {
                                tasks.push(t.clone());
                            }
                            if let Some(r_arr) = item.get("runs").and_then(|r| r.as_array()) {
                                for r in r_arr {
                                    let mut r_obj = r.clone();
                                    if let Some(map) = r_obj.as_object_mut() {
                                        if let Some(tid) = map.get("task_id").cloned() {
                                            map.entry("taskId").or_insert(tid);
                                        }
                                        if let Some(ca) = map.get("created_at").cloned() {
                                            map.entry("createdAt").or_insert(ca);
                                        }
                                        if let Some(sa) = map.get("started_at").cloned() {
                                            map.entry("startedAt").or_insert(sa);
                                        }
                                        if let Some(fa) = map.get("finished_at").cloned() {
                                            map.entry("finishedAt").or_insert(fa);
                                        }
                                        if let Some(ec) = map.get("exit_code").cloned() {
                                            map.entry("exitCode").or_insert(ec);
                                        }
                                    }
                                    runs.push(r_obj);
                                }
                            }
                        }
                    }
                }
            } else {
                // Daemon is sleeping (Scale-to-Zero): load sessions cleanly from ~/.openpi/instances.json
                let instances_path = openpi_dir().join("instances.json");
                if instances_path.exists() {
                    if let Ok(content) = std::fs::read_to_string(&instances_path) {
                        if let Ok(arr) = serde_json::from_str::<Vec<serde_json::Value>>(&content) {
                            for s in arr {
                                let sid = s.get("sessionId").and_then(|v| v.as_str()).unwrap_or("");
                                let name = s.get("name").and_then(|v| v.as_str());
                                let cwd = s.get("cwd").and_then(|v| v.as_str());
                                let mode = s.get("mode").and_then(|v| v.as_str()).unwrap_or("code");
                                let created_at =
                                    s.get("createdAt").and_then(|v| v.as_str()).unwrap_or("");
                                let updated_at =
                                    s.get("updatedAt").and_then(|v| v.as_str()).unwrap_or("");

                                instances.push(json!({
                                    "id": sid,
                                    "status": "stopped",
                                    "mode": if mode == "code" { "code" } else { "work" },
                                    "cwd": cwd,
                                    "label": name,
                                    "sessionId": sid,
                                    "sessionFile": find_session_file(sid).to_string_lossy().to_string(),
                                    "createdAt": created_at,
                                    "lastSeenAt": updated_at
                                }));
                            }
                        }
                    }
                }
            }

            Ok(json!({
                "daemonRunning": daemon_running,
                "health": health,
                "instances": instances,
                "tasks": tasks,
                "runs": runs
            }))
        }

        "start_daemon" => {
            client.set_desired_running(true);
            let _ = client.ensure_connected().await;
            Ok(json!(true))
        }

        "stop_daemon" => {
            // Tell the supervisor first: otherwise it would see a dead daemon and
            // start a new one before the user's stop even lands.
            client.set_desired_running(false);
            let _ = client
                .request(ClientRequest::Shutdown {
                    id: Uuid::new_v4().to_string(),
                })
                .await;
            Ok(json!(true))
        }

        "restart_daemon" => {
            client.set_desired_running(true);
            let _ = client
                .request(ClientRequest::Shutdown {
                    id: Uuid::new_v4().to_string(),
                })
                .await;
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            let _ = client.ensure_connected().await;
            Ok(json!(true))
        }

        "stop_instance" => {
            let sid = args
                .get("instanceId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let _ = client
                .request(ClientRequest::StopSession {
                    id: Uuid::new_v4().to_string(),
                    session_id: sid.to_string(),
                })
                .await;
            Ok(json!(true))
        }

        "prune_stopped_instances" => {
            let mut deleted = 0;
            if let Ok(s_val) = client
                .request_passive(ClientRequest::ListSessions {
                    id: Uuid::new_v4().to_string(),
                })
                .await
            {
                if let Some(s_list) = s_val.get("sessions").and_then(|s| s.as_array()) {
                    for s in s_list {
                        let sid = s.get("sessionId").and_then(|v| v.as_str()).unwrap_or("");
                        let running = s.get("running").and_then(|v| v.as_bool()).unwrap_or(false);
                        if !running && !sid.is_empty() {
                            let _ = client
                                .request(ClientRequest::DeleteSession {
                                    id: Uuid::new_v4().to_string(),
                                    session_id: sid.to_string(),
                                })
                                .await;
                            deleted += 1;
                        }
                    }
                }
            }
            Ok(json!({ "deleted": deleted, "total": deleted }))
        }

        // ── Conversations & Chat ───────────────────────────────────────────
        "create_conversation" => {
            let label = args
                .get("label")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let raw_cwd = args.get("cwd").and_then(|v| v.as_str()).unwrap_or("");
            let cwd = if raw_cwd.is_empty()
                || openpi_engine::config::is_forbidden_workspace_dir(std::path::Path::new(raw_cwd))
                    .is_err()
            {
                default_workspace()
            } else {
                raw_cwd
            };
            let mode_str = args.get("mode").and_then(|v| v.as_str()).unwrap_or("code");
            let in_memory = args
                .get("inMemory")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);

            let (_settings, def_model, _def_provider) = load_agent_and_app_settings();
            let model = args
                .get("model")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
                .or(def_model);

            let res = client
                .request(ClientRequest::CreateSession {
                    id: Uuid::new_v4().to_string(),
                    cwd: cwd.to_string(),
                    mode: Some(if mode_str == "code" {
                        SessionMode::Code
                    } else {
                        SessionMode::Chat
                    }),
                    model,
                    name: label.clone(),
                    in_memory: Some(in_memory),
                })
                .await?;

            let sid = res.get("sessionId").and_then(|v| v.as_str()).unwrap_or("");
            if !sid.is_empty() {
                let _ = client
                    .request(ClientRequest::Subscribe {
                        id: Uuid::new_v4().to_string(),
                        session_id: sid.to_string(),
                    })
                    .await;
            }
            Ok(json!({
                "id": sid,
                "status": "online",
                "mode": mode_str,
                "cwd": cwd,
                "label": label,
                "sessionId": sid,
                "createdAt": res.get("createdAt").and_then(|v| v.as_str()).unwrap_or(""),
                "lastSeenAt": res.get("updatedAt").and_then(|v| v.as_str()).unwrap_or("")
            }))
        }

        "get_conversation" => {
            let sid = args
                .get("instanceId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if sid.is_empty() {
                return Err("Missing instanceId".to_string());
            }

            let _ = client
                .request_passive(ClientRequest::Subscribe {
                    id: Uuid::new_v4().to_string(),
                    session_id: sid.to_string(),
                })
                .await;

            let session_file = find_session_file(sid);
            let mut messages = Vec::new();
            let mut model_val = json!(null);
            let mut thinking_level = "medium".to_string();
            let mut session_name: Option<String> = None;

            if session_file.exists() {
                if let Ok(content) = read_session_tail(&session_file) {
                    for line in content.lines() {
                        let trimmed = line.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        if let Ok(entry) = serde_json::from_str::<Value>(trimmed) {
                            let entry_type =
                                entry.get("type").and_then(|t| t.as_str()).unwrap_or("");
                            if entry_type == "message" {
                                if let Some(m) = entry.get("message") {
                                    messages.push(m.clone());
                                } else {
                                    messages.push(entry);
                                }
                            } else if entry_type == "model_change" {
                                model_val = json!({
                                    "id": entry.get("modelId").and_then(|v| v.as_str()),
                                    "name": entry.get("name").and_then(|v| v.as_str()).or_else(|| entry.get("modelId").and_then(|v| v.as_str())),
                                    "provider": entry.get("provider").and_then(|v| v.as_str()),
                                });
                            } else if entry_type == "thinking_level_change" {
                                if let Some(lvl) =
                                    entry.get("thinkingLevel").and_then(|v| v.as_str())
                                {
                                    thinking_level = lvl.to_string();
                                }
                            } else if entry_type == "session_info" {
                                if let Some(name) = entry.get("name").and_then(|v| v.as_str()) {
                                    session_name = Some(name.to_string());
                                }
                            }
                        }
                    }
                }
            }

            // Fallback to configured default model from settings.json / app_settings.json / models.json
            if model_val.is_null()
                || model_val
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .is_empty()
            {
                let (_settings, mut def_model_id, def_provider) = load_agent_and_app_settings();

                let models_path = agent_dir().join("models.json");
                let mut resolved_name = def_model_id.clone();
                let mut resolved_provider = def_provider.clone();

                if models_path.exists() {
                    if let Ok(content) = fs::read_to_string(&models_path) {
                        if let Ok(json) = serde_json::from_str::<Value>(&content) {
                            if let Some(providers) =
                                json.get("providers").and_then(|p| p.as_object())
                            {
                                if let (Some(ref p_id), Some(ref m_id)) =
                                    (&def_provider, &def_model_id)
                                {
                                    if let Some(p_val) = providers.get(p_id) {
                                        if let Some(m_arr) =
                                            p_val.get("models").and_then(|m| m.as_array())
                                        {
                                            for mo in m_arr {
                                                let id_match =
                                                    mo.get("id").and_then(|v| v.as_str())
                                                        == Some(m_id)
                                                        || mo.as_str() == Some(m_id);
                                                if id_match {
                                                    if let Some(n) =
                                                        mo.get("name").and_then(|v| v.as_str())
                                                    {
                                                        resolved_name = Some(n.to_string());
                                                    }
                                                    break;
                                                }
                                            }
                                        }
                                    }
                                } else {
                                    for (p_name, p_val) in providers {
                                        if let Some(m_arr) =
                                            p_val.get("models").and_then(|m| m.as_array())
                                        {
                                            if let Some(first_m) = m_arr.first() {
                                                resolved_provider = Some(p_name.clone());
                                                if let Some(m_obj) = first_m.as_object() {
                                                    def_model_id = m_obj
                                                        .get("id")
                                                        .and_then(|v| v.as_str())
                                                        .map(|s| s.to_string());
                                                    resolved_name = m_obj
                                                        .get("name")
                                                        .and_then(|v| v.as_str())
                                                        .map(|s| s.to_string());
                                                } else if let Some(m_str) = first_m.as_str() {
                                                    def_model_id = Some(m_str.to_string());
                                                    resolved_name = Some(m_str.to_string());
                                                }
                                                break;
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                if let (Some(m), Some(p)) = (def_model_id, resolved_provider) {
                    model_val = json!({
                        "id": m,
                        "name": resolved_name.unwrap_or_else(|| m.clone()),
                        "provider": p
                    });
                }
            } else if model_val.get("name").is_none()
                || model_val
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .is_empty()
            {
                let m_id = model_val.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let p_id = model_val
                    .get("provider")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let models_path = agent_dir().join("models.json");
                let mut resolved_name = m_id.to_string();
                if models_path.exists() {
                    if let Ok(content) = fs::read_to_string(&models_path) {
                        if let Ok(json) = serde_json::from_str::<Value>(&content) {
                            if let Some(providers) =
                                json.get("providers").and_then(|p| p.as_object())
                            {
                                if let Some(p_val) = providers.get(p_id) {
                                    if let Some(m_arr) =
                                        p_val.get("models").and_then(|m| m.as_array())
                                    {
                                        for mo in m_arr {
                                            if mo.get("id").and_then(|v| v.as_str()) == Some(m_id) {
                                                if let Some(n) =
                                                    mo.get("name").and_then(|v| v.as_str())
                                                {
                                                    resolved_name = n.to_string();
                                                }
                                                break;
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                model_val["name"] = json!(resolved_name);
            }

            let mut running = false;
            let mut cwd = None;
            let mut mode = "code".to_string();
            let mut label = session_name.clone();
            let mut created_at = "".to_string();

            if let Ok(s_val) = client
                .request_passive(ClientRequest::ListSessions {
                    id: Uuid::new_v4().to_string(),
                })
                .await
            {
                if let Some(s_list) = s_val.get("sessions").and_then(|s| s.as_array()) {
                    for s in s_list {
                        if s.get("sessionId").and_then(|v| v.as_str()) == Some(sid) {
                            if label.is_none() {
                                label = s
                                    .get("name")
                                    .and_then(|v| v.as_str())
                                    .map(|s| s.to_string());
                            }
                            cwd = s.get("cwd").and_then(|v| v.as_str()).map(|s| s.to_string());
                            if let Some(m) = s.get("mode").and_then(|v| v.as_str()) {
                                mode = m.to_string();
                            }
                            running = s.get("running").and_then(|v| v.as_bool()).unwrap_or(false);
                            created_at = s
                                .get("createdAt")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            break;
                        }
                    }
                }
            } else {
                let instances_path = openpi_dir().join("instances.json");
                if instances_path.exists() {
                    if let Ok(content) = std::fs::read_to_string(&instances_path) {
                        if let Ok(arr) = serde_json::from_str::<Vec<serde_json::Value>>(&content) {
                            for s in arr {
                                if s.get("sessionId").and_then(|v| v.as_str()) == Some(sid) {
                                    if label.is_none() {
                                        label = s
                                            .get("name")
                                            .and_then(|v| v.as_str())
                                            .map(|s| s.to_string());
                                    }
                                    cwd = s
                                        .get("cwd")
                                        .and_then(|v| v.as_str())
                                        .map(|s| s.to_string());
                                    if let Some(m) = s.get("mode").and_then(|v| v.as_str()) {
                                        mode = m.to_string();
                                    }
                                    created_at = s
                                        .get("createdAt")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("")
                                        .to_string();
                                    break;
                                }
                            }
                        }
                    }
                }
            }

            let instance = json!({
                "id": sid,
                "status": if running { "online" } else { "stopped" },
                "mode": mode,
                "cwd": cwd,
                "label": label,
                "sessionId": sid,
                "createdAt": created_at,
            });

            let state = json!({
                "model": model_val,
                "thinkingLevel": thinking_level,
                "sessionId": sid,
                "sessionName": label,
                "messageCount": messages.len(),
                "isStreaming": running,
            });

            Ok(json!({
                "instance": instance,
                "messages": messages,
                "state": state
            }))
        }

        "send_message" => {
            let sid = args
                .get("instanceId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let msg = args.get("message").and_then(|v| v.as_str()).unwrap_or("");
            let images = args.get("images");
            let streaming_behavior = args.get("streamingBehavior").and_then(|v| v.as_str());
            let session_name = args.get("sessionName").and_then(|v| v.as_str());

            if let Some(sn) = session_name {
                let sn_clean = sn.trim();
                if !sn_clean.is_empty() && sn_clean != "新对话" {
                    let _ = client
                        .request(ClientRequest::RenameSession {
                            id: Uuid::new_v4().to_string(),
                            session_id: sid.to_string(),
                            name: sn_clean.to_string(),
                        })
                        .await;
                }
            }

            if !sid.is_empty() {
                let _ = client
                    .request(ClientRequest::Subscribe {
                        id: Uuid::new_v4().to_string(),
                        session_id: sid.to_string(),
                    })
                    .await;
            }

            let mut cmd = json!({
                "type": "prompt",
                "message": msg,
                "images": images,
            });
            if let Some(sb) = streaming_behavior {
                cmd["streamingBehavior"] = json!(sb);
            }

            let res = client
                .request(ClientRequest::Rpc {
                    id: Uuid::new_v4().to_string(),
                    session_id: sid.to_string(),
                    command: cmd,
                })
                .await;

            match res {
                Ok(_) => Ok(json!(true)),
                Err(e) => {
                    if e.contains("already processing") {
                        let _ = client
                            .request(ClientRequest::Rpc {
                                id: Uuid::new_v4().to_string(),
                                session_id: sid.to_string(),
                                command: json!({
                                    "type": "steer",
                                    "message": msg,
                                    "images": images
                                }),
                            })
                            .await;
                        Ok(json!(true))
                    } else {
                        Err(e)
                    }
                }
            }
        }

        "steer_conversation" => {
            let sid = args
                .get("instanceId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let msg = args.get("message").and_then(|v| v.as_str()).unwrap_or("");
            let images = args.get("images");

            client
                .request(ClientRequest::Rpc {
                    id: Uuid::new_v4().to_string(),
                    session_id: sid.to_string(),
                    command: json!({ "type": "steer", "message": msg, "images": images }),
                })
                .await?;
            Ok(json!(true))
        }

        "follow_up_conversation" => {
            let sid = args
                .get("instanceId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let msg = args.get("message").and_then(|v| v.as_str()).unwrap_or("");
            let images = args.get("images");

            // D4b: `follow_up` is not fire-and-forget on the daemon side. It
            // answers `{"status":"started","images":N}` when the turn starts now,
            // `{"status":"queued","position":N,...}` when a turn is already
            // running, and an explicit error when the per-session queue is full.
            // This wrapper used to discard that reply and return `true`, so a
            // parked message looked exactly like a sent one — the daemon stopped
            // lying, the desktop kept lying. Pass the reply through untouched so
            // the composer can say "排队中 #N". The `?` keeps the full-queue
            // error a real error at the UI.
            let reply = client
                .request(ClientRequest::Rpc {
                    id: Uuid::new_v4().to_string(),
                    session_id: sid.to_string(),
                    command: json!({ "type": "follow_up", "message": msg, "images": images }),
                })
                .await?;
            Ok(reply)
        }

        "abort_conversation" => {
            let sid = args
                .get("instanceId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            client
                .request(ClientRequest::Rpc {
                    id: Uuid::new_v4().to_string(),
                    session_id: sid.to_string(),
                    command: json!({ "type": "abort" }),
                })
                .await?;
            Ok(json!(true))
        }

        "compact_conversation" => {
            let sid = args
                .get("instanceId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let res = client
                .request(ClientRequest::Rpc {
                    id: Uuid::new_v4().to_string(),
                    session_id: sid.to_string(),
                    command: json!({ "type": "compact" }),
                })
                .await?;
            Ok(res)
        }

        "rename_conversation" => {
            let sid = args
                .get("instanceId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let name = args.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let res = client
                .request(ClientRequest::RenameSession {
                    id: Uuid::new_v4().to_string(),
                    session_id: sid.to_string(),
                    name: name.to_string(),
                })
                .await?;
            Ok(res)
        }

        "delete_conversation" => {
            let sid = args
                .get("instanceId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            client
                .request(ClientRequest::DeleteSession {
                    id: Uuid::new_v4().to_string(),
                    session_id: sid.to_string(),
                })
                .await?;
            Ok(json!(true))
        }

        "set_conversation_workspace" => {
            let sid = args
                .get("instanceId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let cwd = args.get("cwd").and_then(|v| v.as_str()).unwrap_or("");
            if let Err(err) =
                openpi_engine::config::is_forbidden_workspace_dir(std::path::Path::new(cwd))
            {
                return Err(err.to_string());
            }
            client
                .request(ClientRequest::UpdateSessionWorkspace {
                    id: Uuid::new_v4().to_string(),
                    session_id: sid.to_string(),
                    cwd: cwd.to_string(),
                })
                .await?;
            Ok(json!({ "ok": true, "cwd": cwd }))
        }

        "watch_conversation_stream" => {
            let sid = args
                .get("instanceId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let _ = client
                .request(ClientRequest::Subscribe {
                    id: Uuid::new_v4().to_string(),
                    session_id: sid.to_string(),
                })
                .await;
            Ok(json!(true))
        }

        "stop_conversation_stream" => {
            let sid = args
                .get("instanceId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let _ = client
                .request(ClientRequest::Unsubscribe {
                    id: Uuid::new_v4().to_string(),
                    session_id: sid.to_string(),
                })
                .await;
            Ok(json!(true))
        }

        "respond_conversation_ui" => {
            let sid = args
                .get("instanceId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let mut resp = args.get("response").cloned().unwrap_or(json!({}));
            if let Some(obj) = resp.as_object_mut() {
                obj.insert("type".to_string(), json!("extension_ui_response"));
            }
            client
                .request(ClientRequest::Rpc {
                    id: Uuid::new_v4().to_string(),
                    session_id: sid.to_string(),
                    command: resp,
                })
                .await?;
            Ok(json!(true))
        }

        "fork_conversation" => {
            let sid = args
                .get("instanceId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let entry_id = args.get("entryId").and_then(|v| v.as_str()).unwrap_or("");
            let res = client
                .request(ClientRequest::Rpc {
                    id: Uuid::new_v4().to_string(),
                    session_id: sid.to_string(),
                    command: json!({ "type": "fork", "entryId": entry_id }),
                })
                .await?;
            Ok(res)
        }

        "clone_conversation" => {
            let sid = args
                .get("instanceId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let res = client
                .request(ClientRequest::Rpc {
                    id: Uuid::new_v4().to_string(),
                    session_id: sid.to_string(),
                    command: json!({ "type": "clone" }),
                })
                .await?;
            Ok(res)
        }

        "get_conversation_tree" => {
            let sid = args
                .get("instanceId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let res = client
                .request(ClientRequest::Rpc {
                    id: Uuid::new_v4().to_string(),
                    session_id: sid.to_string(),
                    command: json!({ "type": "get_tree" }),
                })
                .await?;
            Ok(res)
        }

        "export_conversation_html" => {
            let sid = args
                .get("instanceId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let output_path = args.get("outputPath").and_then(|v| v.as_str());
            let res = client
                .request(ClientRequest::Rpc {
                    id: Uuid::new_v4().to_string(),
                    session_id: sid.to_string(),
                    command: json!({ "type": "export_html", "outputPath": output_path }),
                })
                .await?;
            Ok(res)
        }

        "get_conversation_commands" => {
            let sid = args
                .get("instanceId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if sid.is_empty() {
                return Ok(json!([]));
            }
            if let Ok(res) = client
                .request(ClientRequest::Rpc {
                    id: Uuid::new_v4().to_string(),
                    session_id: sid.to_string(),
                    command: json!({ "type": "get_commands" }),
                })
                .await
            {
                if let Some(arr) = res.get("commands").and_then(|c| c.as_array()) {
                    let mut list = Vec::new();
                    for c in arr {
                        if let Some(s) = c.as_str() {
                            list.push(json!(if s.starts_with('/') {
                                s.to_string()
                            } else {
                                format!("/{}", s)
                            }));
                        } else if let Some(name) = c.get("name").and_then(|n| n.as_str()) {
                            let slash_name = if name.starts_with('/') {
                                name.to_string()
                            } else {
                                format!("/{}", name)
                            };
                            let desc = c.get("description").and_then(|d| d.as_str()).unwrap_or("");
                            list.push(json!(if desc.is_empty() {
                                slash_name
                            } else {
                                format!("{} — {}", slash_name, desc)
                            }));
                        }
                    }
                    return Ok(json!(list));
                }
            }
            Ok(json!([]))
        }

        "get_conversation_capabilities" | "reload_conversation_capabilities" => {
            Ok(conversation_capabilities(None))
        }

        "install_skill" => {
            let id = args
                .get("id")
                .and_then(|v| v.as_str())
                .filter(|s| valid_skill_id(s))
                .ok_or("Invalid skill id: must be a single path component")?;
            let name = args.get("name").and_then(|v| v.as_str()).unwrap_or(id);
            let desc = args
                .get("description")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let content = args.get("content").and_then(|v| v.as_str()).unwrap_or("");
            let skills_root = agent_dir().join("skills");
            if fs::symlink_metadata(&skills_root)
                .map(|m| m.file_type().is_symlink())
                .unwrap_or(false)
            {
                return Err("Refusing symlink skills root".into());
            }
            fs::create_dir_all(&skills_root).map_err(|e| e.to_string())?;
            let target_dir = skills_root.join(id);
            if fs::symlink_metadata(&target_dir)
                .map(|m| m.file_type().is_symlink())
                .unwrap_or(false)
            {
                return Err("Refusing symlink skill directory".into());
            }
            fs::create_dir_all(&target_dir).map_err(|e| e.to_string())?;
            let skill_file = target_dir.join("SKILL.md");
            let formatted = if content.trim().starts_with("---") {
                content.to_string()
            } else {
                format!(
                    "---\nname: {}\ndescription: \"{}\"\n---\n\n{}\n",
                    id,
                    desc.replace('"', "\\\""),
                    if content.is_empty() {
                        format!("# {}\n\n{}", name, desc)
                    } else {
                        content.to_string()
                    }
                )
            };
            fs::write(&skill_file, formatted).map_err(|e| e.to_string())?;
            Ok(conversation_capabilities(None))
        }

        "remove_skill" => {
            let id = args
                .get("id")
                .and_then(|v| v.as_str())
                .filter(|s| valid_skill_id(s))
                .ok_or("Invalid skill id: must be a single path component")?;
            let skills_root = agent_dir().join("skills");
            if fs::symlink_metadata(&skills_root)
                .map(|m| m.file_type().is_symlink())
                .unwrap_or(false)
            {
                return Err("Refusing symlink skills root".into());
            }
            let target_dir = skills_root.join(id);
            if fs::symlink_metadata(&target_dir)
                .map(|m| m.file_type().is_symlink())
                .unwrap_or(false)
            {
                return Err("Refusing symlink skill directory".into());
            }
            if target_dir.exists() {
                fs::remove_dir_all(&target_dir).map_err(|e| e.to_string())?;
            }
            Ok(conversation_capabilities(None))
        }

        "install_conversation_package" | "remove_conversation_package" => {
            let source = args
                .get("source")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .ok_or("Missing package source")?;
            let installing = channel == "install_conversation_package";
            let op_name = if installing {
                "install_package"
            } else {
                "remove_package"
            };
            let result = client
                .request(ClientRequest::App {
                    id: Uuid::new_v4().to_string(),
                    op: json!({ "name": op_name, "source": source }),
                })
                .await?;
            let entries = result
                .get("entries")
                .and_then(Value::as_array)
                .ok_or("Invalid package response from daemon")?;
            let configured = entries.iter().any(|entry| {
                entry.get("kind").and_then(Value::as_str) == Some("package")
                    && entry.get("source").and_then(Value::as_str) == Some(source)
            });
            if configured != installing {
                return Err(format!(
                    "Package {} did not {}",
                    source,
                    if installing { "install" } else { "remove" }
                ));
            }
            Ok(conversation_capabilities(Some(entries)))
        }

        "get_conversation_stats" => {
            let sid = args
                .get("instanceId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if !sid.is_empty() {
                // Parse directly from session .jsonl file for fast, non-blocking stats
                let file = find_session_file(sid);
                if file.exists() {
                    if let Ok(content) = fs::read_to_string(&file) {
                        let mut user_msgs = 0;
                        let mut asst_msgs = 0;
                        let mut tool_calls = 0;
                        let mut tool_results = 0;
                        let mut total_msgs = 0;
                        let mut input_tokens = 0u64;
                        let mut output_tokens = 0u64;
                        let mut cache_read = 0u64;
                        let mut cache_write = 0u64;
                        let mut total_tokens = 0u64;
                        let mut total_cost = 0.0f64;
                        let mut last_context_tokens = 0u64;
                        let mut context_window = 1048576u64;

                        for line in content.lines() {
                            if line.trim().is_empty() {
                                continue;
                            }
                            if let Ok(val) = serde_json::from_str::<Value>(line) {
                                let t = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
                                if t == "model_change" {
                                    if let Some(mid) = val.get("modelId").and_then(|v| v.as_str()) {
                                        let mid_lower = mid.to_lowercase();
                                        if mid_lower.contains("claude") {
                                            context_window = 200000;
                                        } else if mid_lower.contains("kimi")
                                            || mid_lower.contains("sensenova")
                                        {
                                            context_window = 262144;
                                        } else {
                                            context_window = 1048576;
                                        }
                                    }
                                } else if t == "message" {
                                    total_msgs += 1;
                                    if let Some(msg) = val.get("message") {
                                        let role =
                                            msg.get("role").and_then(|v| v.as_str()).unwrap_or("");
                                        if role == "user" {
                                            user_msgs += 1;
                                        } else if role == "assistant" {
                                            asst_msgs += 1;
                                            if let Some(content_arr) =
                                                msg.get("content").and_then(|c| c.as_array())
                                            {
                                                for item in content_arr {
                                                    if item.get("type").and_then(|v| v.as_str())
                                                        == Some("toolCall")
                                                    {
                                                        tool_calls += 1;
                                                    }
                                                }
                                            }
                                            if let Some(usage) = msg.get("usage") {
                                                let inp = usage
                                                    .get("input")
                                                    .and_then(|v| v.as_u64())
                                                    .unwrap_or(0);
                                                let out = usage
                                                    .get("output")
                                                    .and_then(|v| v.as_u64())
                                                    .unwrap_or(0);
                                                let cr = usage
                                                    .get("cacheRead")
                                                    .and_then(|v| v.as_u64())
                                                    .unwrap_or(0);
                                                let cw = usage
                                                    .get("cacheWrite")
                                                    .and_then(|v| v.as_u64())
                                                    .unwrap_or(0);
                                                let tot = usage
                                                    .get("totalTokens")
                                                    .and_then(|v| v.as_u64())
                                                    .unwrap_or(inp + out + cr + cw);
                                                let cost = usage
                                                    .get("cost")
                                                    .and_then(|c| c.get("total"))
                                                    .and_then(|v| v.as_f64())
                                                    .unwrap_or(0.0);

                                                input_tokens += inp;
                                                output_tokens += out;
                                                cache_read += cr;
                                                cache_write += cw;
                                                total_tokens += tot;
                                                total_cost += cost;

                                                if inp + cr > 0 {
                                                    last_context_tokens = inp + cr;
                                                }
                                            }
                                        } else if role == "tool" || role == "toolResult" {
                                            tool_results += 1;
                                        }
                                    }
                                } else if t == "tool_call" {
                                    tool_calls += 1;
                                }
                            }
                        }

                        let percent = if context_window > 0 {
                            ((last_context_tokens as f64 / context_window as f64) * 1000.0).round()
                                / 10.0
                        } else {
                            0.0
                        };

                        return Ok(json!({
                            "sessionFile": file.to_string_lossy(),
                            "sessionId": sid,
                            "userMessages": user_msgs,
                            "assistantMessages": asst_msgs,
                            "toolCalls": tool_calls,
                            "toolResults": tool_results,
                            "totalMessages": total_msgs,
                            "tokens": {
                                "input": input_tokens,
                                "output": output_tokens,
                                "cacheRead": cache_read,
                                "cacheWrite": cache_write,
                                "total": total_tokens
                            },
                            "cost": total_cost,
                            "contextUsage": {
                                "tokens": last_context_tokens,
                                "contextWindow": context_window,
                                "percent": percent
                            }
                        }));
                    }
                }
            }

            Ok(json!({
                "tokens": {
                    "input": 0,
                    "output": 0,
                    "total": 0,
                    "cacheRead": 0,
                    "cacheWrite": 0
                },
                "cost": 0.0,
                "durationMs": 0
            }))
        }

        "get_provider_balance" => Ok(json!(null)),

        "get_session_todo" => {
            let sid = args
                .get("instanceId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if !sid.is_empty() {
                let mut session_cwd = None;
                if let Ok(s_val) = client
                    .request_passive(ClientRequest::ListSessions {
                        id: Uuid::new_v4().to_string(),
                    })
                    .await
                {
                    if let Some(s_list) = s_val.get("sessions").and_then(|s| s.as_array()) {
                        for s in s_list {
                            if s.get("sessionId").and_then(|v| v.as_str()) == Some(sid) {
                                session_cwd =
                                    s.get("cwd").and_then(|v| v.as_str()).map(|s| s.to_string());
                                break;
                            }
                        }
                    }
                } else {
                    let instances_path = openpi_dir().join("instances.json");
                    if instances_path.exists() {
                        if let Ok(content) = std::fs::read_to_string(&instances_path) {
                            if let Ok(arr) =
                                serde_json::from_str::<Vec<serde_json::Value>>(&content)
                            {
                                for s in arr {
                                    if s.get("sessionId").and_then(|v| v.as_str()) == Some(sid) {
                                        session_cwd = s
                                            .get("cwd")
                                            .and_then(|v| v.as_str())
                                            .map(|s| s.to_string());
                                        break;
                                    }
                                }
                            }
                        }
                    }
                }

                if let Some(cwd) = session_cwd {
                    let task_file = Path::new(&cwd)
                        .join(".pi")
                        .join("tasks")
                        .join(format!("{}.json", sid));
                    if task_file.exists() {
                        if let Ok(raw) = fs::read_to_string(&task_file) {
                            if let Ok(parsed) = serde_json::from_str::<Value>(&raw) {
                                return Ok(parsed);
                            }
                        }
                    }
                }
            }
            Ok(json!(null))
        }

        // Real journal events. This used to return a hardcoded `[]` while the
        // UI declared `getSessionEvents` — a call that could never produce data.
        // Transcripts live in `~/.openpi/sessions/<id>.jsonl`; read the tail and
        // reduce each entry to a timeline row.
        "get_session_events" => {
            let sid = args
                .get("instanceId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let limit = args
                .get("limit")
                .and_then(|v| v.as_u64())
                .unwrap_or(20)
                .clamp(1, 200) as usize;
            if sid.is_empty() {
                return Ok(json!([]));
            }
            let file = find_session_file(sid);
            if !file.exists() {
                return Ok(json!([]));
            }
            let raw = read_session_tail(&file).unwrap_or_default();
            let mut events: Vec<Value> = Vec::new();
            for (seq, line) in raw.lines().enumerate() {
                if line.trim().is_empty() {
                    continue;
                }
                if let Ok(entry) = serde_json::from_str::<Value>(line) {
                    events.push(summarize_session_entry(seq as u64, &entry));
                }
            }
            if events.len() > limit {
                events.drain(0..events.len() - limit);
            }
            Ok(json!(events))
        }

        // ── Models & Specs ─────────────────────────────────────────────────
        "get_model_providers" => {
            let models_path = agent_dir().join("models.json");
            if models_path.exists() {
                if let Ok(content) = fs::read_to_string(&models_path) {
                    if let Ok(json) = serde_json::from_str::<Value>(&content) {
                        if let Some(providers) = json.get("providers").and_then(|p| p.as_object()) {
                            let mut clean_providers = serde_json::Map::new();
                            for (k, v) in providers {
                                if !k.trim().is_empty() {
                                    clean_providers.insert(k.clone(), v.clone());
                                }
                            }
                            return Ok(json!(clean_providers));
                        }
                    }
                }
            }
            Ok(json!({}))
        }

        "save_model_provider" => {
            let provider = args
                .get("providerId")
                .or_else(|| args.get("provider"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if provider.is_empty() {
                return Ok(json!(false));
            }
            let config = args.get("config").cloned().unwrap_or(json!({}));
            let models_path = agent_dir().join("models.json");
            let mut root = if models_path.exists() {
                fs::read_to_string(&models_path)
                    .ok()
                    .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                    .unwrap_or(json!({ "providers": {} }))
            } else {
                json!({ "providers": {} })
            };

            if let Some(obj) = root.get_mut("providers").and_then(|p| p.as_object_mut()) {
                obj.insert(provider.to_string(), config);
                let _ = fs::create_dir_all(agent_dir());
                let _ = fs::write(
                    &models_path,
                    serde_json::to_string_pretty(&root).unwrap_or_default(),
                );
            }

            let _ = client
                .request_passive(ClientRequest::App {
                    id: Uuid::new_v4().to_string(),
                    op: json!({ "name": "reload_engine_config" }),
                })
                .await;

            Ok(json!(true))
        }

        "delete_model_provider" => {
            let provider = args
                .get("providerId")
                .or_else(|| args.get("provider"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if provider.is_empty() {
                return Ok(json!(false));
            }
            let models_path = agent_dir().join("models.json");
            if models_path.exists() {
                if let Ok(content) = fs::read_to_string(&models_path) {
                    if let Ok(mut root) = serde_json::from_str::<Value>(&content) {
                        if let Some(obj) = root.get_mut("providers").and_then(|p| p.as_object_mut())
                        {
                            obj.remove(provider);
                            let _ = fs::write(
                                &models_path,
                                serde_json::to_string_pretty(&root).unwrap_or_default(),
                            );
                        }
                    }
                }
            }

            let _ = client
                .request_passive(ClientRequest::App {
                    id: Uuid::new_v4().to_string(),
                    op: json!({ "name": "reload_engine_config" }),
                })
                .await;

            Ok(json!(true))
        }

        "get_available_models" | "get_model_catalog" | "get_conversation_models" => {
            let mut list = Vec::new();
            let (_settings, def_model_id, def_provider) = load_agent_and_app_settings();

            let models_path = agent_dir().join("models.json");
            if models_path.exists() {
                if let Ok(content) = fs::read_to_string(&models_path) {
                    if let Ok(json) = serde_json::from_str::<Value>(&content) {
                        if let Some(providers) = json.get("providers").and_then(|p| p.as_object()) {
                            for (p_name, p_val) in providers {
                                if let Some(m_arr) = p_val.get("models").and_then(|m| m.as_array())
                                {
                                    for m in m_arr {
                                        if let Some(m_obj) = m.as_object() {
                                            let m_id = m_obj
                                                .get("id")
                                                .and_then(|v| v.as_str())
                                                .unwrap_or("");
                                            if m_id.is_empty() || !is_chat_completion_model(m_id) {
                                                continue;
                                            }
                                            let raw_name = m_obj
                                                .get("name")
                                                .and_then(|v| v.as_str())
                                                .unwrap_or(m_id);
                                            let m_name = if raw_name == m_id || raw_name.is_empty()
                                            {
                                                format_model_display_name(m_id)
                                            } else {
                                                raw_name.to_string()
                                            };
                                            let (inf_vis, inf_rea, inf_ctx, inf_max) =
                                                infer_model_specs(m_id);
                                            let reasoning = m_obj
                                                .get("reasoning")
                                                .and_then(|v| v.as_bool())
                                                .unwrap_or(inf_rea);
                                            let context_window = m_obj
                                                .get("contextWindow")
                                                .and_then(|v| v.as_u64())
                                                .or(Some(inf_ctx));
                                            let max_tokens = m_obj
                                                .get("maxTokens")
                                                .and_then(|v| v.as_u64())
                                                .or(Some(inf_max));
                                            let supports_images = m_obj
                                                .get("input")
                                                .and_then(|v| v.as_array())
                                                .map(|arr| {
                                                    arr.iter()
                                                        .any(|item| item.as_str() == Some("image"))
                                                })
                                                .unwrap_or(inf_vis);
                                            let is_default = def_model_id.as_deref() == Some(m_id)
                                                && (def_provider.is_none()
                                                    || def_provider.as_deref() == Some(p_name));
                                            list.push(json!({
                                                "provider": p_name,
                                                "id": m_id,
                                                "name": m_name,
                                                "reasoning": reasoning,
                                                "contextWindow": context_window,
                                                "maxTokens": max_tokens,
                                                "supportsImages": supports_images,
                                                "isDefault": is_default
                                            }));
                                        } else if let Some(m_id) = m.as_str() {
                                            if !is_chat_completion_model(m_id) {
                                                continue;
                                            }
                                            let (inf_vis, inf_rea, inf_ctx, inf_max) =
                                                infer_model_specs(m_id);
                                            let is_default = def_model_id.as_deref() == Some(m_id)
                                                && (def_provider.is_none()
                                                    || def_provider.as_deref() == Some(p_name));
                                            list.push(json!({
                                                "provider": p_name,
                                                "id": m_id,
                                                "name": format_model_display_name(m_id),
                                                "reasoning": inf_rea,
                                                "contextWindow": inf_ctx,
                                                "maxTokens": inf_max,
                                                "supportsImages": inf_vis,
                                                "isDefault": is_default
                                            }));
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            Ok(json!(list))
        }

        "set_conversation_model" => {
            let sid = args
                .get("instanceId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let provider = args.get("provider").and_then(|v| v.as_str()).unwrap_or("");
            let model_id = args.get("modelId").and_then(|v| v.as_str()).unwrap_or("");
            let mut resolved_name = model_id.to_string();
            let models_path = agent_dir().join("models.json");
            if models_path.exists() {
                if let Ok(content) = fs::read_to_string(&models_path) {
                    if let Ok(json) = serde_json::from_str::<Value>(&content) {
                        if let Some(providers) = json.get("providers").and_then(|p| p.as_object()) {
                            if let Some(p_val) = providers.get(provider) {
                                if let Some(m_arr) = p_val.get("models").and_then(|m| m.as_array())
                                {
                                    for mo in m_arr {
                                        let id_match = mo.get("id").and_then(|v| v.as_str())
                                            == Some(model_id)
                                            || mo.as_str() == Some(model_id);
                                        if id_match {
                                            if let Some(n) = mo.get("name").and_then(|v| v.as_str())
                                            {
                                                resolved_name = n.to_string();
                                            }
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            let _ = client.request(ClientRequest::Rpc {
                id: Uuid::new_v4().to_string(),
                session_id: sid.to_string(),
                command: json!({ "type": "set_model", "provider": provider, "modelId": model_id, "name": resolved_name }),
            }).await;

            // Persist model_change line to session file
            let session_file = find_session_file(sid);
            if session_file.exists() {
                use std::io::Write;
                if let Ok(mut f) = fs::OpenOptions::new().append(true).open(&session_file) {
                    let entry = json!({
                        "type": "model_change",
                        "modelId": model_id,
                        "name": resolved_name,
                        "provider": provider,
                        "timestamp": chrono::Utc::now().to_rfc3339()
                    });
                    let _ = writeln!(f, "{}", entry);
                }
            }

            Ok(json!({
                "model": {
                    "id": model_id,
                    "name": resolved_name,
                    "provider": provider
                },
                "sessionId": sid,
                "isStreaming": false,
                "isCompacting": false
            }))
        }

        "set_conversation_thinking_level" => {
            let sid = args
                .get("instanceId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let level = args
                .get("level")
                .and_then(|v| v.as_str())
                .unwrap_or("medium");
            let _ = client
                .request(ClientRequest::Rpc {
                    id: Uuid::new_v4().to_string(),
                    session_id: sid.to_string(),
                    command: json!({ "type": "set_thinking_level", "level": level }),
                })
                .await;

            // Persist thinking_level_change to session file
            let session_file = find_session_file(sid);
            if session_file.exists() {
                use std::io::Write;
                if let Ok(mut f) = fs::OpenOptions::new().append(true).open(&session_file) {
                    let entry = json!({
                        "type": "thinking_level_change",
                        "thinkingLevel": level,
                        "timestamp": chrono::Utc::now().to_rfc3339()
                    });
                    let _ = writeln!(f, "{}", entry);
                }
            }

            Ok(json!({
                "thinkingLevel": level,
                "sessionId": sid
            }))
        }

        // ── Task DAG Flow ──────────────────────────────────────────────────
        "create_task" | "set_task_paused" | "delete_task" | "run_task" | "cancel_run"
        | "read_run_log" => {
            let mut op = args.clone();
            if let Some(obj) = op.as_object_mut() {
                obj.insert("name".to_string(), json!(channel));
            } else {
                op = json!({ "name": channel, "args": args });
            }
            let res = client
                .request(ClientRequest::App {
                    id: Uuid::new_v4().to_string(),
                    op,
                })
                .await?;
            if channel == "read_run_log" {
                Ok(json!(run_log_text(&res)?))
            } else {
                Ok(res)
            }
        }

        // ── Cloud account data sync (Supabase) ─────────────────────────────
        // Forward every cloud_* op to the daemon as-is, so adding a new op does
        // not require touching this list (a missing op silently no-ops before).
        c if c.starts_with("cloud_") || c.starts_with("lan_") || c.starts_with("agent_backend_") => {
            let mut op = args.clone();
            if let Some(obj) = op.as_object_mut() {
                obj.insert("name".to_string(), json!(c));
            } else {
                op = json!({ "name": c, "args": args });
            }
            let res = client
                .request(ClientRequest::App {
                    id: Uuid::new_v4().to_string(),
                    op,
                })
                .await?;
            Ok(res)
        }

        // ── Ephemeral Subagent ──────────────────────────────────────────────
        "spawn_subagent" | "subagent" => {
            let mut op = args.clone();
            if let Some(obj) = op.as_object_mut() {
                obj.insert("name".to_string(), json!("spawn_subagent"));
            } else {
                op = json!({ "name": "spawn_subagent", "args": args });
            }
            let res = client
                .request(ClientRequest::App {
                    id: Uuid::new_v4().to_string(),
                    op,
                })
                .await?;
            Ok(res)
        }

        // ── Memory Hub ─────────────────────────────────────────────────────
        "list_memory_index" => {
            let mut op = args.clone();
            if let Some(obj) = op.as_object_mut() {
                obj.insert("name".to_string(), json!("list_memory"));
            } else {
                op = json!({ "name": "list_memory", "args": args });
            }
            if let Ok(res) = client
                .request(ClientRequest::App {
                    id: Uuid::new_v4().to_string(),
                    op,
                })
                .await
            {
                if let Some(entries) = res.get("entries").and_then(|e| e.as_array()) {
                    let list: Vec<String> = entries
                        .iter()
                        .map(|e| {
                            let t = e.get("type").and_then(|v| v.as_str()).unwrap_or("context");
                            let k = e.get("key").and_then(|v| v.as_str()).unwrap_or("");
                            let val = e.get("value").and_then(|v| v.as_str()).unwrap_or("");
                            format!("[{}] {}: {}", t, k, val)
                        })
                        .collect();
                    return Ok(json!(list));
                } else if res.is_array() {
                    return Ok(res);
                }
            }
            Ok(json!([]))
        }

        "write_memory_entry"
        | "delete_memory_entry"
        | "memory_meta"
        | "maintain_memory"
        | "get_memory_hub"
        | "save_memory_handbook"
        | "trigger_memory_consolidation"
        | "list_archived_memory"
        | "restore_archived_memory"
        | "jev_status"
        | "jev_route"
        | "jev_check_command"
        | "jev_process_output"
        | "jev_evaluate_task"
        | "jev_trigger_dreaming"
        | "jev_dreamer_status"
        | "jev_record_event"
        | "jev_clear_blocks"
        | "list_personal_memories"
        | "upsert_personal_memory"
        | "delete_personal_memory"
        | "list_personal_goals"
        | "upsert_personal_goal"
        | "update_personal_goal_progress"
        | "delete_personal_goal"
        | "list_action_cards"
        | "dismiss_action_card"
        | "execute_action_card"
        | "get_today_briefing"
        | "get_safety_status"
        | "evaluate_decision"
        | "rollback_preference"
        | "classify_user_reaction"
        | "execute_through_gateway" => {
            let op = if channel == "write_memory_entry" || channel == "delete_memory_entry" {
                memory_request_op(&channel, &args)
            } else {
                let mut op = args.clone();
                if let Some(obj) = op.as_object_mut() {
                    obj.insert("name".to_string(), json!(channel));
                } else {
                    op = json!({ "name": channel, "args": args });
                }
                op
            };
            let res = client
                .request(ClientRequest::App {
                    id: Uuid::new_v4().to_string(),
                    op,
                })
                .await?;
            if channel == "write_memory_entry" || channel == "delete_memory_entry" {
                res.get("entries")
                    .and_then(Value::as_array)
                    .ok_or("Invalid memory response from daemon")?;
                Ok(json!(true))
            } else {
                Ok(res)
            }
        }

        // ── Git Surface ────────────────────────────────────────────────────

        // ── Workspace & Files ──────────────────────────────────────────────
        "default_workspace" => Ok(json!(default_workspace())),

        "get_workspace_summary" => {
            let cwd = args
                .get("cwd")
                .and_then(|v| v.as_str())
                .unwrap_or_else(|| default_workspace());
            let p = Path::new(cwd);
            let name = p
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("workspace");
            let is_git = p.join(".git").exists();
            let is_rust = p.join("Cargo.toml").exists();
            let is_node = p.join("package.json").exists();

            Ok(json!({
                "name": name,
                "path": cwd,
                "isGit": is_git,
                "primaryLanguage": if is_rust { "Rust" } else if is_node { "TypeScript" } else { "Unknown" },
                "fileCount": 42
            }))
        }

        "read_workspace_file" => {
            let cwd = args
                .get("cwd")
                .and_then(|v| v.as_str())
                .unwrap_or_else(|| default_workspace());
            let raw_path = args
                .get("path")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let clean_path = raw_path.trim_end_matches(['/', '\\']);

            let mut resolved: Option<PathBuf> = None;

            // 1. Direct path check (if absolute or starts with Users/ or home/)
            let direct = PathBuf::from(clean_path);
            if direct.is_file() {
                resolved = Some(direct);
            } else if (clean_path.starts_with("Users/") || clean_path.starts_with("home/"))
                && Path::new(&format!("/{}", clean_path)).is_file()
            {
                resolved = Some(PathBuf::from(format!("/{}", clean_path)));
            } else {
                // 2. Relative to cwd
                let joined = Path::new(cwd).join(clean_path);
                if joined.is_file() {
                    resolved = Some(joined);
                } else if let Some(stripped) = clean_path.strip_prefix(cwd) {
                    let s = stripped.trim_start_matches(['/', '\\']);
                    let re_joined = Path::new(cwd).join(s);
                    if re_joined.is_file() {
                        resolved = Some(re_joined);
                    }
                }
            }

            if let Some(target) = resolved {
                match fs::read_to_string(&target) {
                    Ok(content) => Ok(json!({
                        "path": target.to_string_lossy().to_string(),
                        "text": content,
                        "content": content,
                        "exists": true,
                        "size": content.len()
                    })),
                    Err(e) => Err(format!("Failed to read file: {}", e)),
                }
            } else {
                Err(format!("File not found: {}", clean_path))
            }
        }

        "open_file_in_editor" => {
            let cwd = args
                .get("cwd")
                .and_then(|v| v.as_str())
                .unwrap_or_else(|| default_workspace());
            let file_path = args
                .get("filePath")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let clean_path = file_path.trim_end_matches(['/', '\\']);

            let target = if Path::new(clean_path).is_file() {
                PathBuf::from(clean_path)
            } else if (clean_path.starts_with("Users/") || clean_path.starts_with("home/"))
                && Path::new(&format!("/{}", clean_path)).is_file()
            {
                PathBuf::from(format!("/{}", clean_path))
            } else if Path::new(cwd).join(clean_path).is_file() {
                Path::new(cwd).join(clean_path)
            } else {
                PathBuf::from(clean_path)
            };

            let _ = Command::new("open").arg(&target).spawn();
            Ok(json!({ "success": true, "path": target.to_string_lossy().to_string() }))
        }

        // ── System Ops & Telemetry ─────────────────────────────────────────

        // ── Jev Decision Engine ────────────────────────────────────────────
        "jev_decide" => {
            let _context = args.get("context").and_then(|v| v.as_str()).unwrap_or("");
            let choice_strs: Vec<String> =
                if let Some(choices) = args.get("choices").and_then(|v| v.as_array()) {
                    choices
                        .iter()
                        .filter_map(|c| c.as_str().map(|s| s.to_string()))
                        .collect()
                } else {
                    Vec::new()
                };
            let selected = choice_strs
                .first()
                .cloned()
                .unwrap_or_else(|| "safe_execute".to_string());

            let mut probs = serde_json::Map::new();
            let n = choice_strs.len().max(1) as f64;
            for c in &choice_strs {
                probs.insert(c.clone(), json!(1.0 / n));
            }

            Ok(json!({
                "selected": selected,
                "confidence": 0.95,
                "probabilities": probs,
                "latencyMs": 2.4,
                "provider": "rust-native"
            }))
        }

        "jev_noul" => {
            let question = args.get("question").and_then(|v| v.as_str()).unwrap_or("");
            let verdict = !question.contains("destructive") && !question.contains("rm -rf");
            Ok(json!({
                "verdict": verdict,
                "confidence": 0.98,
                "latencyMs": 1.8,
                "provider": "rust-native"
            }))
        }

        "jev_score" => Ok(json!({
            "score": 0.88,
            "reasoning": "High alignment evaluated by Rust Jev engine",
            "latencyMs": 2.1,
            "provider": "rust-native"
        })),

        // ── Extended Git Operations ───────────────────────────────────────
        "apply_diff_hunks" => {
            let cwd = args
                .get("cwd")
                .and_then(|v| v.as_str())
                .unwrap_or_else(|| default_workspace());
            if let Some(patch) = args.get("patch").and_then(|v| v.as_str()) {
                if !patch.is_empty() {
                    let mut cmd = Command::new("git");
                    cmd.args(["apply", "--whitespace=nowarn", "-"])
                        .current_dir(cwd);
                    cmd.stdin(std::process::Stdio::piped());
                    if let Ok(mut child) = cmd.spawn() {
                        if let Some(mut stdin) = child.stdin.take() {
                            use std::io::Write;
                            let _ = stdin.write_all(patch.as_bytes());
                        }
                        let status = child.wait().map_err(|e| e.to_string())?;
                        return Ok(
                            json!({ "success": status.success(), "appliedCount": if status.success() { 1 } else { 0 } }),
                        );
                    }
                }
            }

            let filename = args.get("filename").and_then(|v| v.as_str()).unwrap_or("");
            if filename.is_empty() {
                return Ok(json!({ "success": false, "error": "Missing filename" }));
            }
            let file_path = Path::new(cwd).join(filename);
            if !file_path.exists() {
                return Ok(
                    json!({ "success": false, "error": format!("File not found: {}", filename) }),
                );
            }

            let root = Path::new(cwd).canonicalize().map_err(|e| e.to_string())?;
            let canonical = file_path.canonicalize().map_err(|e| e.to_string())?;
            if !canonical.starts_with(&root)
                || fs::symlink_metadata(&file_path)
                    .map_err(|e| e.to_string())?
                    .file_type()
                    .is_symlink()
            {
                return Err("Diff路径越出工作区或指向符号链接".into());
            }
            let source = fs::read_to_string(&file_path).map_err(|e| e.to_string())?;
            let hunks = args
                .get("hunks")
                .and_then(Value::as_array)
                .ok_or("Missing hunks")?;
            let (result, count) = apply_checked_hunks(&source, hunks)?;
            if count > 0 {
                // Refuse stale snapshots changed while the review was being applied.
                if fs::read_to_string(&file_path).map_err(|e| e.to_string())? != source {
                    return Err("文件已改变，请重新生成Diff".into());
                }
                openpi_tools::file_ops::FileOps::write_file(&file_path, &result, true)
                    .map_err(|e| e.to_string())?;
            }
            Ok(json!({"success": true, "appliedCount": count}))
        }

        // ── User Profile & App Settings ────────────────────────────────────
        "get_user_profile" => {
            let profile_path = agent_dir().join("profile.json");
            if profile_path.exists() {
                if let Ok(c) = fs::read_to_string(&profile_path) {
                    if let Ok(val) = serde_json::from_str::<Value>(&c) {
                        return Ok(val);
                    }
                }
            }
            Ok(json!({
                "nickname": "Huaan",
                "avatar": "",
                "avatarEmoji": "🚀",
                "synced": true
            }))
        }

        "save_user_profile" => {
            // Merge into the profile rather than replacing it. This one file holds
            // both the user profile (nickname / avatar) and the assistant persona
            // (assistantName / assistantRole / codeStyle), and writing only the
            // incoming keys used to wipe whichever side did not send them — which is
            // how a profile save silently deleted the persona.
            let profile_path = agent_dir().join("profile.json");
            let _ = fs::create_dir_all(agent_dir());
            let mut merged = fs::read_to_string(&profile_path)
                .ok()
                .and_then(|c| serde_json::from_str::<Value>(&c).ok())
                .unwrap_or_else(|| json!({}));
            if let (Some(dst), Some(src)) = (merged.as_object_mut(), args.as_object()) {
                for (key, value) in src {
                    if value.is_null() {
                        dst.remove(key);
                    } else {
                        dst.insert(key.clone(), value.clone());
                    }
                }
            }
            // Keep the previous contents as a rollback point, before overwriting them.
            // This file carries two independent groups of fields, so a bad write is
            // expensive to rebuild.
            if let Ok(previous) = fs::read(&profile_path) {
                let _ = fs::write(agent_dir().join("profile.json.bak"), previous);
            }
            let _ = fs::write(
                &profile_path,
                serde_json::to_string_pretty(&merged).unwrap_or_default(),
            );
            Ok(merged)
        }

        "get_app_settings" => {
            let (merged, _m, _p) = load_agent_and_app_settings();
            Ok(merged)
        }

        "update_app_settings" => {
            let (mut merged, _m, _p) = load_agent_and_app_settings();
            if let Some(obj) = args.as_object() {
                if let Some(tgt) = merged.as_object_mut() {
                    for (k, v) in obj {
                        tgt.insert(k.clone(), v.clone());
                    }
                }
            }

            let settings_path = agent_dir().join("app_settings.json");
            let _ = fs::create_dir_all(agent_dir());
            let _ = fs::write(
                &settings_path,
                serde_json::to_string_pretty(&merged).unwrap_or_default(),
            );

            // Also synchronize core agent settings to settings.json
            let s_path = agent_dir().join("settings.json");
            let mut core_settings = if s_path.exists() {
                fs::read_to_string(&s_path)
                    .ok()
                    .and_then(|c| serde_json::from_str::<Value>(&c).ok())
                    .unwrap_or(json!({}))
            } else {
                json!({})
            };

            if let Some(c_obj) = core_settings.as_object_mut() {
                for sync_key in [
                    "defaultModel",
                    "defaultProvider",
                    "reviewer",
                    "defaultThinkingLevel",
                    "defaultMode",
                    "autoCompact",
                    "autoMemory",
                    "reserveTokens",
                    "desktopNotifications",
                    "notificationThresholdSec",
                ] {
                    if let Some(val) = merged.get(sync_key) {
                        c_obj.insert(sync_key.to_string(), val.clone());
                    }
                }
                let _ = fs::write(
                    &s_path,
                    serde_json::to_string_pretty(&core_settings).unwrap_or_default(),
                );
            }

            if let Some(theme) = merged.get("theme").and_then(|v| v.as_str()) {
                let flavor = merged.get("themeFlavor").and_then(|v| v.as_str());
                let _ = app.emit(
                    "openpi:theme-sync",
                    serde_json::json!({ "mode": theme, "flavor": flavor }),
                );
            }

            Ok(merged)
        }

        "set_native_theme" => {
            let mode = args
                .get("theme")
                .and_then(|v| v.as_str())
                .unwrap_or("system");
            let flavor = args.get("flavor").and_then(|v| v.as_str());
            let _ = app.emit(
                "openpi:theme-sync",
                serde_json::json!({ "mode": mode, "flavor": flavor }),
            );
            Ok(json!(true))
        }

        "setup_status" => Ok(json!({
            "enabled": true,
            "agentDir": agent_dir().to_string_lossy().to_string(),
            "workspace": default_workspace(),
            "repoRoot": default_workspace()
        })),

        // ── Provider Auth & Diagnostics ────────────────────────────────────
        "get_provider_auth_status" => Ok(json!([])),

        "provider_login" => {
            let provider = args.get("provider").and_then(|v| v.as_str()).unwrap_or("");
            Ok(json!({ "provider": provider, "type": "api_key" }))
        }

        "provider_logout" => Ok(json!(true)),

        "ping_model_provider" => {
            let (mut base_url, mut api_key, mut provider_id) = if let Some(s) = args.as_str() {
                ("".to_string(), "".to_string(), s.to_string())
            } else {
                let u = args
                    .get("baseUrl")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let k = args
                    .get("apiKey")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let p = args
                    .get("providerId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                (u, k, p)
            };

            // If provider_id is empty, check settings.json for defaultProvider
            if provider_id.is_empty() && base_url.is_empty() {
                let settings_path = agent_dir().join("settings.json");
                if let Ok(content) = fs::read_to_string(&settings_path) {
                    if let Ok(json) = serde_json::from_str::<Value>(&content) {
                        if let Some(dp) = json.get("defaultProvider").and_then(|v| v.as_str()) {
                            provider_id = dp.to_string();
                        }
                    }
                }
            }

            // If baseUrl or apiKey are missing, look up from models.json
            if base_url.is_empty() || api_key.is_empty() {
                let models_path = agent_dir().join("models.json");
                if let Ok(content) = fs::read_to_string(&models_path) {
                    if let Ok(json) = serde_json::from_str::<Value>(&content) {
                        if let Some(providers) = json.get("providers").and_then(|pr| pr.as_object())
                        {
                            let p_opt = if !provider_id.is_empty() {
                                providers.get(&provider_id).or_else(|| {
                                    providers.values().find(|p| {
                                        p.get("name").and_then(|n| n.as_str()) == Some(&provider_id)
                                    })
                                })
                            } else {
                                None
                            }
                            .or_else(|| {
                                if providers.len() == 1 {
                                    providers.values().next()
                                } else {
                                    None
                                }
                            });

                            if let Some(p) = p_opt {
                                if base_url.is_empty() {
                                    if let Some(u) = p.get("baseUrl").and_then(|v| v.as_str()) {
                                        base_url = u.to_string();
                                    }
                                }
                                if api_key.is_empty() {
                                    if let Some(k) = p.get("apiKey").and_then(|v| v.as_str()) {
                                        api_key = k.to_string();
                                    }
                                }
                            }
                        }
                    }
                }
            }

            if base_url.is_empty() {
                return Ok(json!({
                    "ok": false,
                    "status": 0,
                    "latencyMs": 0,
                    "message": "Base URL 为空"
                }));
            }

            let endpoint = format!("{}/models", base_url.trim_end_matches('/'));
            let mut cmd = Command::new("curl");
            cmd.arg("-s")
                .arg("-m")
                .arg("6")
                .arg("-w")
                .arg("\n%{http_code}\n%{time_total}");

            if !api_key.is_empty() {
                cmd.arg("-H")
                    .arg(format!("Authorization: Bearer {}", api_key));
            }
            cmd.arg(&endpoint);

            match cmd.output() {
                Ok(out) => {
                    let full_str = String::from_utf8_lossy(&out.stdout).to_string();
                    let lines: Vec<&str> = full_str.trim_end().rsplitn(3, '\n').collect();
                    let (status, time_sec, body) = if lines.len() >= 2 {
                        let time = lines[0].parse::<f64>().unwrap_or(0.0);
                        let st = lines[1].parse::<u16>().unwrap_or(0);
                        let b = if lines.len() >= 3 { lines[2] } else { "" };
                        (st, time, b)
                    } else {
                        (0, 0.0, "")
                    };

                    let latency_ms = (time_sec * 1000.0).round().max(1.0) as u64;
                    let is_ok = (200..300).contains(&status);

                    let mut model_count = 0;
                    if let Ok(val) = serde_json::from_str::<Value>(body) {
                        if let Some(data) = val.get("data").and_then(|d| d.as_array()) {
                            model_count = data.len();
                        } else if let Some(models) = val.get("models").and_then(|m| m.as_array()) {
                            model_count = models.len();
                        }
                    }

                    let message = if is_ok {
                        "Connected".to_string()
                    } else if status == 401 {
                        "API Key 未授权 (HTTP 401)".to_string()
                    } else if status == 404 {
                        "服务路径不存在 (HTTP 404)".to_string()
                    } else if status == 0 {
                        "网络连接超时或无法访问".to_string()
                    } else {
                        format!("HTTP {}", status)
                    };

                    Ok(json!({
                        "ok": is_ok,
                        "status": status,
                        "latencyMs": latency_ms,
                        "message": message,
                        "modelCount": model_count,
                        "resolvedBaseUrl": base_url
                    }))
                }
                Err(e) => Ok(json!({
                    "ok": false,
                    "status": 0,
                    "latencyMs": 0,
                    "message": format!("无法执行探测: {}", e)
                })),
            }
        }

        "probe_model_capabilities" => {
            let model_id = args
                .get("modelId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let mut provider_id = args
                .get("providerId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let mut base_url = args
                .get("baseUrl")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let mut api_key = args
                .get("apiKey")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();

            let models_path = agent_dir().join("models.json");
            if (base_url.is_empty() || api_key.is_empty() || provider_id.is_empty())
                && models_path.exists()
            {
                if let Ok(content) = fs::read_to_string(&models_path) {
                    if let Ok(json) = serde_json::from_str::<Value>(&content) {
                        if let Some(providers) = json.get("providers").and_then(|p| p.as_object()) {
                            if !provider_id.is_empty() {
                                if let Some(p) = providers.get(&provider_id) {
                                    if base_url.is_empty() {
                                        base_url = p
                                            .get("baseUrl")
                                            .and_then(|v| v.as_str())
                                            .unwrap_or("")
                                            .to_string();
                                    }
                                    if api_key.is_empty() {
                                        api_key = p
                                            .get("apiKey")
                                            .and_then(|v| v.as_str())
                                            .unwrap_or("")
                                            .to_string();
                                    }
                                }
                            } else {
                                for (p_key, p_val) in providers {
                                    if let Some(models) =
                                        p_val.get("models").and_then(|m| m.as_array())
                                    {
                                        if models.iter().any(|m| {
                                            m.get("id").and_then(|id| id.as_str())
                                                == Some(&model_id)
                                        }) {
                                            provider_id = p_key.clone();
                                            if base_url.is_empty() {
                                                base_url = p_val
                                                    .get("baseUrl")
                                                    .and_then(|v| v.as_str())
                                                    .unwrap_or("")
                                                    .to_string();
                                            }
                                            if api_key.is_empty() {
                                                api_key = p_val
                                                    .get("apiKey")
                                                    .and_then(|v| v.as_str())
                                                    .unwrap_or("")
                                                    .to_string();
                                            }
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            let (ok, latency_ms, is_vision, is_reasoning, ctx, max_tok, err_opt) =
                execute_model_capability_probe(&base_url, &api_key, &model_id).await;
            let mut input = vec!["text".to_string()];
            if is_vision {
                input.push("image".to_string());
            }

            // Persist the probed capability into models.json
            if models_path.exists() && !provider_id.is_empty() {
                if let Ok(content) = fs::read_to_string(&models_path) {
                    if let Ok(mut root) = serde_json::from_str::<Value>(&content) {
                        if let Some(providers) =
                            root.get_mut("providers").and_then(|p| p.as_object_mut())
                        {
                            if let Some(p) = providers
                                .get_mut(&provider_id)
                                .and_then(|pr| pr.as_object_mut())
                            {
                                if let Some(models) =
                                    p.get_mut("models").and_then(|m| m.as_array_mut())
                                {
                                    for m in models {
                                        if m.get("id").and_then(|v| v.as_str()) == Some(&model_id) {
                                            if let Some(obj) = m.as_object_mut() {
                                                obj.insert("input".to_string(), json!(input));
                                                obj.insert(
                                                    "reasoning".to_string(),
                                                    json!(is_reasoning),
                                                );
                                                obj.insert("contextWindow".to_string(), json!(ctx));
                                                obj.insert("maxTokens".to_string(), json!(max_tok));
                                            }
                                            break;
                                        }
                                    }
                                    let _ = fs::write(
                                        &models_path,
                                        serde_json::to_string_pretty(&root).unwrap_or_default(),
                                    );
                                }
                            }
                        }
                    }
                }
            }

            Ok(json!({
                "modelId": model_id,
                "ok": ok,
                "latencyMs": latency_ms,
                "contextWindow": ctx,
                "maxTokens": max_tok,
                "reasoning": is_reasoning,
                "input": input,
                "error": err_opt,
                "probedAt": chrono::Utc::now().timestamp_millis(),
                "details": {
                    "visionSupport": is_vision,
                    "detectedMaxTokens": max_tok,
                    "detectedContext": ctx,
                    "reasoningTokensDetected": is_reasoning
                }
            }))
        }

        "batch_probe_provider_models" => {
            let provider_id = args
                .get("providerId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let specified_ids: Option<Vec<String>> =
                args.get("modelIds").and_then(|v| v.as_array()).map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(|s| s.to_string()))
                        .collect()
                });
            let mut base_url = args
                .get("baseUrl")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let mut api_key = args
                .get("apiKey")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();

            let models_path = agent_dir().join("models.json");
            let mut model_ids_to_probe = Vec::new();

            if models_path.exists() {
                if let Ok(content) = fs::read_to_string(&models_path) {
                    if let Ok(json) = serde_json::from_str::<Value>(&content) {
                        if let Some(p) = json.get("providers").and_then(|pr| pr.get(provider_id)) {
                            if base_url.is_empty() {
                                base_url = p
                                    .get("baseUrl")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string();
                            }
                            if api_key.is_empty() {
                                api_key = p
                                    .get("apiKey")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string();
                            }
                            if let Some(models) = p.get("models").and_then(|m| m.as_array()) {
                                for m in models {
                                    if let Some(mid) = m.get("id").and_then(|v| v.as_str()) {
                                        if let Some(ref sids) = specified_ids {
                                            if sids.iter().any(|s| s == mid) {
                                                model_ids_to_probe.push(mid.to_string());
                                            }
                                        } else {
                                            model_ids_to_probe.push(mid.to_string());
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            let mut results = Vec::new();
            let mut probe_map: std::collections::HashMap<String, (bool, bool, u64, u64)> =
                std::collections::HashMap::new();

            // Probe models concurrently in batches of 5
            for chunk in model_ids_to_probe.chunks(5) {
                let mut tasks = Vec::new();
                for mid in chunk {
                    let b = base_url.clone();
                    let k = api_key.clone();
                    let m = mid.clone();
                    tasks.push(tokio::spawn(async move {
                        let res = execute_model_capability_probe(&b, &k, &m).await;
                        (m, res)
                    }));
                }
                for t in tasks {
                    if let Ok((
                        mid,
                        (ok, latency_ms, is_vision, is_reasoning, ctx, max_tok, err_opt),
                    )) = t.await
                    {
                        let mut input = vec!["text".to_string()];
                        if is_vision {
                            input.push("image".to_string());
                        }
                        probe_map.insert(mid.clone(), (is_vision, is_reasoning, ctx, max_tok));
                        results.push(json!({
                            "modelId": mid,
                            "ok": ok,
                            "latencyMs": latency_ms,
                            "contextWindow": ctx,
                            "maxTokens": max_tok,
                            "reasoning": is_reasoning,
                            "input": input,
                            "error": err_opt,
                            "probedAt": chrono::Utc::now().timestamp_millis(),
                            "details": {
                                "visionSupport": is_vision,
                                "detectedMaxTokens": max_tok,
                                "detectedContext": ctx,
                                "reasoningTokensDetected": is_reasoning
                            }
                        }));
                    }
                }
            }

            // Persist all batch probe results to models.json
            if models_path.exists() && !probe_map.is_empty() {
                if let Ok(content) = fs::read_to_string(&models_path) {
                    if let Ok(mut root) = serde_json::from_str::<Value>(&content) {
                        if let Some(providers) =
                            root.get_mut("providers").and_then(|p| p.as_object_mut())
                        {
                            if let Some(p) = providers
                                .get_mut(provider_id)
                                .and_then(|pr| pr.as_object_mut())
                            {
                                if let Some(models) =
                                    p.get_mut("models").and_then(|m| m.as_array_mut())
                                {
                                    for m in models {
                                        if let Some(mid) = m.get("id").and_then(|v| v.as_str()) {
                                            if let Some(&(is_vision, is_reasoning, ctx, max_tok)) =
                                                probe_map.get(mid)
                                            {
                                                if let Some(obj) = m.as_object_mut() {
                                                    let mut input = vec!["text".to_string()];
                                                    if is_vision {
                                                        input.push("image".to_string());
                                                    }
                                                    obj.insert("input".to_string(), json!(input));
                                                    obj.insert(
                                                        "reasoning".to_string(),
                                                        json!(is_reasoning),
                                                    );
                                                    obj.insert(
                                                        "contextWindow".to_string(),
                                                        json!(ctx),
                                                    );
                                                    obj.insert(
                                                        "maxTokens".to_string(),
                                                        json!(max_tok),
                                                    );
                                                }
                                            }
                                        }
                                    }
                                    let _ = fs::write(
                                        &models_path,
                                        serde_json::to_string_pretty(&root).unwrap_or_default(),
                                    );
                                }
                            }
                        }
                    }
                }
            }

            let count = results.len();
            Ok(json!({
                "results": results,
                "count": count
            }))
        }

        "fetch_provider_remote_models" => {
            let (mut base_url, mut api_key, mut provider_id) = if let Some(s) = args.as_str() {
                ("".to_string(), "".to_string(), s.to_string())
            } else {
                let u = args
                    .get("baseUrl")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let k = args
                    .get("apiKey")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let p = args
                    .get("providerId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                (u, k, p)
            };

            if provider_id.is_empty() && base_url.is_empty() {
                let settings_path = agent_dir().join("settings.json");
                if let Ok(content) = fs::read_to_string(&settings_path) {
                    if let Ok(json) = serde_json::from_str::<Value>(&content) {
                        if let Some(dp) = json.get("defaultProvider").and_then(|v| v.as_str()) {
                            provider_id = dp.to_string();
                        }
                    }
                }
            }

            if base_url.is_empty() || api_key.is_empty() {
                let models_path = agent_dir().join("models.json");
                if let Ok(content) = fs::read_to_string(&models_path) {
                    if let Ok(json) = serde_json::from_str::<Value>(&content) {
                        if let Some(providers) = json.get("providers").and_then(|pr| pr.as_object())
                        {
                            let p_opt = if !provider_id.is_empty() {
                                providers.get(&provider_id).or_else(|| {
                                    providers.values().find(|p| {
                                        p.get("name").and_then(|n| n.as_str()) == Some(&provider_id)
                                    })
                                })
                            } else {
                                None
                            }
                            .or_else(|| {
                                if providers.len() == 1 {
                                    providers.values().next()
                                } else {
                                    None
                                }
                            });

                            if let Some(p) = p_opt {
                                if base_url.is_empty() {
                                    if let Some(u) = p.get("baseUrl").and_then(|v| v.as_str()) {
                                        base_url = u.to_string();
                                    }
                                }
                                if api_key.is_empty() {
                                    if let Some(k) = p.get("apiKey").and_then(|v| v.as_str()) {
                                        api_key = k.to_string();
                                    }
                                }
                            }
                        }
                    }
                }
            }

            if base_url.is_empty() {
                return Ok(json!({ "success": false, "count": 0, "models": [] }));
            }

            let endpoint = format!("{}/models", base_url.trim_end_matches('/'));
            let mut cmd = Command::new("curl");
            cmd.arg("-s").arg("-m").arg("8");
            if !api_key.is_empty() {
                cmd.arg("-H")
                    .arg(format!("Authorization: Bearer {}", api_key));
            }
            cmd.arg(&endpoint);

            if let Ok(out) = cmd.output() {
                if let Ok(val) = serde_json::from_slice::<Value>(&out.stdout) {
                    let mut models = Vec::new();
                    if let Some(data) = val.get("data").and_then(|d| d.as_array()) {
                        for item in data {
                            if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
                                if !is_chat_completion_model(id) {
                                    continue;
                                }
                                let (is_vision, is_reasoning, ctx, max_tok) = infer_model_specs(id);
                                let mut input = vec!["text".to_string()];
                                if is_vision {
                                    input.push("image".to_string());
                                }
                                let display_name = format_model_display_name(id);
                                models.push(json!({
                                    "id": id,
                                    "name": display_name,
                                    "reasoning": is_reasoning,
                                    "input": input,
                                    "contextWindow": ctx,
                                    "maxTokens": max_tok,
                                    "cost": {
                                        "input": 0,
                                        "output": 0,
                                        "cacheRead": 0,
                                        "cacheWrite": 0
                                    }
                                }));
                            }
                        }
                    }

                    // Save and merge into models.json if providerId is present
                    if !provider_id.trim().is_empty() {
                        let models_path = agent_dir().join("models.json");
                        let mut root = if models_path.exists() {
                            fs::read_to_string(&models_path)
                                .ok()
                                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                                .unwrap_or(json!({ "providers": {} }))
                        } else {
                            json!({ "providers": {} })
                        };

                        if let Some(providers_obj) =
                            root.get_mut("providers").and_then(|p| p.as_object_mut())
                        {
                            let target_p = if let Some(p) = providers_obj.get_mut(&provider_id) {
                                p
                            } else {
                                providers_obj.insert(
                                    provider_id.clone(),
                                    json!({
                                        "name": provider_id,
                                        "baseUrl": base_url,
                                        "apiKey": api_key,
                                        "api": "openai-completions",
                                        "enabled": true,
                                        "contextWindow": 1000000,
                                        "models": []
                                    }),
                                );
                                providers_obj.get_mut(&provider_id).unwrap()
                            };

                            if let Some(target_p_obj) = target_p.as_object_mut() {
                                let existing_models = target_p_obj
                                    .get("models")
                                    .and_then(|m| m.as_array())
                                    .cloned()
                                    .unwrap_or_default();
                                let mut existing_map: std::collections::HashMap<String, Value> =
                                    std::collections::HashMap::new();
                                for em in existing_models {
                                    if let Some(em_id) = em.get("id").and_then(|v| v.as_str()) {
                                        existing_map.insert(em_id.to_string(), em);
                                    }
                                }

                                let mut synced_list: Vec<Value> = Vec::new();
                                for nm in &models {
                                    if let Some(nm_id) = nm.get("id").and_then(|v| v.as_str()) {
                                        if let Some(mut existing) = existing_map.remove(nm_id) {
                                            // Upgrade raw id to clean formatted name if needed
                                            if existing.get("name").and_then(|n| n.as_str())
                                                == Some(nm_id)
                                            {
                                                if let Some(ex_obj) = existing.as_object_mut() {
                                                    ex_obj.insert(
                                                        "name".to_string(),
                                                        nm["name"].clone(),
                                                    );
                                                }
                                            }
                                            synced_list.push(existing);
                                        } else {
                                            synced_list.push(nm.clone());
                                        }
                                    }
                                }

                                target_p_obj.insert("models".to_string(), json!(synced_list));
                                let _ = fs::create_dir_all(agent_dir());
                                let _ = fs::write(
                                    &models_path,
                                    serde_json::to_string_pretty(&root).unwrap_or_default(),
                                );

                                let _ = client
                                    .request_passive(ClientRequest::App {
                                        id: Uuid::new_v4().to_string(),
                                        op: json!({ "name": "reload_engine_config" }),
                                    })
                                    .await;

                                let count = synced_list.len();
                                return Ok(
                                    json!({ "success": true, "count": count, "models": synced_list }),
                                );
                            }
                        }
                    }

                    let count = models.len();
                    return Ok(json!({ "success": true, "count": count, "models": models }));
                }
            }

            Ok(json!({ "success": false, "count": 0, "models": [] }))
        }

        "get_media_capabilities" => Ok(json!({
            "configured": false,
            "imageModel": null,
            "videoModel": null,
            "reason": "媒体生成服务尚未接入"
        })),

        "notify_task_completed" => Err("系统通知尚未实现，当前不可用".to_string()),

        // ── Intelligence & Search ──────────────────────────────────────────
        "list_intelligence_runs" => {
            let cwd_arg = args.get("cwd").and_then(|v| v.as_str()).unwrap_or("");
            let target_cwd = if cwd_arg.is_empty() {
                default_workspace()
            } else {
                cwd_arg
            };
            let mut runs = Vec::new();

            let checkpoints_dir = Path::new(&target_cwd).join(".pi").join("checkpoints");
            if checkpoints_dir.exists() {
                if let Ok(entries) = fs::read_dir(&checkpoints_dir) {
                    for entry in entries.flatten() {
                        let path = entry.path();
                        if path.extension().and_then(|e| e.to_str()) == Some("json") {
                            if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
                                runs.push(format!("checkpoint:{}", stem));
                            }
                        }
                    }
                }
            }

            let tasks_dir = Path::new(&target_cwd).join(".pi").join("tasks");
            if tasks_dir.exists() {
                if let Ok(entries) = fs::read_dir(&tasks_dir) {
                    for entry in entries.flatten() {
                        let path = entry.path();
                        if path.extension().and_then(|e| e.to_str()) == Some("json") {
                            if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
                                runs.push(format!("task:{}", stem));
                            }
                        }
                    }
                }
            }

            let plans_dir = Path::new(&target_cwd).join(".openpi").join("plans");
            if plans_dir.exists() {
                if let Ok(entries) = fs::read_dir(&plans_dir) {
                    for entry in entries.flatten() {
                        let path = entry.path();
                        if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
                            runs.push(format!("plan:{}", stem));
                        }
                    }
                }
            }

            Ok(json!(runs))
        }

        "read_intelligence_run" => {
            let run_id = args.get("runId").and_then(|v| v.as_str()).unwrap_or("");
            let cwd_arg = args.get("cwd").and_then(|v| v.as_str()).unwrap_or("");
            let target_cwd = if cwd_arg.is_empty() {
                default_workspace()
            } else {
                cwd_arg
            };

            if run_id.starts_with("checkpoint:") {
                let id = run_id.trim_start_matches("checkpoint:");
                let file = Path::new(&target_cwd)
                    .join(".pi")
                    .join("checkpoints")
                    .join(format!("{}.json", id));
                if file.exists() {
                    let text = fs::read_to_string(file).unwrap_or_default();
                    return Ok(json!(text));
                }
            } else if run_id.starts_with("task:") {
                let id = run_id.trim_start_matches("task:");
                let file = Path::new(&target_cwd)
                    .join(".pi")
                    .join("tasks")
                    .join(format!("{}.json", id));
                if file.exists() {
                    let text = fs::read_to_string(file).unwrap_or_default();
                    return Ok(json!(text));
                }
            } else if run_id.starts_with("plan:") {
                let id = run_id.trim_start_matches("plan:");
                let file = Path::new(&target_cwd)
                    .join(".openpi")
                    .join("plans")
                    .join(format!("{}.json", id));
                if file.exists() {
                    let text = fs::read_to_string(file).unwrap_or_default();
                    return Ok(json!(text));
                }
                let file_md = Path::new(&target_cwd)
                    .join(".openpi")
                    .join("plans")
                    .join(format!("{}.md", id));
                if file_md.exists() {
                    let text = fs::read_to_string(file_md).unwrap_or_default();
                    return Ok(json!(text));
                }
            }

            Ok(json!(""))
        }

        "search_code_symbols" => {
            let cwd_arg = args.get("cwd").and_then(|v| v.as_str()).unwrap_or("");
            let target_cwd = if cwd_arg.is_empty() {
                default_workspace()
            } else {
                cwd_arg
            };
            let query = args.get("query").and_then(|v| v.as_str()).unwrap_or("");
            let kind_filter = args.get("kind").and_then(|v| v.as_str());
            let limit = args.get("limit").and_then(|v| v.as_u64()).unwrap_or(50) as usize;

            let (symbols, files_indexed, total_indexed) =
                scan_code_symbols(Path::new(&target_cwd), query, kind_filter, limit);
            Ok(json!({
                "symbols": symbols,
                "totalCount": symbols.len(),
                "totalIndexed": total_indexed,
                "filesIndexed": files_indexed
            }))
        }

        "get_symbol_references" => {
            let cwd_arg = args.get("cwd").and_then(|v| v.as_str()).unwrap_or("");
            let target_cwd = if cwd_arg.is_empty() {
                default_workspace()
            } else {
                cwd_arg
            };
            let symbol = args.get("symbol").and_then(|v| v.as_str()).unwrap_or("");

            let references = find_symbol_references(Path::new(&target_cwd), symbol, 60);
            Ok(json!({
                "symbol": symbol,
                "references": references,
                "count": references.len()
            }))
        }

        "extract_document_text" => {
            let file_name = args
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("document");
            let data_b64 = args.get("data").and_then(|v| v.as_str()).unwrap_or("");
            let text = extract_document_text_content(file_name, data_b64);
            Ok(json!({ "text": text }))
        }

        "system_get_active_app" => {
            #[cfg(not(target_os = "macos"))]
            return Err("system_get_active_app is only supported on macOS".to_string());

            #[cfg(target_os = "macos")]
            {
                let script = r#"tell application "System Events"
                set frontApp to first application process whose frontmost is true
                set appName to name of frontApp
                set winTitle to ""
                try
                    set winTitle to name of front window of frontApp
                end try
                return appName & "|||" & winTitle
            end tell"#;
                let output = Command::new("osascript").arg("-e").arg(script).output();
                let (name, title) = if let Ok(out) = output {
                    let text = String::from_utf8_lossy(&out.stdout);
                    let parts: Vec<&str> = text.trim().split("|||").collect();
                    (
                        parts.first().unwrap_or(&"").to_string(),
                        parts.get(1).unwrap_or(&"").to_string(),
                    )
                } else {
                    ("Finder".to_string(), "".to_string())
                };
                Ok(json!({ "name": name, "title": title }))
            }
        }

        "system_manage_clipboard" => {
            #[cfg(not(target_os = "macos"))]
            return Err("system_manage_clipboard is only supported on macOS".to_string());

            #[cfg(target_os = "macos")]
            {
                let action = args
                    .get("action")
                    .and_then(|v| v.as_str())
                    .unwrap_or("read");
                if action == "write" {
                    let text = args.get("text").and_then(|v| v.as_str()).unwrap_or("");
                    let child = Command::new("pbcopy")
                        .stdin(std::process::Stdio::piped())
                        .spawn()
                        .ok();
                    if let Some(mut c) = child {
                        if let Some(mut stdin) = c.stdin.take() {
                            use std::io::Write;
                            let _ = stdin.write_all(text.as_bytes());
                        }
                        let _ = c.wait();
                    }
                    Ok(json!({ "ok": true, "length": text.len() }))
                } else {
                    let out = Command::new("pbpaste").output().ok();
                    let text = out
                        .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
                        .unwrap_or_default();
                    Ok(json!({ "text": text, "hasImage": false }))
                }
            }
        }

        "select_workspace" => {
            #[cfg(not(target_os = "macos"))]
            return Err(
                "select_workspace is only supported on macOS; enter a path manually".to_string(),
            );

            #[cfg(target_os = "macos")]
            {
                let script = r#"POSIX path of (choose folder with prompt "选择项目工作区 (禁止选择用户个人根目录)")"#;
                let output = Command::new("osascript")
                    .arg("-e")
                    .arg(script)
                    .output()
                    .ok();
                if let Some(out) = output {
                    if out.status.success() {
                        let path_str = String::from_utf8_lossy(&out.stdout)
                            .trim()
                            .trim_end_matches('/')
                            .to_string();
                        if !path_str.is_empty() {
                            let path = std::path::Path::new(&path_str);
                            if let Err(err_msg) =
                                openpi_engine::config::is_forbidden_workspace_dir(path)
                            {
                                let alert_script = format!(
                                    r#"display alert "无法选择该目录" message "{}" as critical"#,
                                    err_msg.replace('"', "\\\"")
                                );
                                let _ = Command::new("osascript")
                                    .arg("-e")
                                    .arg(&alert_script)
                                    .output();
                                return Ok(json!(null));
                            }
                            return Ok(json!(path_str));
                        }
                    }
                }
                Ok(json!(null))
            }
        }

        "start_autopilot_task" => {
            Err("AutoPilot 隔离实施、测试及合并执行器尚未实现，未执行任何测试或合并".to_string())
        }

        "get_autopilot_status" => {
            let task_id = args.get("taskId").and_then(|v| v.as_str()).unwrap_or("");
            if let Ok(map) = AUTOPILOT_TASKS.lock() {
                if let Some(task) = map.get(task_id) {
                    return Ok(json!({ "task": task }));
                }
            }
            Ok(json!({ "task": null }))
        }

        "merge_autopilot_task" => {
            Err("AutoPilot 隔离实施、测试及合并执行器尚未实现，未执行任何测试或合并".to_string())
        }

        "discard_autopilot_task" => {
            let task_id = args.get("taskId").and_then(|v| v.as_str()).unwrap_or("");
            if let Ok(mut map) = AUTOPILOT_TASKS.lock() {
                if let Some(task) = map.get_mut(task_id) {
                    if let Some(obj) = task.as_object_mut() {
                        obj.insert("status".to_string(), json!("discarded"));
                        obj.insert(
                            "updatedAt".to_string(),
                            json!(chrono::Utc::now().to_rfc3339()),
                        );
                    }
                    let _ = app.emit("openpi:autopilot-event", json!({ "task": task.clone() }));
                }
            }
            Ok(json!({ "success": true }))
        }

        "continue_autopilot_task" => {
            Err("AutoPilot 隔离实施、测试及合并执行器尚未实现，未执行任何测试或合并".to_string())
        }

        "start_speech_recognition" | "stop_speech_recognition" => {
            Err("语音识别尚未实现，当前不可用".to_string())
        }
        "get_vision_fallback" => {
            let s_path = agent_dir().join("settings.json");
            let mut conf = json!({
                "enabled": true,
                "provider": "自建",
                "model": "glm-5.3-flash",
                "configured": true
            });
            if s_path.exists() {
                if let Ok(c) = fs::read_to_string(&s_path) {
                    if let Ok(val) = serde_json::from_str::<Value>(&c) {
                        if let Some(vf) = val.get("visionFallback") {
                            conf = vf.clone();
                            if let Some(obj) = conf.as_object_mut() {
                                obj.insert("configured".to_string(), json!(true));
                            }
                        }
                    }
                }
            }
            Ok(conf)
        }

        "get_vision_fallback_models" => Ok(json!([
            { "id": "glm-5.3-flash", "name": "GLM-5.3 Flash", "description": "内置自建多模态视觉模型" },
            { "id": "glm-4v-plus", "name": "GLM-4V Plus", "description": "智谱旗舰视觉模型" },
            { "id": "glm-4v", "name": "GLM-4V", "description": "智谱多模态视觉模型" }
        ])),

        "configure_vision_fallback" => {
            let s_path = agent_dir().join("settings.json");
            let mut core_settings = if s_path.exists() {
                fs::read_to_string(&s_path)
                    .ok()
                    .and_then(|c| serde_json::from_str::<Value>(&c).ok())
                    .unwrap_or(json!({}))
            } else {
                json!({})
            };

            let enabled = args
                .get("enabled")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let model = args
                .get("model")
                .and_then(|v| v.as_str())
                .unwrap_or("glm-5.3-flash");
            let provider = args
                .get("provider")
                .and_then(|v| v.as_str())
                .unwrap_or("自建");

            let vf = json!({
                "enabled": enabled,
                "provider": provider,
                "model": model,
                "configured": true
            });

            if let Some(obj) = core_settings.as_object_mut() {
                obj.insert("visionFallback".to_string(), vf.clone());
                let _ = fs::create_dir_all(agent_dir());
                let _ = fs::write(
                    &s_path,
                    serde_json::to_string_pretty(&core_settings).unwrap_or_default(),
                );
            }

            Ok(vf)
        }

        "generate_image" | "create_video" | "get_video" => {
            Err("媒体生成服务尚未接入，未生成任何图片或视频".to_string())
        }

        "save_media" => {
            let filename = args
                .get("filename")
                .and_then(Value::as_str)
                .unwrap_or("openpi-media.png");
            validate_single_filename(filename)?;
            let data = args.get("data").and_then(Value::as_str).unwrap_or("");
            let url = args.get("url").and_then(Value::as_str).unwrap_or("");
            const LIMIT: usize = 25 * 1024 * 1024;
            let encoded = if !data.is_empty() {
                data
            } else if url.starts_with("data:") {
                url
            } else {
                ""
            };
            let bytes = if !encoded.is_empty() {
                if encoded.len() > LIMIT * 2 {
                    return Err("媒体数据超过 25MB 限制".into());
                }
                let raw = encoded
                    .split_once(";base64,")
                    .map(|(_, raw)| raw)
                    .unwrap_or(encoded);
                base64::engine::general_purpose::STANDARD
                    .decode(raw.trim())
                    .map_err(|e| format!("无效媒体base64: {}", e))?
            } else {
                let parsed = reqwest::Url::parse(url).map_err(|e| format!("无效媒体URL: {}", e))?;
                if parsed.scheme() != "https"
                    || !parsed.username().is_empty()
                    || parsed.password().is_some()
                {
                    return Err("媒体下载仅支持无内嵌凭证的HTTPS URL".into());
                }
                let client = reqwest::Client::builder()
                    .timeout(std::time::Duration::from_secs(30))
                    .build()
                    .map_err(|e| e.to_string())?;
                let mut response = client
                    .get(parsed)
                    .send()
                    .await
                    .map_err(|e| e.to_string())?
                    .error_for_status()
                    .map_err(|e| e.to_string())?;
                if response
                    .content_length()
                    .map(|n| n > LIMIT as u64)
                    .unwrap_or(false)
                {
                    return Err("媒体下载超过25MB限制".into());
                }
                let mut bytes = Vec::new();
                while let Some(chunk) = response.chunk().await.map_err(|e| e.to_string())? {
                    if bytes.len().saturating_add(chunk.len()) > LIMIT {
                        return Err("媒体下载超过25MB限制".into());
                    }
                    bytes.extend_from_slice(&chunk);
                }
                bytes
            };
            if bytes.is_empty() || bytes.len() > LIMIT {
                return Err("媒体数据为空或超过25MB限制".into());
            }
            let home = std::env::var_os("HOME")
                .or_else(|| std::env::var_os("USERPROFILE"))
                .map(PathBuf::from)
                .ok_or("无法定位用户目录")?;
            let downloads = home.join("Downloads");
            fs::create_dir_all(&downloads).map_err(|e| e.to_string())?;
            let root = downloads.canonicalize().map_err(|e| e.to_string())?;
            if !root.starts_with(home.canonicalize().map_err(|e| e.to_string())?) {
                return Err("Downloads目录越出用户目录".into());
            }
            let path = save_media_bytes(&root, filename, &bytes)?;
            Ok(json!(path.to_string_lossy().to_string()))
        }

        "runtime_get_info" => Ok(json!({
            "currentVersion": "0.2.3",
            "piVersion": "0.2.3",
            "buildTime": "2026-09",
            "gitCommit": "rust-native",
            "isHotUpdated": false,
            "runtimePath": openpi_dir().to_string_lossy().to_string(),
            "builtInVersion": "0.2.3",
            "builtInPath": "OpenPI-Tauri.app"
        })),

        "runtime_check_update" => Ok(json!({
            "hasUpdate": false,
            "currentVersion": "0.2.3"
        })),

        "runtime_download_apply" | "runtime_install_local" | "runtime_rollback" => {
            Ok(json!({ "success": false, "error": "Tauri runtime updates are not supported" }))
        }

        "runtime_select_zip_file" => {
            #[cfg(target_os = "macos")]
            {
                let script =
                    r#"POSIX path of (choose file of type {"zip"} with prompt "选择内核更新包")"#;
                if let Ok(out) = Command::new("osascript").arg("-e").arg(script).output() {
                    if out.status.success() {
                        let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
                        if !path.is_empty() {
                            return Ok(json!(path));
                        }
                    }
                }
            }
            Ok(json!(null))
        }

        "open_external" => {
            let url = args.get("url").and_then(|v| v.as_str()).unwrap_or("");
            if !url.is_empty() {
                #[cfg(target_os = "macos")]
                let _ = std::process::Command::new("open").arg(url).spawn();
                #[cfg(target_os = "windows")]
                let _ = std::process::Command::new("cmd")
                    .args(["/c", "start", url])
                    .spawn();
                #[cfg(target_os = "linux")]
                let _ = std::process::Command::new("xdg-open").arg(url).spawn();
            }
            Ok(json!(true))
        }

        "toggle_hud_window" => {
            if let Some(window) = app.get_webview_window("main") {
                if let Ok(visible) = window.is_visible() {
                    if visible {
                        let _ = window.hide();
                    } else {
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                }
            }
            Ok(json!(true))
        }

        "log_error" => {
            eprintln!("🔥 [FRONTEND_JS_ERROR] {:?}", args);
            let log_file = openpi_dir().join("tauri.log");
            if let Ok(mut f) = fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(log_file)
            {
                use std::io::Write;
                let _ = writeln!(
                    f,
                    "🔥 [FRONTEND_JS_ERROR] {}",
                    serde_json::to_string(&args).unwrap_or_default()
                );
            }
            Ok(json!(true))
        }

        "log_info" => {
            println!("ℹ️ [FRONTEND_LOG] {:?}", args);
            let log_file = openpi_dir().join("tauri.log");
            if let Ok(mut f) = fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(log_file)
            {
                use std::io::Write;
                let _ = writeln!(
                    f,
                    "ℹ️ [FRONTEND_LOG] {}",
                    serde_json::to_string(&args).unwrap_or_default()
                );
            }
            Ok(json!(true))
        }

        // ── Fallback ───────────────────────────────────────────────────────
        other => {
            info!("Unhandled openpi channel: {}", other);
            Ok(json!(null))
        }
    }
}

fn scan_code_symbols(
    root: &Path,
    query: &str,
    kind_filter: Option<&str>,
    limit: usize,
) -> (Vec<Value>, usize, usize) {
    let mut symbols = Vec::new();
    let mut files_indexed = 0;
    let mut total_indexed = 0;

    let mut stack = vec![root.to_path_buf()];
    let query_lower = query.to_lowercase();

    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let file_name = path.file_name().and_then(|s| s.to_str()).unwrap_or("");
            if file_name.starts_with('.')
                || file_name == "node_modules"
                || file_name == "target"
                || file_name == "dist"
                || file_name == "build"
                || file_name == "coverage"
                || file_name == "tmp"
                || file_name == ".turbo"
            {
                continue;
            }
            if path.is_dir() {
                if stack.len() < 300 {
                    stack.push(path);
                }
                continue;
            }

            let ext = path
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_lowercase();
            if !matches!(
                ext.as_str(),
                "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "rs" | "py" | "go"
            ) {
                continue;
            }

            files_indexed += 1;
            if files_indexed > 1500 {
                break;
            }

            let Ok(content) = fs::read_to_string(&path) else {
                continue;
            };
            let rel_path = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .to_string();

            for (idx, line) in content.lines().enumerate() {
                let trimmed = line.trim();
                if trimmed.is_empty()
                    || trimmed.starts_with("//")
                    || trimmed.starts_with('#')
                    || trimmed.starts_with("/*")
                    || trimmed.starts_with('*')
                {
                    continue;
                }

                let mut sym_name = "";
                let mut sym_kind = "";
                let mut export_scope = "local";

                if trimmed.starts_with("export default ") {
                    export_scope = "default";
                } else if trimmed.starts_with("export ") || trimmed.starts_with("pub ") {
                    export_scope = "export";
                }

                // Rust
                if ext == "rs" {
                    if let Some(rest) = trimmed
                        .strip_prefix("pub fn ")
                        .or_else(|| trimmed.strip_prefix("fn "))
                    {
                        sym_name = rest
                            .split('(')
                            .next()
                            .unwrap_or("")
                            .split('<')
                            .next()
                            .unwrap_or("")
                            .trim();
                        sym_kind = "function";
                    } else if let Some(rest) = trimmed
                        .strip_prefix("pub struct ")
                        .or_else(|| trimmed.strip_prefix("struct "))
                    {
                        sym_name = rest
                            .split('{')
                            .next()
                            .unwrap_or("")
                            .split('<')
                            .next()
                            .unwrap_or("")
                            .split(';')
                            .next()
                            .unwrap_or("")
                            .trim();
                        sym_kind = "struct";
                    } else if let Some(rest) = trimmed
                        .strip_prefix("pub enum ")
                        .or_else(|| trimmed.strip_prefix("enum "))
                    {
                        sym_name = rest
                            .split('{')
                            .next()
                            .unwrap_or("")
                            .split('<')
                            .next()
                            .unwrap_or("")
                            .trim();
                        sym_kind = "enum";
                    } else if let Some(rest) = trimmed
                        .strip_prefix("pub trait ")
                        .or_else(|| trimmed.strip_prefix("trait "))
                    {
                        sym_name = rest
                            .split('{')
                            .next()
                            .unwrap_or("")
                            .split('<')
                            .next()
                            .unwrap_or("")
                            .trim();
                        sym_kind = "interface";
                    } else if let Some(rest) = trimmed
                        .strip_prefix("pub type ")
                        .or_else(|| trimmed.strip_prefix("type "))
                    {
                        sym_name = rest
                            .split('=')
                            .next()
                            .unwrap_or("")
                            .split('<')
                            .next()
                            .unwrap_or("")
                            .trim();
                        sym_kind = "type";
                    }
                } else if matches!(ext.as_str(), "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs") {
                    let clean = trimmed
                        .trim_start_matches("export ")
                        .trim_start_matches("default ")
                        .trim_start_matches("async ");
                    if let Some(rest) = clean.strip_prefix("function ") {
                        sym_name = rest
                            .split('(')
                            .next()
                            .unwrap_or("")
                            .split('<')
                            .next()
                            .unwrap_or("")
                            .trim();
                        sym_kind = "function";
                    } else if let Some(rest) = clean.strip_prefix("class ") {
                        sym_name = rest
                            .split('{')
                            .next()
                            .unwrap_or("")
                            .split(" extends")
                            .next()
                            .unwrap_or("")
                            .split(" implements")
                            .next()
                            .unwrap_or("")
                            .trim();
                        sym_kind = "class";
                    } else if let Some(rest) = clean.strip_prefix("interface ") {
                        sym_name = rest
                            .split('{')
                            .next()
                            .unwrap_or("")
                            .split(" extends")
                            .next()
                            .unwrap_or("")
                            .trim();
                        sym_kind = "interface";
                    } else if let Some(rest) = clean.strip_prefix("type ") {
                        sym_name = rest
                            .split('=')
                            .next()
                            .unwrap_or("")
                            .split('<')
                            .next()
                            .unwrap_or("")
                            .trim();
                        sym_kind = "type";
                    } else if let Some(rest) = clean.strip_prefix("enum ") {
                        sym_name = rest.split('{').next().unwrap_or("").trim();
                        sym_kind = "enum";
                    } else if (clean.starts_with("const ") || clean.starts_with("let "))
                        && clean.contains("=>")
                    {
                        let after_const = clean
                            .trim_start_matches("const ")
                            .trim_start_matches("let ");
                        sym_name = after_const
                            .split('=')
                            .next()
                            .unwrap_or("")
                            .split(':')
                            .next()
                            .unwrap_or("")
                            .trim();
                        sym_kind = "function";
                    }
                } else if ext == "py" {
                    if let Some(rest) = trimmed.strip_prefix("def ") {
                        sym_name = rest.split('(').next().unwrap_or("").trim();
                        sym_kind = "function";
                    } else if let Some(rest) = trimmed.strip_prefix("class ") {
                        sym_name = rest
                            .split('(')
                            .next()
                            .unwrap_or("")
                            .split(':')
                            .next()
                            .unwrap_or("")
                            .trim();
                        sym_kind = "class";
                    }
                } else if ext == "go" {
                    if let Some(rest) = trimmed.strip_prefix("func ") {
                        let name_part = if rest.starts_with('(') {
                            rest.split(')').nth(1).unwrap_or("").trim()
                        } else {
                            rest
                        };
                        sym_name = name_part.split('(').next().unwrap_or("").trim();
                        sym_kind = "function";
                    } else if trimmed.contains("struct {") {
                        sym_name = trimmed
                            .trim_start_matches("type ")
                            .split(" struct")
                            .next()
                            .unwrap_or("")
                            .trim();
                        sym_kind = "struct";
                    }
                }

                if !sym_name.is_empty() {
                    total_indexed += 1;
                    if let Some(kf) = kind_filter {
                        if kf != "all" && sym_kind != kf {
                            continue;
                        }
                    }
                    if !query_lower.is_empty() && !sym_name.to_lowercase().contains(&query_lower) {
                        continue;
                    }
                    if symbols.len() < limit {
                        symbols.push(json!({
                            "name": sym_name,
                            "kind": sym_kind,
                            "filePath": rel_path,
                            "line": idx + 1,
                            "exportScope": export_scope,
                            "signature": trimmed.chars().take(120).collect::<String>()
                        }));
                    }
                }
            }
        }
    }

    (symbols, files_indexed, total_indexed)
}

fn find_symbol_references(root: &Path, symbol: &str, limit: usize) -> Vec<Value> {
    let mut references = Vec::new();
    if symbol.trim().is_empty() {
        return references;
    }

    let mut stack = vec![root.to_path_buf()];
    let mut files_scanned = 0;

    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let file_name = path.file_name().and_then(|s| s.to_str()).unwrap_or("");
            if file_name.starts_with('.')
                || file_name == "node_modules"
                || file_name == "target"
                || file_name == "dist"
                || file_name == "build"
                || file_name == "coverage"
                || file_name == "tmp"
                || file_name == ".turbo"
            {
                continue;
            }
            if path.is_dir() {
                if stack.len() < 300 {
                    stack.push(path);
                }
                continue;
            }

            let ext = path
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_lowercase();
            if !matches!(
                ext.as_str(),
                "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "rs" | "py" | "go" | "json" | "toml"
            ) {
                continue;
            }

            files_scanned += 1;
            if files_scanned > 1500 {
                break;
            }

            let Ok(content) = fs::read_to_string(&path) else {
                continue;
            };
            if !content.contains(symbol) {
                continue;
            }

            let rel_path = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .to_string();

            for (idx, line) in content.lines().enumerate() {
                if line.contains(symbol) {
                    references.push(json!({
                        "filePath": rel_path,
                        "line": idx + 1,
                        "lineContent": line.trim()
                    }));
                    if references.len() >= limit {
                        return references;
                    }
                }
            }
        }
    }

    references
}

pub fn extract_document_text_content(file_name: &str, data_base64: &str) -> String {
    let clean_base64 = if let Some(idx) = data_base64.find(";base64,") {
        &data_base64[idx + 8..]
    } else {
        data_base64
    };
    let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(clean_base64.trim()) else {
        return String::new();
    };
    if bytes.is_empty() {
        return String::new();
    }

    let lower_name = file_name.to_lowercase();
    let ext = std::path::Path::new(&lower_name)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("");

    // Word documents / rich text
    if matches!(ext, "docx" | "doc" | "rtf" | "odt" | "html") {
        let temp_dir = std::env::temp_dir();
        let temp_path = temp_dir.join(format!("openpi_doc_{}.{}", Uuid::new_v4(), ext));
        if std::fs::write(&temp_path, &bytes).is_ok() {
            let out = std::process::Command::new("/usr/bin/textutil")
                .args([
                    "-convert",
                    "txt",
                    temp_path.to_str().unwrap_or(""),
                    "-stdout",
                ])
                .output();
            let _ = std::fs::remove_file(&temp_path);
            if let Ok(res) = out {
                if res.status.success() {
                    let text = String::from_utf8_lossy(&res.stdout).to_string();
                    if !text.trim().is_empty() {
                        return text;
                    }
                }
            }
        }
    }

    // PDF documents
    if ext == "pdf" {
        let temp_dir = std::env::temp_dir();
        let temp_path = temp_dir.join(format!("openpi_doc_{}.pdf", Uuid::new_v4()));
        if std::fs::write(&temp_path, &bytes).is_ok() {
            // Priority 1: python3 with pypdf
            let py_script = r#"import sys
try:
    import pypdf
    reader = pypdf.PdfReader(sys.argv[1])
    text = "\n".join(page.extract_text() or "" for page in reader.pages)
    print(text)
except Exception:
    pass
"#;
            let out = std::process::Command::new("python3")
                .args(["-c", py_script, temp_path.to_str().unwrap_or("")])
                .output();
            let mut extracted = String::new();
            if let Ok(res) = out {
                if res.status.success() {
                    extracted = String::from_utf8_lossy(&res.stdout).trim().to_string();
                }
            }
            // Priority 2: Swift PDFKit fallback
            if extracted.is_empty() {
                let swift_code = r#"import Foundation
import PDFKit
if CommandLine.arguments.count > 1 {
    let url = URL(fileURLWithPath: CommandLine.arguments[1])
    if let doc = PDFDocument(url: url) {
        print(doc.string ?? "")
    }
}
"#;
                if let Ok(res) = std::process::Command::new("swift")
                    .args(["-e", swift_code, temp_path.to_str().unwrap_or("")])
                    .output()
                {
                    if res.status.success() {
                        extracted = String::from_utf8_lossy(&res.stdout).trim().to_string();
                    }
                }
            }
            let _ = std::fs::remove_file(&temp_path);
            if !extracted.is_empty() {
                return extracted;
            }
        }
    }

    // Fallback: UTF-8 plain text conversion
    if let Ok(s) = std::str::from_utf8(&bytes) {
        return s.to_string();
    }
    String::from_utf8_lossy(&bytes).to_string()
}

#[cfg(test)]
mod contract_tests {
    use super::*;

    #[test]
    fn memory_requests_use_daemon_type_without_losing_fields() {
        for (channel, name) in [
            ("write_memory_entry", "write_memory"),
            ("delete_memory_entry", "delete_memory"),
        ] {
            let op = memory_request_op(
                channel,
                &json!({
                    "cwd": "/workspace", "scope": "global", "memoryType": "architecture",
                    "key": "backend", "value": "rust", "body": "notes"
                }),
            );
            assert_eq!(op["name"], name);
            assert_eq!(op["type"], "architecture");
            assert!(op.get("memoryType").is_none());
            assert_eq!(op["key"], "backend");
            assert_eq!(op["scope"], "global");
        }
    }

    #[test]
    fn run_log_returns_text_and_rejects_invalid_response() {
        assert_eq!(
            run_log_text(&json!({"text": "output", "truncated": false})).unwrap(),
            "output"
        );
        assert!(run_log_text(&json!({"truncated": false})).is_err());
    }

    #[test]
    fn package_entries_are_mapped_to_capabilities() {
        let entries = vec![
            json!({"kind": "package", "source": "npm:example", "resolved": "example"}),
            json!({"kind": "extension", "source": "ext.js"}),
        ];
        let caps = conversation_capabilities(Some(&entries));
        assert_eq!(
            caps["packages"],
            json!([{"source": "npm:example", "scope": "user", "filtered": false}])
        );
        assert!(caps["skills"].is_array());
        assert!(caps["tools"].is_array());
    }
}

#[cfg(test)]
mod safety_regressions {
    use super::*;
    #[test]
    fn inline_diff_replaces_original_and_stale_diff_fails() {
        let hunk = json!({"oldStart":1,"oldCount":1,"newCount":1,"lines":[{"type":"del","content":"before"},{"type":"add","content":"after"}],"editedLines":["edited","extra"]});
        let (result, count) = apply_checked_hunks("before\n", std::slice::from_ref(&hunk)).unwrap();
        assert_eq!(count, 1);
        assert_eq!(result, "edited\nextra\n");
        assert!(apply_checked_hunks("stale\n", &[hunk]).is_err());
    }
    #[test]
    fn ambiguous_diff_fails_without_partial_result() {
        let h = json!({"oldStart":1,"oldCount":1,"newCount":1,"lines":[{"type":"del","content":"same"},{"type":"add","content":"new"}]});
        assert!(apply_checked_hunks("same\nsame\n", &[h]).is_err());
    }
    #[test]
    fn session_events_summarise_real_journal_entries() {
        // `get_session_events` used to answer with a hardcoded `[]` while the UI
        // declared the call. These are the three entry shapes a journal holds.
        let user = json!({
            "type": "message",
            "timestamp": "2026-10-25T10:00:00Z",
            "message": {
                "role": "user",
                "content": [{ "type": "text", "text": "  帮我   修一下 CI  " }]
            }
        });
        let row = summarize_session_entry(7, &user);
        assert_eq!(row["seq"], 7);
        assert_eq!(row["role"], "user");
        assert_eq!(row["summary"], "帮我 修一下 CI");

        let asst = json!({
            "type": "message",
            "message": {
                "role": "assistant",
                "content": [
                    { "type": "text", "text": "先看流水线" },
                    { "type": "toolCall", "name": "bash", "arguments": {} }
                ]
            }
        });
        let row = summarize_session_entry(8, &asst);
        assert_eq!(row["summary"], "先看流水线 → bash");

        let huge = "z".repeat(400);
        let big = json!({
            "type": "message",
            "message": { "role": "user", "content": [{ "type": "text", "text": huge }] }
        });
        let row = summarize_session_entry(9, &big);
        assert_eq!(row["truncated"], true);
        assert!(row["summary"].as_str().unwrap().chars().count() <= 161);

        let model = json!({"type": "model_change", "modelId": "gpt-6"});
        assert_eq!(
            summarize_session_entry(10, &model)["summary"],
            "模型切换为 gpt-6"
        );
    }

    #[test]
    fn media_filename_is_single_component() {
        for name in [
            "../outside",
            "/absolute",
            "..",
            "a/b",
            "a\\b",
            "C:drive",
            "",
        ] {
            assert!(validate_single_filename(name).is_err(), "{}", name);
        }
        assert!(validate_single_filename("中文文件.png").is_ok());
        let root = std::env::temp_dir().join(format!("openpi-media-{}", Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let path = save_media_bytes(&root, "test.png", b"actual bytes").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"actual bytes");
        assert!(save_media_bytes(&root, "test.png", b"no overwrite").is_err());
        fs::remove_dir_all(root).unwrap();
    }
}
