//! Git operations for the desktop bridge.
//!
//! Extracted from `handle_invoke`, which had grown into a single ~3,270-line
//! function. These arms only shell out to `git` and return JSON, so they are
//! self-contained: the only workspace helper they need is `default_workspace`.

use crate::daemon_client::default_workspace;
use serde_json::{json, Value};
use std::path::Path;
use std::process::Command;

/// Handle a `git_*` channel. Route only `git_*` channels here.
pub fn handle(op: &str, args: &Value) -> Result<Value, String> {
    match op {
        "git_status" => {
            let cwd = args
                .get("cwd")
                .and_then(|v| v.as_str())
                .unwrap_or_else(|| default_workspace());
            let out = Command::new("git")
                .args(["status", "--porcelain=v1", "-z", "-b", "-uall"])
                .current_dir(cwd)
                .output();

            let out = match out {
                Ok(o) => o,
                Err(_) => {
                    return Ok(json!({
                        "isRepo": false,
                        "branch": "",
                        "clean": true,
                        "ahead": 0,
                        "behind": 0,
                        "files": []
                    }));
                }
            };

            if !out.status.success() {
                return Ok(json!({
                    "isRepo": false,
                    "branch": "",
                    "clean": true,
                    "ahead": 0,
                    "behind": 0,
                    "files": []
                }));
            }

            let stdout = String::from_utf8_lossy(&out.stdout).to_string();
            let mut branch = "main".to_string();
            let mut ahead = 0;
            let mut behind = 0;
            let mut files = Vec::new();

            let mut records = stdout
                .split('\0')
                .filter(|record| !record.is_empty())
                .peekable();
            while let Some(record) = records.next() {
                if record.starts_with("##") {
                    let b_info = record.trim_start_matches('#').trim();
                    branch = parse_branch_line(record);
                    if let Some(pos) = b_info.find('[') {
                        let bracket = &b_info[pos..];
                        if let Some(ahead_pos) = bracket.find("ahead ") {
                            let s = &bracket[ahead_pos + 6..];
                            let num: String =
                                s.chars().take_while(|c| c.is_ascii_digit()).collect();
                            ahead = num.parse().unwrap_or(0);
                        }
                        if let Some(behind_pos) = bracket.find("behind ") {
                            let s = &bracket[behind_pos + 7..];
                            let num: String =
                                s.chars().take_while(|c| c.is_ascii_digit()).collect();
                            behind = num.parse().unwrap_or(0);
                        }
                    }
                    continue;
                }
                if record.len() < 3 {
                    continue;
                }
                let bytes = record.as_bytes();
                let x = bytes[0] as char;
                let y = bytes[1] as char;
                let file_path = &record[3..];
                let old_path = if x == 'R' || x == 'C' {
                    records.next()
                } else {
                    None
                };
                if x == '?' && y == '?' {
                    files.push(json!({"path": file_path, "status": "untracked", "staged": false}));
                } else if x == 'U' || y == 'U' || (x == 'A' && y == 'A') || (x == 'D' && y == 'D') {
                    files.push(json!({"path": file_path, "status": "conflicted", "staged": false}));
                } else {
                    if x != ' ' && x != '?' {
                        let st = match x {
                            'A' => "added",
                            'D' => "deleted",
                            'R' => "renamed",
                            _ => "modified",
                        };
                        let mut item = json!({"path": file_path, "status": st, "staged": true});
                        if let Some(old) = old_path {
                            item["oldPath"] = json!(old);
                        }
                        files.push(item);
                    }
                    if y != ' ' && y != '?' {
                        let st = if y == 'D' { "deleted" } else { "modified" };
                        files.push(json!({"path": file_path, "status": st, "staged": false}));
                    }
                }
            }

            Ok(json!({
                "isRepo": true,
                "branch": branch,
                "clean": files.is_empty(),
                "ahead": ahead,
                "behind": behind,
                "files": files
            }))
        }

        "git_diff" => {
            let cwd = args
                .get("cwd")
                .and_then(|v| v.as_str())
                .unwrap_or_else(|| default_workspace());
            let staged = args
                .get("staged")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let mut cmd = Command::new("git");
            cmd.arg("--literal-pathspecs").arg("diff");
            if staged {
                cmd.arg("--cached");
            }
            let file_opt = args
                .get("path")
                .or_else(|| args.get("filePath"))
                .and_then(|v| v.as_str());
            if let Some(file) = file_opt {
                cmd.arg("--").arg(file);
            }
            let out = cmd.current_dir(cwd).output();
            let (mut diff_str, err_msg) = match out {
                Ok(o) => {
                    let s = String::from_utf8_lossy(&o.stdout).to_string();
                    let e = if o.status.success() {
                        None
                    } else {
                        Some(String::from_utf8_lossy(&o.stderr).to_string())
                    };
                    (s, e)
                }
                Err(e) => (String::new(), Some(e.to_string())),
            };

            // `git diff` does not show untracked files. Only use no-index when
            // ls-files confirms this path is not tracked; a clean tracked file
            // must remain an empty diff.
            if diff_str.trim().is_empty() && !staged {
                if let Some(f) = file_opt {
                    let full_path = Path::new(cwd).join(f);
                    let tracked = Command::new("git")
                        .args([
                            "--literal-pathspecs",
                            "ls-files",
                            "--error-unmatch",
                            "--",
                            f,
                        ])
                        .current_dir(cwd)
                        .output()
                        .map(|o| o.status.success())
                        .unwrap_or(false);
                    if !tracked && full_path.is_file() {
                        let null_device = if cfg!(windows) { "NUL" } else { "/dev/null" };
                        if let Ok(no_index) = Command::new("git")
                            .args([
                                "--literal-pathspecs",
                                "diff",
                                "--no-index",
                                "--",
                                null_device,
                                "--",
                                f,
                            ])
                            .current_dir(cwd)
                            .output()
                        {
                            let s = String::from_utf8_lossy(&no_index.stdout).to_string();
                            if !s.is_empty() {
                                diff_str = s;
                            }
                        }
                    }
                }
            }

            Ok(json!({
                "diff": diff_str,
                "error": err_msg
            }))
        }

        "git_stage" => {
            let cwd = args
                .get("cwd")
                .and_then(|v| v.as_str())
                .unwrap_or_else(|| default_workspace());
            let all = args.get("all").and_then(|v| v.as_bool()).unwrap_or(false);
            let mut paths: Vec<String> = Vec::new();
            if let Some(arr) = args.get("paths").and_then(|v| v.as_array()) {
                for p in arr {
                    if let Some(s) = p.as_str() {
                        paths.push(s.to_string());
                    }
                }
            } else if let Some(p) = args.get("path").and_then(|v| v.as_str()) {
                paths.push(p.to_string());
            }

            let mut cmd = Command::new("git");
            cmd.arg("--literal-pathspecs").arg("add");
            if all || paths.is_empty() {
                cmd.arg("-A");
            } else {
                cmd.arg("--");
                for p in &paths {
                    cmd.arg(p);
                }
            }
            match cmd.current_dir(cwd).output() {
                Ok(out) => {
                    let success = out.status.success();
                    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
                    Ok(
                        json!({ "ok": success, "success": success, "error": if success { Value::Null } else { json!(stderr) } }),
                    )
                }
                Err(e) => Ok(json!({ "ok": false, "success": false, "error": e.to_string() })),
            }
        }

        "git_unstage" => {
            let cwd = args
                .get("cwd")
                .and_then(|v| v.as_str())
                .unwrap_or_else(|| default_workspace());
            let all = args.get("all").and_then(|v| v.as_bool()).unwrap_or(false);
            let mut paths: Vec<String> = Vec::new();
            if let Some(arr) = args.get("paths").and_then(|v| v.as_array()) {
                for p in arr {
                    if let Some(s) = p.as_str() {
                        paths.push(s.to_string());
                    }
                }
            } else if let Some(p) = args.get("path").and_then(|v| v.as_str()) {
                paths.push(p.to_string());
            }

            let mut cmd = Command::new("git");
            cmd.args(["--literal-pathspecs", "restore", "--staged"]);
            if all || paths.is_empty() {
                cmd.args(["--", "."]);
            } else {
                cmd.arg("--");
                for p in &paths {
                    cmd.arg(p);
                }
            }
            match cmd.current_dir(cwd).output() {
                Ok(out) => {
                    let success = out.status.success();
                    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
                    Ok(
                        json!({ "ok": success, "success": success, "error": if success { Value::Null } else { json!(stderr) } }),
                    )
                }
                Err(e) => Ok(json!({ "ok": false, "success": false, "error": e.to_string() })),
            }
        }

        "git_discard" => {
            let cwd = args
                .get("cwd")
                .and_then(Value::as_str)
                .unwrap_or_else(|| default_workspace());
            let mut paths: Vec<String> = args
                .get("paths")
                .and_then(Value::as_array)
                .map(|v| {
                    v.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            if paths.is_empty() {
                if let Some(path) = args.get("path").and_then(Value::as_str) {
                    paths.push(path.to_string());
                }
            }
            if paths.is_empty() {
                return Err("No paths selected".into());
            }
            for path in &paths {
                if path.is_empty()
                    || path == "."
                    || Path::new(path).is_absolute()
                    || path.split(['/', '\\']).any(|part| part == "..")
                {
                    return Err("invalid discard path".into());
                }
                let tracked = Command::new("git")
                    .args(["--literal-pathspecs", "ls-files", "-z", "--", path])
                    .current_dir(cwd)
                    .output()
                    .map_err(|e| e.to_string())?;
                if !tracked.status.success() {
                    return Err(String::from_utf8_lossy(&tracked.stderr).into_owned());
                }
                let mut restore_path = path.to_string();
                let mut is_tracked = !tracked.stdout.is_empty();
                if !is_tracked {
                    // A staged rename's destination is not in HEAD/index under
                    // that name. Resolve it to the source before restoring.
                    let status = Command::new("git")
                        .args([
                            "--literal-pathspecs",
                            "status",
                            "--porcelain=v1",
                            "-z",
                            "--",
                            path,
                        ])
                        .current_dir(cwd)
                        .output()
                        .map_err(|e| e.to_string())?;
                    let status_text = String::from_utf8_lossy(&status.stdout).into_owned();
                    let mut records = status_text.split('\0').filter(|r| !r.is_empty());
                    while let Some(record) = records.next() {
                        if record.len() >= 3
                            && (record.as_bytes()[0] == b'R' || record.as_bytes()[0] == b'C')
                        {
                            if let Some(source) = records.next() {
                                restore_path = source.to_string();
                                is_tracked = true;
                                break;
                            }
                        }
                    }
                }
                let commands = if !is_tracked {
                    vec![vec!["clean", "-fd", "--", path.as_str()]]
                } else {
                    vec![vec![
                        "restore",
                        "--source=HEAD",
                        "--staged",
                        "--worktree",
                        "--",
                        restore_path.as_str(),
                    ]]
                };
                for arguments in commands {
                    let result = Command::new("git")
                        .arg("--literal-pathspecs")
                        .args(arguments)
                        .current_dir(cwd)
                        .output()
                        .map_err(|e| e.to_string())?;
                    if !result.status.success() {
                        return Err(String::from_utf8_lossy(&result.stderr).into_owned());
                    }
                }
            }
            Ok(json!({"ok": true, "success": true}))
        }

        "git_commit" => {
            let cwd = args
                .get("cwd")
                .and_then(|v| v.as_str())
                .unwrap_or_else(|| default_workspace());
            let msg = args
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("Update");
            let stage_all = args
                .get("stageAll")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if stage_all {
                let _ = Command::new("git")
                    .args(["add", "-A"])
                    .current_dir(cwd)
                    .output();
            }
            match Command::new("git")
                .args(["commit", "-m", msg])
                .current_dir(cwd)
                .output()
            {
                Ok(out) => {
                    let success = out.status.success();
                    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
                    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
                    Ok(json!({
                        "ok": success,
                        "success": success,
                        "output": stdout,
                        "error": if success { Value::Null } else { json!(stderr) }
                    }))
                }
                Err(e) => Ok(json!({ "ok": false, "success": false, "error": e.to_string() })),
            }
        }

        "git_branches" => {
            let cwd = args
                .get("cwd")
                .and_then(|v| v.as_str())
                .unwrap_or_else(|| default_workspace());
            let out = Command::new("git")
                .args(["branch", "-a"])
                .current_dir(cwd)
                .output()
                .map_err(|e| e.to_string())?;
            let stdout = String::from_utf8_lossy(&out.stdout).to_string();
            let mut current = "main".to_string();
            let mut branches = Vec::new();
            for line in stdout.lines() {
                let is_current = line.contains('*');
                let clean = line.replace('*', "").trim().to_string();
                if !clean.is_empty() {
                    if is_current {
                        current = clean.clone();
                    }
                    branches.push(json!({
                        "name": clean,
                        "current": is_current
                    }));
                }
            }
            Ok(json!({
                "current": current,
                "branches": branches
            }))
        }

        "git_checkout" => {
            let cwd = args
                .get("cwd")
                .and_then(|v| v.as_str())
                .unwrap_or_else(|| default_workspace());
            let branch = args
                .get("branch")
                .and_then(|v| v.as_str())
                .unwrap_or("main");
            let create = args
                .get("create")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let mut cmd = Command::new("git");
            cmd.arg("checkout");
            if create {
                cmd.arg("-b");
            }
            cmd.arg(branch);
            match cmd.current_dir(cwd).output() {
                Ok(out) => {
                    let success = out.status.success();
                    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
                    Ok(json!({
                        "ok": success,
                        "success": success,
                        "currentBranch": branch,
                        "error": if success { Value::Null } else { json!(stderr) }
                    }))
                }
                Err(e) => Ok(json!({ "ok": false, "success": false, "error": e.to_string() })),
            }
        }

        "git_sync" => {
            let cwd = args
                .get("cwd")
                .and_then(|v| v.as_str())
                .unwrap_or_else(|| default_workspace());
            let action = args
                .get("action")
                .and_then(|v| v.as_str())
                .unwrap_or("sync");
            match action {
                "pull" => {
                    match Command::new("git")
                        .args(["pull", "--rebase"])
                        .current_dir(cwd)
                        .output()
                    {
                        Ok(out) => {
                            let success = out.status.success();
                            let stdout = String::from_utf8_lossy(&out.stdout).to_string();
                            let stderr = String::from_utf8_lossy(&out.stderr).to_string();
                            Ok(json!({
                                "ok": success,
                                "success": success,
                                "output": stdout,
                                "error": if success { Value::Null } else { json!(stderr) }
                            }))
                        }
                        Err(e) => {
                            Ok(json!({ "ok": false, "success": false, "error": e.to_string() }))
                        }
                    }
                }
                "push" => match Command::new("git").args(["push"]).current_dir(cwd).output() {
                    Ok(out) => {
                        let success = out.status.success();
                        let stdout = String::from_utf8_lossy(&out.stdout).to_string();
                        let stderr = String::from_utf8_lossy(&out.stderr).to_string();
                        Ok(json!({
                            "ok": success,
                            "success": success,
                            "output": stdout,
                            "error": if success { Value::Null } else { json!(stderr) }
                        }))
                    }
                    Err(e) => Ok(json!({ "ok": false, "success": false, "error": e.to_string() })),
                },
                _ => {
                    let _ = Command::new("git")
                        .args(["pull", "--rebase"])
                        .current_dir(cwd)
                        .output();
                    match Command::new("git").args(["push"]).current_dir(cwd).output() {
                        Ok(out) => {
                            let success = out.status.success();
                            let stdout = String::from_utf8_lossy(&out.stdout).to_string();
                            let stderr = String::from_utf8_lossy(&out.stderr).to_string();
                            Ok(json!({
                                "ok": success,
                                "success": success,
                                "output": stdout,
                                "error": if success { Value::Null } else { json!(stderr) }
                            }))
                        }
                        Err(e) => {
                            Ok(json!({ "ok": false, "success": false, "error": e.to_string() }))
                        }
                    }
                }
            }
        }
        "git_init" => {
            let cwd = args
                .get("cwd")
                .and_then(|v| v.as_str())
                .unwrap_or_else(|| default_workspace());
            let _ = std::fs::create_dir_all(cwd);
            match Command::new("git").arg("init").current_dir(cwd).output() {
                Ok(out) => {
                    let success = out.status.success();
                    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
                    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
                    Ok(json!({
                        "ok": success,
                        "success": success,
                        "output": stdout,
                        "error": if success { Value::Null } else { json!(stderr) }
                    }))
                }
                Err(e) => Ok(json!({
                    "ok": false,
                    "success": false,
                    "error": e.to_string()
                })),
            }
        }
        "git_resolve_conflict" => {
            let cwd = args
                .get("cwd")
                .and_then(|v| v.as_str())
                .unwrap_or_else(|| default_workspace());
            let path = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
            let strategy = args
                .get("strategy")
                .and_then(|v| v.as_str())
                .unwrap_or("ours");
            if path.is_empty() {
                return Ok(json!({ "ok": false, "success": false, "error": "Missing path" }));
            }
            let flag = if strategy == "theirs" {
                "--theirs"
            } else {
                "--ours"
            };
            let out = Command::new("git")
                .args(["checkout", flag, path])
                .current_dir(cwd)
                .output();
            match out {
                Ok(o) => {
                    if o.status.success() {
                        let _ = Command::new("git")
                            .args(["add", path])
                            .current_dir(cwd)
                            .output();
                        Ok(json!({ "ok": true, "success": true }))
                    } else {
                        let stderr = String::from_utf8_lossy(&o.stderr).to_string();
                        Ok(json!({ "ok": false, "success": false, "error": stderr }))
                    }
                }
                Err(e) => Ok(json!({ "ok": false, "success": false, "error": e.to_string() })),
            }
        }
        other => Err(format!("unhandled git op: {}", other)),
    }
}

/// 从 `git status -sb` 的 `## ...` 行解析当前分支名。
///
/// 注意：**尚无任何提交**的仓库会输出 `## No commits yet on master`，
/// 直接取第一个 token 会得到 `"No"`（真机上真实出现过）。
fn parse_branch_line(line: &str) -> String {
    let info = line.trim_start_matches('#').trim();
    let info = info.strip_prefix("No commits yet on ").unwrap_or(info);
    info.split_whitespace()
        .next()
        .unwrap_or("main")
        .split("...")
        .next()
        .unwrap_or("main")
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_git_op_is_reported() {
        let err = handle("git_does_not_exist", &json!({})).unwrap_err();
        assert!(err.contains("unhandled git op"));
    }

    #[test]
    fn parses_plain_and_upstream_branch_lines() {
        assert_eq!(parse_branch_line("## main"), "main");
        assert_eq!(
            parse_branch_line("## feature/x...origin/feature/x [ahead 1, behind 2]"),
            "feature/x"
        );
    }

    #[test]
    fn parses_branch_of_a_repo_without_commits() {
        // 关键回归：`## No commits yet on master` 曾被解析成分支名 "No"。
        assert_eq!(parse_branch_line("## No commits yet on master"), "master");
    }

    #[cfg(unix)]
    #[test]
    fn discard_restores_index_and_worktree_for_literal_special_name() {
        let dir = std::env::temp_dir().join(format!(
            "openpi-git-discard-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let cwd = dir.to_string_lossy().to_string();
        let run = |args: &[&str]| {
            let out = Command::new("git")
                .args(args)
                .current_dir(&cwd)
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "git {:?}: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
        };
        run(&["init"]);
        run(&["config", "user.email", "test@example.invalid"]);
        run(&["config", "user.name", "OpenPI Test"]);
        let name = "-special name.txt";
        std::fs::write(dir.join(name), "original").unwrap();
        run(&["add", "--", name]);
        run(&["commit", "-m", "initial"]);
        std::fs::write(dir.join(name), "worktree").unwrap();
        run(&["add", "--", name]);
        std::fs::write(dir.join(name), "unstaged").unwrap();
        let result = handle("git_discard", &json!({"cwd": cwd, "path": name})).unwrap();
        assert_eq!(result["ok"], true);
        assert_eq!(std::fs::read_to_string(dir.join(name)).unwrap(), "original");
        let status = Command::new("git")
            .args(["status", "--porcelain"])
            .current_dir(&dir)
            .output()
            .unwrap();
        assert!(
            status.stdout.is_empty(),
            "discard left changes: {}",
            String::from_utf8_lossy(&status.stdout)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn status_and_init_work_against_a_real_repo() {
        let dir = std::env::temp_dir().join(format!("openpi-gitops-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let cwd = dir.to_string_lossy().to_string();

        let init = handle("git_init", &json!({ "cwd": cwd })).unwrap();
        assert_eq!(init["ok"], true, "git_init should succeed: {:?}", init);

        let status = handle("git_status", &json!({ "cwd": cwd })).unwrap();
        assert_eq!(
            status["isRepo"], true,
            "freshly initialized dir is a repo: {:?}",
            status
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn special_names_status_stage_unstage_rename_discard_and_clean_diff() {
        let dir = std::env::temp_dir().join(format!(
            "openpi-git-special-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let cwd = dir.to_string_lossy().into_owned();
        let run = |args: &[&str]| {
            let out = Command::new("git")
                .args(args)
                .current_dir(&dir)
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "git {:?}: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
        };
        run(&["init"]);
        run(&["config", "user.email", "test@example.invalid"]);
        run(&["config", "user.name", "OpenPI Test"]);
        let names = ["-leading", "trailing ", "中文", "line\nbreak", "literal*?"];
        for (i, name) in names.iter().enumerate() {
            std::fs::write(dir.join(name), format!("v{i}")).unwrap();
        }
        run(&[
            "add",
            "--",
            "-leading",
            "trailing ",
            "中文",
            "line\nbreak",
            "literal*?",
        ]);
        run(&["commit", "-m", "initial"]);

        let status = handle("git_status", &json!({"cwd": cwd})).unwrap();
        assert_eq!(status["clean"], true, "clean special-name repo: {status:?}");
        assert_eq!(
            handle("git_diff", &json!({"cwd": cwd, "path": "中文"})).unwrap()["diff"],
            ""
        );

        std::fs::write(dir.join("-leading"), "changed").unwrap();
        std::fs::write(dir.join("trailing "), "staged").unwrap();
        let staged = handle("git_stage", &json!({"cwd": cwd, "path": "trailing "})).unwrap();
        assert_eq!(
            staged["ok"], true,
            "stage literal trailing-space path: {staged:?}"
        );
        let unstaged = handle("git_unstage", &json!({"cwd": cwd, "path": "trailing "})).unwrap();
        assert_eq!(
            unstaged["ok"], true,
            "unstage literal trailing-space path: {unstaged:?}"
        );
        let status = handle("git_status", &json!({"cwd": cwd})).unwrap();
        let paths: Vec<&str> = status["files"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v["path"].as_str())
            .collect();
        assert!(
            paths.contains(&"-leading") && paths.contains(&"trailing "),
            "special paths lost: {status:?}"
        );

        run(&["mv", "--", "中文", "renamed 中文"]);
        let status = handle("git_status", &json!({"cwd": cwd})).unwrap();
        let rename = status["files"]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["status"] == "renamed")
            .unwrap();
        assert_eq!(rename["path"], "renamed 中文");
        assert_eq!(rename["oldPath"], "中文");

        assert_eq!(
            handle("git_discard", &json!({"cwd": cwd, "path": "-leading"})).unwrap()["ok"],
            true
        );
        assert_eq!(
            handle("git_discard", &json!({"cwd": cwd, "path": "trailing "})).unwrap()["ok"],
            true
        );
        assert_eq!(std::fs::read_to_string(dir.join("-leading")).unwrap(), "v0");
        assert_eq!(
            std::fs::read_to_string(dir.join("trailing ")).unwrap(),
            "v1"
        );
        run(&["reset", "--hard", "HEAD"]);
        let final_status = handle("git_status", &json!({"cwd": cwd})).unwrap();
        assert_eq!(
            final_status["clean"], true,
            "discard left changes: {final_status:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
