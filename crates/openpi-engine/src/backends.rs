//! Locating the bundled agent backends (pi, codex) and their isolated homes.
//!
//! Packaging embeds both backends next to the daemon:
//!
//! ```text
//! OpenPI.app/Contents/Resources/openpi/
//!   bin/openpi-daemon
//!   bin/pi/pi                 # bun-compiled pi, assets live beside it
//!   bin/codex
//! ```
//!
//! A backend binary on its own is not enough: pi resolves `theme/`, `assets/`,
//! `export-html/`, `docs/` and `native/<platform>/prebuilds/` relative to
//! `dirname(process.execPath)`, and both backends keep mutable state in a home
//! directory (`~/.pi`, `~/.codex`). Reading the user's global homes would let a
//! terminal login leak into OpenPI and vice versa, so each backend gets a home
//! under `$OPENPI_DIR/backends/`.

use std::path::{Path, PathBuf};

/// Overrides the directory holding the bundled backends (tests, dev checkouts).
pub const BACKENDS_DIR_ENV: &str = "OPENPI_BACKENDS_DIR";
/// Overrides the pi executable or its containing directory.
pub const PI_BIN_ENV: &str = "OPENPI_PI_BIN";
/// Overrides the codex executable.
pub const CODEX_BIN_ENV: &str = "OPENPI_CODEX_BIN";

const PI_DIR: &str = "pi";
const PI_EXE: &str = "pi";
const CODEX_EXE: &str = "codex";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackendPaths {
    /// Directory holding the bundled backends, when the app ships them.
    pub bundled_dir: Option<PathBuf>,
    pub pi_bin: Option<PathBuf>,
    /// Passed as `PI_PACKAGE_DIR`; pi reads its runtime assets from here.
    pub pi_package_dir: Option<PathBuf>,
    pub pi_agent_dir: PathBuf,
    pub codex_bin: Option<PathBuf>,
    /// Passed as `CODEX_HOME`.
    pub codex_home: PathBuf,
}

impl BackendPaths {
    pub fn resolve() -> Self {
        let root = super::config::openpi_dir().join("backends");
        let bundled_dir = bundled_dir();
        let pi_dir = bundled_dir.as_ref().map(|d| d.join(PI_DIR));

        let pi_bin = std::env::var(PI_BIN_ENV)
            .ok()
            .filter(|v| !v.trim().is_empty())
            .map(|v| normalise_override(&v, PI_EXE))
            .or_else(|| {
                pi_dir
                    .as_ref()
                    .map(|d| d.join(PI_EXE))
                    .filter(|p| is_executable(p))
            })
            .or_else(|| which(PI_EXE));

        let codex_bin = std::env::var(CODEX_BIN_ENV)
            .ok()
            .filter(|v| !v.trim().is_empty())
            .map(|v| normalise_override(&v, CODEX_EXE))
            .or_else(|| {
                bundled_dir
                    .as_ref()
                    .map(|d| d.join(CODEX_EXE))
                    .filter(|p| is_executable(p))
            })
            .or_else(|| which(CODEX_EXE));

        Self {
            bundled_dir,
            pi_bin,
            // Only advertise a package dir we actually own; a PATH-installed pi
            // already knows where its assets are.
            pi_package_dir: pi_dir.filter(|d| d.join(PI_EXE).exists()),
            pi_agent_dir: root.join(PI_DIR),
            codex_bin,
            codex_home: root.join(CODEX_EXE),
        }
    }

    /// Environment the pi backend must be spawned with.
    pub fn pi_env(&self) -> Vec<(&'static str, String)> {
        let mut env = vec![(
            "PI_CODING_AGENT_DIR",
            self.pi_agent_dir.to_string_lossy().into_owned(),
        )];
        if let Some(dir) = &self.pi_package_dir {
            env.push(("PI_PACKAGE_DIR", dir.to_string_lossy().into_owned()));
        }
        env
    }

    /// Environment the codex backend must be spawned with.
    pub fn codex_env(&self) -> Vec<(&'static str, String)> {
        vec![(
            "CODEX_HOME",
            self.codex_home.to_string_lossy().into_owned(),
        )]
    }

    /// One-line summary for startup logs and bug reports.
    pub fn describe(&self) -> String {
        let show = |p: &Option<PathBuf>| match p {
            Some(p) => p.display().to_string(),
            None => "missing".to_string(),
        };
        format!(
            "bundled_dir={} pi={} codex={}",
            self.bundled_dir
                .as_ref()
                .map(|d| d.display().to_string())
                .unwrap_or_else(|| "none".to_string()),
            show(&self.pi_bin),
            show(&self.codex_bin)
        )
    }
}

/// `OPENPI_PI_BIN`/`OPENPI_CODEX_BIN` accept either the executable itself or a
/// directory holding it, so `OPENPI_PI_BIN=/path/to/pi` and
/// `OPENPI_PI_BIN=/path/to/pi/dir` both work.
fn normalise_override(value: &str, exe: &str) -> PathBuf {
    let path = PathBuf::from(value);
    if path.is_dir() {
        path.join(exe)
    } else {
        path
    }
}

fn bundled_dir() -> Option<PathBuf> {
    if let Some(dir) = std::env::var(BACKENDS_DIR_ENV)
        .ok()
        .filter(|v| !v.trim().is_empty())
    {
        return Some(PathBuf::from(dir));
    }
    pick_bundled(&bundled_candidates())
}

fn bundled_candidates() -> Vec<PathBuf> {
    let Some(exe) = std::env::current_exe().ok() else {
        return Vec::new();
    };
    let Some(bin_dir) = exe.parent() else {
        return Vec::new();
    };
    // The daemon itself lives in Contents/Resources/openpi/bin, next to the
    // bundled backends. The Contents/MacOS launcher that execs it sits two
    // levels up, so both layouts are worth a look in a dev build.
    vec![
        bin_dir.to_path_buf(),
        bin_dir.join("../Resources/openpi/bin"),
        bin_dir.join("../../Resources/openpi/bin"),
    ]
}

/// First candidate directory that actually contains a bundled backend.
fn pick_bundled(candidates: &[PathBuf]) -> Option<PathBuf> {
    candidates
        .iter()
        .find(|dir| dir.join(PI_DIR).join(PI_EXE).exists() || dir.join(CODEX_EXE).exists())
        .cloned()
}

fn which(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|dir| dir.join(name))
        .find(|candidate| is_executable(candidate))
}

fn is_executable(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn touch(path: &Path) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, b"#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    fn sandbox(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "openpi-backends-{}-{}",
            tag,
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn picks_the_directory_that_holds_pi() {
        let root = sandbox("pi");
        let bin = root.join("bin");
        touch(&bin.join("pi").join("pi"));
        assert_eq!(pick_bundled(std::slice::from_ref(&bin)), Some(bin.clone()));

        // A dir without either backend is not a backend dir, even if it is the
        // daemon's own directory in a dev checkout.
        let empty = root.join("empty");
        std::fs::create_dir_all(&empty).unwrap();
        assert_eq!(pick_bundled(&[empty]), None);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn override_accepts_file_or_directory() {
        let root = sandbox("override");
        let exe = root.join("pi").join("pi");
        touch(&exe);
        assert_eq!(normalise_override(exe.to_str().unwrap(), "pi"), exe);
        assert_eq!(
            normalise_override(root.join("pi").to_str().unwrap(), "pi"),
            exe
        );
        let _ = std::fs::remove_dir_all(&root);
    }
}
