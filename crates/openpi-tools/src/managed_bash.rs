use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::process::Stdio;
use std::time::Instant;
use tokio::io::AsyncReadExt;
#[cfg(windows)]
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::time::{timeout, Duration};
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BashResult {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub is_timed_out: bool,
    pub is_truncated: bool,
    pub duration_ms: u64,
}

pub struct ManagedBash;

#[cfg(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
fn install_linux_detach_filter() -> std::io::Result<()> {
    // Command creates the process group before pre_exec. The inherited filter
    // prevents descendants escaping that group; it is not a filesystem or
    // CPU/memory sandbox. Only async-signal-safe syscalls are used after fork.
    const KILL: u32 = 0x8000_0000;
    const ERRNO: u32 = 0x0005_0000;
    const ALLOW: u32 = 0x7fff_0000;
    #[cfg(target_arch = "x86_64")]
    const AUDIT_ARCH: u32 = 0xc000_003e;
    #[cfg(target_arch = "aarch64")]
    const AUDIT_ARCH: u32 = 0xc000_00b7;
    const NAMESPACE_FLAGS: u32 = 0x7e02_0080;
    const fn stmt(code: u16, k: u32) -> libc::sock_filter {
        libc::sock_filter {
            code,
            jt: 0,
            jf: 0,
            k,
        }
    }
    const fn jump(code: u16, k: u32, jt: u8, jf: u8) -> libc::sock_filter {
        libc::sock_filter { code, jt, jf, k }
    }
    let filter = [
        stmt(0x20, 4), // seccomp_data.arch
        jump(0x15, AUDIT_ARCH, 1, 0),
        stmt(0x06, KILL),
        stmt(0x20, 0),                 // seccomp_data.nr
        jump(0x45, 0x4000_0000, 0, 1), // reject x32 ABI syscall-number bit
        stmt(0x06, KILL),
        jump(0x15, libc::SYS_setpgid as u32, 0, 1),
        stmt(0x06, ERRNO | libc::EPERM as u32),
        jump(0x15, libc::SYS_setsid as u32, 0, 1),
        stmt(0x06, ERRNO | libc::EPERM as u32),
        jump(0x15, libc::SYS_unshare as u32, 0, 1),
        stmt(0x06, ERRNO | libc::EPERM as u32),
        jump(0x15, libc::SYS_setns as u32, 0, 1),
        stmt(0x06, ERRNO | libc::EPERM as u32),
        // clone3 arguments are behind a pointer, inaccessible to classic BPF.
        // ENOSYS permits libc to use clone, whose flags can be inspected.
        jump(0x15, libc::SYS_clone3 as u32, 0, 1),
        stmt(0x06, ERRNO | libc::ENOSYS as u32),
        jump(0x15, libc::SYS_clone as u32, 0, 3),
        stmt(0x20, 16), // seccomp_data.args[0]: clone flags
        jump(0x45, NAMESPACE_FLAGS, 0, 1),
        stmt(0x06, ERRNO | libc::EPERM as u32),
        stmt(0x06, ALLOW),
    ];
    let prog = libc::sock_fprog {
        len: filter.len() as libc::c_ushort,
        filter: filter.as_ptr() as *mut libc::sock_filter,
    };
    if unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    if unsafe { libc::prctl(libc::PR_SET_SECCOMP, libc::SECCOMP_MODE_FILTER, &prog) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(all(
    target_os = "linux",
    not(any(target_arch = "x86_64", target_arch = "aarch64"))
))]
fn install_linux_detach_filter() -> std::io::Result<()> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "process-group protection is unsupported on this Linux architecture",
    ))
}

// RAII also runs when an outer timeout drops this future. Killing the shell
// alone is insufficient: descendants must never outlive a cancelled tool.
#[cfg(windows)]
struct JobObjectGuard(std::os::windows::io::OwnedHandle);

