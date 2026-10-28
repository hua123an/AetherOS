//! Which agent runtime executes a turn: the bundled `pi`, the bundled
//! `codex`, or OpenPI's own Rust loop.
//!
//! The switch lives in `~/.openpi/agent/app_settings.json` as
//! `{"backend": "pi" | "codex" | "native"}` and is read by the engine on every
//! turn (`EngineConfig::load`), so changing it applies to the **next** prompt —
//! no daemon restart, unlike the LAN link, which binds a socket at startup.

use anyhow::{bail, Result};
use serde_json::{json, Value};

use openpi_engine::backend::{BackendKind, BACKEND_ENV};
use openpi_engine::config::openpi_dir;
use openpi_engine::BackendPaths;

fn settings_path() -> std::path::PathBuf {
    openpi_dir().join("agent").join("app_settings.json")
}

fn read_settings() -> Value {
    std::fs::read_to_string(settings_path())
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .unwrap_or_else(|| json!({}))
}

/// The value the user picked, if any.
pub fn configured() -> Option<String> {
    read_settings()
        .get("backend")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
}

fn env_override() -> Option<String> {
    std::env::var(BACKEND_ENV)
        .ok()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
}

fn display(path: &Option<std::path::PathBuf>) -> Value {
    match path {
        Some(p) => json!(p.display().to_string()),
        None => Value::Null,
    }
}

pub fn status() -> Value {
    let configured = configured();
    let env = env_override();
    let effective = BackendKind::resolve(configured.as_deref());
    let paths = BackendPaths::resolve();
    // An env override always outranks the saved choice.
    let env_wins = env.as_deref().and_then(BackendKind::parse).is_some();
    json!({
        "configured": configured,
        "envOverride": env,
        "envWins": env_wins,
        "effective": effective.as_str(),
        "available": {
            "pi": paths.pi_bin.is_some(),
            "codex": paths.codex_bin.is_some(),
            "native": true,
        },
        "paths": {
            "bundledDir": display(&paths.bundled_dir),
            "pi": display(&paths.pi_bin),
            "codex": display(&paths.codex_bin),
            "piHome": paths.pi_agent_dir.display().to_string(),
            "codexHome": paths.codex_home.display().to_string(),
        },
        "homes": {
            "piAgentDir": paths.pi_agent_dir.display().to_string(),
            "codexHome": paths.codex_home.display().to_string(),
        }
    })
}

/// Writes the backend switch. `auto` means "first installed backend".
pub fn set(choice: &str) -> Result<Value> {
    let choice = choice.trim().to_ascii_lowercase();
    if choice.is_empty() {
        bail!("backend must not be empty");
    }
    let mut settings = read_settings();
    let object = settings
        .as_object_mut()
        .ok_or_else(|| anyhow::anyhow!("app_settings.json is not a JSON object"))?;
    if choice == "auto" {
        object.insert("backend".to_string(), json!("auto"));
    } else {
        let Some(kind) = BackendKind::parse(&choice) else {
            bail!("unknown backend '{choice}' (expected pi, codex, native or auto)");
        };
        // Refuse to select a backend that cannot start: the turn would silently
        // fall back to the native loop and look like the switch did nothing.
        let paths = BackendPaths::resolve();
        match kind {
            BackendKind::Pi if paths.pi_bin.is_none() => {
                bail!("the pi backend is not installed (no bundled pi or OPENPI_PI_BIN)")
            }
            BackendKind::Codex if paths.codex_bin.is_none() => {
                bail!("the codex backend is not installed (no bundled codex or OPENPI_CODEX_BIN)")
            }
            _ => {}
        }
        object.insert("backend".to_string(), json!(choice));
    }
    let path = settings_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(&path, serde_json::to_string_pretty(&settings)?)?;
    Ok(status())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_unknown_backend_names() {
        let err = set("gpt-9").unwrap_err().to_string();
        assert!(err.contains("unknown backend"), "{err}");
    }

    #[test]
    fn rejects_empty_choice() {
        assert!(set("   ").is_err());
    }

    #[test]
    fn status_reports_every_backend_flag() {
        let st = status();
        for key in ["pi", "codex", "native"] {
            assert!(
                st["available"][key].is_boolean(),
                "missing availability for {key}: {st}"
            );
        }
        assert!(BackendKind::parse(st["effective"].as_str().unwrap()).is_some());
    }
}
