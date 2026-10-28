//! Which agent runtime executes a turn: the bundled `pi`, the bundled
//! `codex`, or OpenPI's own Rust loop.
//!
//! The switch lives in `~/.openpi/agent/app_settings.json` as
//! `{"backend": "pi" | "codex" | "native"}` and is read by the engine on every
//! turn (`EngineConfig::load`), so changing it applies to the **next** prompt —
//! no daemon restart, unlike the LAN link, which binds a socket at startup.

use anyhow::{bail, Result};
use serde_json::{json, Value};

use openpi_engine::backend::{BackendCapabilities, BackendKind, BACKEND_ENV};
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
    configured_in(&read_settings())
}

fn configured_in(settings: &Value) -> Option<String> {
    settings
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
    status_for(&read_settings())
}

/// Pure half of [`status`]: the same payload, but from settings handed in.
///
/// Split out so tests can assert the shape without writing to the user's real
/// `app_settings.json` — `set()` used to be the only way to obtain a status
/// reply, and a test calling it silently rewrote the live backend choice.
fn status_for(settings: &Value) -> Value {
    let configured = configured_in(settings);
    let env = env_override();
    let effective = BackendKind::resolve(configured.as_deref());
    let paths = BackendPaths::resolve();
    // An env override always outranks the saved choice.
    let env_wins = env.as_deref().and_then(BackendKind::parse).is_some();
    // What each backend can actually accept, straight from the engine's one
    // table. The desktop disables affordances from this instead of offering a
    // control the backend will refuse (images on pi/codex) or that would
    // silently change behaviour.
    let mut capabilities = serde_json::Map::new();
    for (kind, caps) in BackendCapabilities::table() {
        capabilities.insert(kind.as_str().to_string(), json!(caps));
    }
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
        "capabilities": Value::Object(capabilities),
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

    #[test]
    fn status_ships_capabilities_for_every_backend() {
        // The desktop needs this on the *status* call: without it the UI falls
        // back to "everything is supported" (undefined is falsy-adjacent and
        // gets defaulted), which is how codex ended up being offered image
        // attachments it cannot accept.
        let st = status();
        let caps = &st["capabilities"];
        for key in ["pi", "codex", "native"] {
            assert!(
                caps[key].is_object(),
                "missing capabilities for {key}: {st}"
            );
            for field in ["imageAttachments", "injectChannel", "nativeResume", "budgetEnforced"] {
                assert!(
                    caps[key][field].is_boolean(),
                    "capabilities.{key}.{field} is not a boolean: {st}"
                );
            }
        }
        // Values must match the engine table, not merely exist.
        assert_eq!(caps["codex"]["imageAttachments"], json!(false));
        assert_eq!(caps["pi"]["imageAttachments"], json!(false));
        assert_eq!(caps["native"]["imageAttachments"], json!(true));
        assert_eq!(caps["pi"]["injectChannel"], json!(false));
        assert_eq!(caps["native"]["nativeResume"], json!(false));
    }

    #[test]
    fn set_reply_carries_the_same_capabilities() {
        // `set` returns `status()`, and the desktop swaps the whole object in;
        // if capabilities were only on the read path the chips would go blank
        // right after a switch. Asserted through the pure half, so this test
        // never rewrites the live `app_settings.json`.
        let st = status_for(&json!({"backend": "codex"}));
        assert_eq!(st["configured"], json!("codex"));
        assert!(st["capabilities"]["codex"]["injectChannel"].is_boolean());
    }
}