#[cfg(windows)]
impl Drop for JobObjectGuard {
    fn drop(&mut self) {
        // KILL_ON_JOB_CLOSE is the primary cleanup mechanism. TerminateJobObject
        // makes cancellation/timeout deterministic even if another reference to
        // the job handle is unexpectedly retained by the OS.
        use std::os::windows::io::AsRawHandle;
        unsafe {
            let _ = windows_sys::Win32::System::JobObjects::TerminateJobObject(
                self.0.as_raw_handle(),
                1,
            );
        }
        // OwnedHandle closes exactly once and is Send: cancellation may drop
        // this future on another Tokio worker thread.
    }
}

#[cfg(windows)]
fn assign_to_kill_on_close_job(process: &tokio::process::Child) -> std::io::Result<JobObjectGuard> {
    use std::mem::{size_of, zeroed};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return Err(std::io::Error::last_os_error());
        }

        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &mut limits as *mut _ as *mut _,
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        ) == 0
        {
            let error = std::io::Error::last_os_error();
            let _ = windows_sys::Win32::Foundation::CloseHandle(job);
            return Err(error);
        }
        let process_handle = match process.raw_handle() {
            Some(handle) => handle,
            None => {
                let error = std::io::Error::other("Bash process handle was unavailable");
                let _ = windows_sys::Win32::Foundation::CloseHandle(job);
                return Err(error);
            }
        };
        if AssignProcessToJobObject(job, process_handle) == 0 {
            let error = std::io::Error::last_os_error();
            let _ = windows_sys::Win32::Foundation::CloseHandle(job);
            return Err(error);
        }
        use std::os::windows::io::FromRawHandle;
        Ok(JobObjectGuard(
            std::os::windows::io::OwnedHandle::from_raw_handle(job),
        ))
    }
}

#[cfg(unix)]
struct ProcessGroupGuard(u32);
#[cfg(unix)]
impl Drop for ProcessGroupGuard {
    fn drop(&mut self) {
        #[cfg(unix)]
        unsafe {
            libc::kill(-(self.0 as i32), libc::SIGKILL);
        }
    }
}

/// Timeout used when the caller does not specify one.
pub const DEFAULT_TIMEOUT_SECS: u64 = 20;
/// Hard upper bound on any single bash command. Without it a tool call could hold
/// the agent for an arbitrarily long time; the bound is what makes the timeout
/// meaningful, so it is enforced in one named, unit-tested place.
pub const MAX_TIMEOUT_SECS: u64 = 60;

/// Resolve the effective timeout, clamped to [1, MAX_TIMEOUT_SECS].
pub fn effective_timeout_secs(requested: Option<u64>) -> u64 {
    requested
        .unwrap_or(DEFAULT_TIMEOUT_SECS)
        .clamp(1, MAX_TIMEOUT_SECS)
}

