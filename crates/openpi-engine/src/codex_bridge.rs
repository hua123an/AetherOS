use crate::backends::BackendPaths;
use anyhow::{bail, Context, Result};
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

pub struct CodexBridge;

impl CodexBridge {
    /// 调用本地 Codex CLI 工业级执行循环，流式消费 JSONL 事件
    ///
    /// 后端二进制来自打包好的 Resources/openpi/bin（见 [`BackendPaths`]），
    /// 并强制使用 OpenPI 自己的 `CODEX_HOME`，避免与用户在终端里的 codex
    /// 登录态、model_providers 互相污染。
    pub async fn stream_turn(
        cwd: &str,
        prompt: &str,
        mut on_event: impl FnMut(serde_json::Value),
    ) -> Result<()> {
        let paths = BackendPaths::resolve();
        let exe = paths.codex_bin.clone().with_context(|| {
            "codex backend not found (expected the bundled Resources/openpi/bin/codex \
             or OPENPI_CODEX_BIN)"
        })?;
        std::fs::create_dir_all(&paths.codex_home)
            .with_context(|| format!("creating CODEX_HOME {}", paths.codex_home.display()))?;

        let mut command = Command::new(&exe);
        command
            .arg("exec")
            .arg("--json")
            .arg("--skip-git-repo-check")
            .arg("-C")
            .arg(cwd)
            .arg("-")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            // Never discard stderr: a failed exec is otherwise unexplainable.
            .stderr(Stdio::piped());
        for (key, value) in paths.codex_env() {
            command.env(key, value);
        }

        let mut child = command
            .spawn()
            .with_context(|| format!("Failed to spawn codex binary at {}", exe.display()))?;

        if let Some(mut stdin) = child.stdin.take() {
            stdin.write_all(prompt.as_bytes()).await?;
            stdin.shutdown().await?;
        }

        // Drain stderr concurrently so a chatty backend cannot fill the pipe
        // buffer and deadlock the stdout reader.
        let mut stderr = child.stderr.take();
        let stderr_task = tokio::spawn(async move {
            let mut buf = String::new();
            if let Some(stderr) = stderr.as_mut() {
                let _ = stderr.read_to_string(&mut buf).await;
            }
            buf
        });

        if let Some(stdout) = child.stdout.take() {
            let mut reader = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                if let Ok(json) = serde_json::from_str::<serde_json::Value>(&line) {
                    on_event(json);
                }
            }
        }

        let status = child.wait().await?;
        let stderr = stderr_task.await.unwrap_or_default();
        if !status.success() {
            bail!(
                "codex exited with {}: {}",
                status,
                tail(&stderr, 2_000).trim()
            );
        }
        Ok(())
    }
}

fn tail(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut start = text.len() - max_bytes;
    while start < text.len() && !text.is_char_boundary(start) {
        start += 1;
    }
    &text[start..]
}

#[cfg(test)]
mod tests {
    use super::tail;

    #[test]
    fn tail_keeps_the_end_and_respects_char_boundaries() {
        assert_eq!(tail("short", 100), "short");
        assert_eq!(tail("abcdef", 3), "def");
        // Multi-byte characters must not be sliced in half.
        let text = "错误错误错误";
        let cut = tail(text, 7);
        assert!(text.ends_with(cut));
        assert!(cut.chars().all(|c| c == '误' || c == '错'));
    }
}