impl ManagedBash {
    /// Safely execute bash command with hard-fenced OS timeout and output stream cap
    pub async fn execute<P: AsRef<Path>>(
        cmd: &str,
        cwd: P,
        timeout_secs: Option<u64>,
        max_output_bytes: Option<usize>,
        cancel_token: CancellationToken,
    ) -> Result<BashResult> {
        let t_secs = effective_timeout_secs(timeout_secs);
        let cap_bytes = max_output_bytes.unwrap_or(50 * 1024); // 50KB default cap
        let start = Instant::now();

        if cancel_token.is_cancelled() {
            anyhow::bail!("command cancelled before spawn");
        }
        // Do not fall back to cmd.exe/PowerShell: the tool contract is a bash
        // command, and silently changing interpreters is both surprising and
        // unsafe.  Spawn failure therefore deliberately remains a hard error
        // (fail closed), with an actionable message on Windows installations
        // that do not have Git Bash/WSL available on PATH.
        #[cfg(unix)]
        let shell = "/bin/bash";
        #[cfg(windows)]
        let shell = "bash.exe";
        let mut command = Command::new(shell);
        command
            .current_dir(cwd.as_ref())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(unix)]
        command.args(["-c", cmd]).stdin(Stdio::null());
        #[cfg(windows)]
        command
            .args([
                "--noprofile", "--norc", "-p", "-c",
                "IFS= read -r _openpi_gate || exit 125; exec \"$BASH\" --noprofile --norc -p -c \"$1\"",
                "openpi-managed-bash", cmd,
            ])
            .stdin(Stdio::piped())
            // Do not permit shell startup hooks to execute before the job is
            // assigned. BASH_ENV/ENV can run arbitrary commands on startup.
            .env_remove("BASH_ENV")
            .env_remove("ENV");
        #[cfg(unix)]
        command.process_group(0);
        #[cfg(target_os = "linux")]
        unsafe {
            command.pre_exec(install_linux_detach_filter);
        }
        let mut child = command.spawn().with_context(|| {
            format!("bash shell unavailable ({shell}); install Bash and ensure it is on PATH")
        })?;
        #[cfg(windows)]
        let process_group = assign_to_kill_on_close_job(&child).with_context(|| {
            let _ = child.start_kill();
            "failed to assign Bash process to a Windows Job Object; command was not run"
        })?;
        #[cfg(windows)]
        {
            let mut stdin = child
                .stdin
                .take()
                .ok_or_else(|| anyhow::anyhow!("Bash stdin was not available"))?;
            // Release a fixed one-byte gate, not a possibly multi-megabyte
            // script: writing a script before draining stdout could deadlock
            // outside the timeout/cancellation select below. -p also disables
            // imported shell functions and startup hooks before assignment.
            stdin.write_all(b"\n").await?;
            stdin.shutdown().await?;
        }
        #[cfg(unix)]
        let process_group = ProcessGroupGuard(
            child
                .id()
                .ok_or_else(|| anyhow::anyhow!("missing child PID"))?,
        );

        let mut stdout_handle = child.stdout.take();
        let mut stderr_handle = child.stderr.take();

        let mut stdout_buf = Vec::new();
        let mut stderr_buf = Vec::new();

        let read_future = async {
            let mut out_chunk = [0u8; 4096];
            let mut err_chunk = [0u8; 4096];
            let mut stdout_done = stdout_handle.is_none();
            let mut stderr_done = stderr_handle.is_none();
            let mut is_truncated = false;

            while !stdout_done || !stderr_done {
                tokio::select! {
                    res = async {
                        if let Some(ref mut out) = stdout_handle {
                            out.read(&mut out_chunk).await
                        } else {
                            std::future::pending().await
                        }
                    }, if !stdout_done => {
                        match res {
                            Ok(0) => { stdout_done = true; }
                            Ok(n) => {
                                if stdout_buf.len() < cap_bytes {
                                    if stdout_buf.len() + n <= cap_bytes {
                                        stdout_buf.extend_from_slice(&out_chunk[..n]);
                                    } else {
                                        let remaining = cap_bytes.saturating_sub(stdout_buf.len());
                                        if remaining > 0 {
                                            stdout_buf.extend_from_slice(&out_chunk[..remaining]);
                                        }
                                        is_truncated = true;
                                    }
                                } else {
                                    is_truncated = true;
                                }
                                // Past the cap we keep reading and simply discard, so the
                                // child can keep writing and finally exit. Stopping the read
                                // here used to block the child on a full pipe and turn a
                                // clean truncation into a bogus timeout.
                            }
                            Err(_) => { stdout_done = true; }
                        }
                    }
                    res = async {
                        if let Some(ref mut err) = stderr_handle {
                            err.read(&mut err_chunk).await
                        } else {
                            std::future::pending().await
                        }
                    }, if !stderr_done => {
                        match res {
                            Ok(0) => { stderr_done = true; }
                            Ok(n) => {
                                if stderr_buf.len() < cap_bytes {
                                    if stderr_buf.len() + n <= cap_bytes {
                                        stderr_buf.extend_from_slice(&err_chunk[..n]);
                                    } else {
                                        let remaining = cap_bytes.saturating_sub(stderr_buf.len());
                                        if remaining > 0 {
                                            stderr_buf.extend_from_slice(&err_chunk[..remaining]);
                                        }
                                        is_truncated = true;
                                    }
                                } else {
                                    is_truncated = true;
                                }
                            }
                            Err(_) => { stderr_done = true; }
                        }
                    }
                }
            }

            let status = child.wait().await?;
            Ok::<(i32, bool), anyhow::Error>((status.code().unwrap_or(-1), is_truncated))
        };

        let timed = tokio::select! {
            _ = cancel_token.cancelled() => Err(anyhow::anyhow!("cancelled")),
            result = timeout(Duration::from_secs(t_secs), read_future) => result.map_err(|e| anyhow::anyhow!(e)),
        };
        drop(process_group); // includes descendants even on normal exit
        match timed {
            Ok(Ok((exit_code, is_truncated))) => {
                let duration_ms = start.elapsed().as_millis() as u64;
                let mut stdout = String::from_utf8_lossy(&stdout_buf).to_string();
                let stderr = String::from_utf8_lossy(&stderr_buf).to_string();

                if is_truncated {
                    stdout.push_str(&format!(
                        "\n... [Output truncated: {}KB stream limit reached] ...\n",
                        cap_bytes / 1024
                    ));
                }

                Ok(BashResult {
                    exit_code,
                    stdout,
                    stderr,
                    is_timed_out: false,
                    is_truncated,
                    duration_ms,
                })
            }
            Ok(Err(e)) => Err(e),
            Err(e) => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                if e.to_string() == "cancelled" {
                    return Err(e);
                }
                let duration_ms = start.elapsed().as_millis() as u64;
                Ok(BashResult {
                    exit_code: -1,
                    stdout: String::from_utf8_lossy(&stdout_buf).to_string(),
                    stderr: format!(
                        "Command timed out after {} seconds. Process terminated.",
                        t_secs
                    ),
                    is_timed_out: true,
                    is_truncated: false,
                    duration_ms,
                })
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_managed_bash_echo() {
        let res = ManagedBash::execute(
            "echo 'hello openpi'",
            ".",
            Some(5),
            None,
            CancellationToken::new(),
        )
        .await
        .unwrap();
        assert_eq!(res.exit_code, 0);
        assert!(res.stdout.contains("hello openpi"));
        assert!(!res.is_timed_out);
    }

    #[tokio::test]
    async fn test_managed_bash_timeout() {
        let res = ManagedBash::execute("sleep 5", ".", Some(1), None, CancellationToken::new())
            .await
            .unwrap();
        assert!(res.is_timed_out);
        assert!(res.stderr.contains("Command timed out after 1 seconds"));
    }

    #[test]
    fn test_timeout_is_clamped_to_a_hard_upper_bound() {
        // The upper bound is the whole point of the timeout. A regression that
        // raises or removes it must fail here.
        assert_eq!(effective_timeout_secs(None), DEFAULT_TIMEOUT_SECS);
        assert_eq!(effective_timeout_secs(Some(0)), 1);
        assert_eq!(effective_timeout_secs(Some(45)), 45);
        assert_eq!(
            effective_timeout_secs(Some(MAX_TIMEOUT_SECS)),
            MAX_TIMEOUT_SECS
        );
        assert_eq!(effective_timeout_secs(Some(600_000)), MAX_TIMEOUT_SECS);
    }

    #[tokio::test]
    async fn test_managed_bash_output_cap_truncates() {
        // A command that emits far more than the cap must be truncated, not buffered
        // whole: unbounded buffering is how a single tool call balloons memory and
        // then the prompt context.
        let res = ManagedBash::execute(
            "yes AAAA | head -n 20000",
            ".",
            Some(5),
            Some(1024),
            CancellationToken::new(),
        )
        .await
        .unwrap();
        assert!(res.is_truncated, "expected truncation at the 1KB cap");
        assert!(res.stdout.contains("Output truncated"));
        // cap + the truncation marker, not the ~100KB the command produced
        assert!(
            res.stdout.len() < 4096,
            "stdout was not capped: {} bytes",
            res.stdout.len()
        );
    }
}

#[cfg(all(test, unix))]
mod cleanup_regressions {
    use super::*;
    #[tokio::test]
    async fn exact_cap_followed_by_more_output_reports_truncation() {
        for redirect in ["", " >&2"] {
            let command = format!("printf 12345678{redirect}; sleep .05; printf 9{redirect}");
            let result =
                ManagedBash::execute(&command, ".", Some(5), Some(8), CancellationToken::new())
                    .await
                    .unwrap();
            assert!(result.is_truncated, "silently discarded output: {redirect}");
            assert_eq!(result.exit_code, 0);
        }
    }
    #[tokio::test]
    async fn zero_output_cap_still_reports_discarded_output() {
        let result =
            ManagedBash::execute("printf x", ".", Some(5), Some(0), CancellationToken::new())
                .await
                .unwrap();
        assert!(result.is_truncated);
        assert_eq!(result.exit_code, 0);
    }
    #[tokio::test]
    async fn dropping_execution_future_kills_descendants() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("leaked");
        let result = timeout(
            Duration::from_millis(100),
            ManagedBash::execute(
                &format!("sleep .4; echo leaked > '{}'", file.display()),
                ".",
                Some(5),
                None,
                CancellationToken::new(),
            ),
        )
        .await;
        assert!(result.is_err());
        tokio::time::sleep(Duration::from_millis(600)).await;
        assert!(!file.exists());
    }
    #[tokio::test]
    async fn stderr_truncation_never_swallows_stdout() {
        let result = ManagedBash::execute(
            "printf abcdefghijklmnopqrstuvwxyz >&2; sleep .03; echo visible",
            ".",
            Some(5),
            Some(12),
            CancellationToken::new(),
        )
        .await
        .unwrap();
        assert!(result.is_truncated);
        assert!(result.stdout.contains("visible"));
        assert_eq!(result.stderr.len(), 12);
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn python_setsid_cannot_escape_on_normal_exit() {
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("setsid-marker");
        let command = format!(
            "python3 -c \"import os; os.setsid(); open('{}','w').write('leak')\" & child=$!; wait \"$child\"",
            marker.display()
        );
        let result = ManagedBash::execute(&command, ".", Some(5), None, CancellationToken::new())
            .await
            .unwrap();
        assert_ne!(result.exit_code, 0);
        assert!(
            !marker.exists(),
            "os.setsid unexpectedly escaped the filter"
        );
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn python_setsid_attempt_cannot_escape_timeout_cleanup() {
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("timeout-marker");
        let command = format!(
            "python3 -c \"import os,time; exec('try: os.setsid()\\nexcept OSError: pass'); time.sleep(2); open('{}','w').write('leak')\" & child=$!; wait \"$child\"",
            marker.display()
        );
        let result = ManagedBash::execute(&command, ".", Some(1), None, CancellationToken::new())
            .await
            .unwrap();
        assert!(result.is_timed_out);
        tokio::time::sleep(Duration::from_millis(1200)).await;
        assert!(!marker.exists(), "timed-out descendant survived cleanup");
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn python_cannot_move_background_child_to_new_process_group() {
        let result = ManagedBash::execute(
            "python3 -c \"import os; os.setpgid(0,0); print('escaped')\" & child=$!; wait \"$child\"",
            ".", Some(5), None, CancellationToken::new(),
        ).await.unwrap();
        assert_ne!(result.exit_code, 0);
        assert!(!result.stdout.contains("escaped"));
        assert!(result.stderr.contains("Operation not permitted"));
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn detached_child_attempt_cannot_survive_explicit_cancellation() {
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("cancel-marker");
        let ready = dir.path().join("ready");
        let command = format!(
            "python3 -c \"import os,time; exec('try: os.setsid()\\nexcept OSError: pass'); open('{}','w').write('ready'); time.sleep(.7); open('{}','w').write('leak')\" & child=$!; wait \"$child\"",
            ready.display(), marker.display()
        );
        let token = CancellationToken::new();
        let cancel = token.clone();
        let started = ready.clone();
        tokio::spawn(async move {
            for _ in 0..200 {
                if started.exists() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            cancel.cancel();
        });
        let result = ManagedBash::execute(&command, ".", Some(5), None, token).await;
        assert!(result.unwrap_err().to_string().contains("cancelled"));
        assert!(ready.exists(), "child never started");
        tokio::time::sleep(Duration::from_millis(900)).await;
        assert!(
            !marker.exists(),
            "cancelled descendant escaped its process group"
        );
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn ordinary_python_children_and_threads_remain_compatible() {
        let result = ManagedBash::execute(
            "python3 -c \"import subprocess,threading; t=threading.Thread(target=lambda: None); t.start(); t.join(); subprocess.run(['true'], check=True); print('compatible')\"",
            ".",
            Some(5),
            None,
            CancellationToken::new(),
        )
        .await
        .unwrap();
        assert_eq!(result.exit_code, 0);
        assert!(result.stdout.contains("compatible"));
    }
}

#[cfg(all(test, windows))]
mod windows_job_regressions {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn timeout_terminates_the_entire_job() {
        let result = ManagedBash::execute("sleep 30", ".", Some(1), None, CancellationToken::new())
            .await
            .unwrap();
        assert!(result.is_timed_out);
    }

    #[tokio::test]
    async fn cancellation_terminates_the_entire_job() {
        let token = CancellationToken::new();
        let cancel = token.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(100)).await;
            cancel.cancel();
        });
        let error = ManagedBash::execute("sleep 30", ".", Some(5), None, token)
            .await
            .unwrap_err();
        assert!(error.to_string().contains("cancelled"));
    }

    #[tokio::test]
    async fn cancellation_kills_a_grandchild_before_it_can_write() {
        let directory = tempfile::tempdir().unwrap();
        let marker = directory.path().join("grandchild-leak");
        let token = CancellationToken::new();
        let cancel = token.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(100)).await;
            cancel.cancel();
        });
        let command = "(sleep 1; echo leaked > grandchild-leak) & wait";
        let error = ManagedBash::execute(command, directory.path(), Some(5), None, token)
            .await
            .unwrap_err();
        assert!(error.to_string().contains("cancelled"));
        tokio::time::sleep(Duration::from_millis(1200)).await;
        assert!(
            !marker.exists(),
            "cancelled descendant survived Job Object cleanup"
        );
    }

    #[tokio::test]
    async fn dropping_execution_future_kills_descendants() {
        let directory = tempfile::tempdir().unwrap();
        let cwd = directory.path().to_owned();
        let handle = tokio::spawn(async move {
            ManagedBash::execute(
                "(sleep 1; echo leaked > dropped-leak) & wait",
                cwd,
                Some(5),
                None,
                CancellationToken::new(),
            )
            .await
        });
        tokio::time::sleep(Duration::from_millis(150)).await;
        handle.abort();
        let _ = handle.await;
        tokio::time::sleep(Duration::from_millis(1200)).await;
        assert!(!directory.path().join("dropped-leak").exists());
    }

    #[tokio::test]
    async fn oversized_command_fails_without_unbounded_stdin_write() {
        let command = format!("echo start; #{}", "x".repeat(128 * 1024));
        let result = tokio::time::timeout(
            Duration::from_secs(3),
            ManagedBash::execute(&command, ".", Some(1), None, CancellationToken::new()),
        )
        .await
        .expect("oversized command hung before the timeout fence");
        assert!(
            result.is_err(),
            "Windows command-line limit must fail before execution"
        );
    }
}
