//! D5 regression: one daemon per data directory, and a refused duplicate that
//! says who is in the way.
//!
//! Observed during a deploy: two `openpi-daemon` processes alive at once, both
//! with `~/.openpi/openpi.sock` in their fd table, only the newer one answering
//! `health`. The old one kept an engine, a SQLite connection and a live
//! `pi --mode rpc` child while serving an endpoint nobody could reach, and
//! nothing in the logs said a word. These tests drive the real binary: a second
//! instance must exit non-zero and name the holder's pid, while instances on
//! different data dirs (the isolated smokes) must keep starting side by side.

use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
mod common;

fn daemon_path() -> std::path::PathBuf {
    // Some workspace check/clippy invocations do not provide Cargo's binary
    // environment variable. The validation pipeline builds the daemon first;
    // its executable is beside the integration-test `deps` directory.
    option_env!("CARGO_BIN_EXE_openpi-daemon")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| {
            std::env::current_exe()
                .expect("integration test executable")
                .parent()
                .and_then(std::path::Path::parent)
                .expect("Cargo target profile directory")
                .join(format!("openpi-daemon{}", std::env::consts::EXE_SUFFIX))
        })
}

/// Keep the name short: the socket lives inside this directory and macOS caps a
/// unix socket path at SUN_LEN (104 bytes), which a full uuid name blows past.
fn state_dir(label: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "opi-{label}-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("create state dir");
    dir
}

fn command(dir: &std::path::Path, sock: &str) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new(daemon_path());
    cmd.env("OPENPI_DIR", dir)
        .env("OPENPI_SOCKET_PATH", sock)
        .env("OPENPI_DB_PATH", dir.join("openpi.db"))
        .env("RUST_LOG", "error")
        .stdin(Stdio::null())
        .kill_on_drop(true);
    cmd
}

async fn health_pid(stream: &mut openpi_transport::LocalStream) -> u32 {
    stream
        .write_all(b"{\"type\":\"health\",\"id\":\"health\"}\n")
        .await
        .expect("send health");
    let mut buf = Vec::new();
    let mut byte = [0u8; 1];
    loop {
        let read = stream.read(&mut byte).await.expect("read health reply");
        assert_ne!(read, 0, "daemon closed the connection before replying");
        if byte[0] == b'\n' {
            break;
        }
        buf.push(byte[0]);
    }
    let reply: serde_json::Value = serde_json::from_slice(&buf).expect("health reply is json");
    reply["data"]["pid"]
        .as_u64()
        .expect("health reply carries data.pid") as u32
}

async fn shutdown(child: &mut tokio::process::Child, sock: &str) {
    if let Ok(mut stream) = openpi_transport::LocalStream::connect(sock).await {
        let _ = stream.write_all(b"{\"type\":\"shutdown\",\"id\":\"t\"}\n").await;
        let _ = stream.flush().await;
    }
    let _ = tokio::time::timeout(Duration::from_secs(10), child.wait()).await;
    let _ = child.start_kill();
}

#[tokio::test]
async fn a_second_daemon_on_the_same_data_dir_exits_and_names_the_holder_pid() {
    let dir = state_dir("dup");
    let sock = common::endpoint("dup");

    let mut first = command(&dir, &sock)
        // Inherited so a startup failure explains itself instead of surfacing as
        // a bare timeout.
        .stdout(Stdio::null())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("spawn first daemon");
    // Connecting proves the first instance took the lock, opened the database and
    // bound the socket — the three things the duplicate must not do twice.
    let mut stream = common::connect(&sock).await;
    let first_pid = health_pid(&mut stream).await;
    assert_eq!(Some(first_pid), first.id(), "health pid must be the child");
    assert!(
        dir.join("daemon.lock").is_file(),
        "the single-instance lock file must live beside the database"
    );

    let duplicate = command(&dir, &sock)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn duplicate daemon");
    let out = tokio::time::timeout(Duration::from_secs(20), duplicate.wait_with_output())
        .await
        .expect("a duplicate must exit, not linger as a second instance")
        .expect("wait for the duplicate");
    let said = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );

    assert!(
        !out.status.success(),
        "duplicate must exit non-zero, exited with {}: {said}",
        out.status
    );
    assert_eq!(out.status.code(), Some(1), "exit code: {said}");
    assert!(
        said.contains(&format!("pid {first_pid}")),
        "the refusal must name the holder {first_pid}: {said}"
    );
    assert!(
        said.contains("refusing to run as a second instance"),
        "the refusal must say what happened: {said}"
    );
    assert!(
        said.contains("daemon.lock"),
        "the refusal must name the lock file: {said}"
    );

    // The duplicate must not have stolen the endpoint: the first daemon is still
    // the one answering on that socket path.
    let mut stream = common::connect(&sock).await;
    assert_eq!(
        health_pid(&mut stream).await,
        first_pid,
        "the duplicate must not take over the socket"
    );

    shutdown(&mut first, &sock).await;
}

#[tokio::test]
async fn daemons_on_different_data_dirs_both_serve() {
    // The isolated-smoke case from AGENTS.md: `env -i HOME=… OPENPI_DIR=…` with
    // its own DB and socket. Several of those may run at once, and the guard must
    // not get in their way.
    let dir_a = state_dir("iso-a");
    let dir_b = state_dir("iso-b");
    let sock_a = common::endpoint("iso-a");
    let sock_b = common::endpoint("iso-b");

    let mut a = command(&dir_a, &sock_a)
        .stdout(Stdio::null())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("spawn daemon A");
    let mut b = command(&dir_b, &sock_b)
        .stdout(Stdio::null())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("spawn daemon B");

    let mut stream_a = common::connect(&sock_a).await;
    let pid_a = health_pid(&mut stream_a).await;
    let mut stream_b = common::connect(&sock_b).await;
    let pid_b = health_pid(&mut stream_b).await;

    assert_eq!(Some(pid_a), a.id());
    assert_eq!(Some(pid_b), b.id());
    assert_ne!(pid_a, pid_b, "two isolated instances, two processes");
    assert!(dir_a.join("daemon.lock").is_file());
    assert!(dir_b.join("daemon.lock").is_file());

    shutdown(&mut a, &sock_a).await;
    shutdown(&mut b, &sock_b).await;
}

#[tokio::test]
async fn a_killed_daemon_leaves_no_held_lock_behind() {
    // The lock is an fd, not a marker: `kill -9` (what the deploy does to a
    // wedged daemon) must release it, or the next start would be locked out
    // forever by a dead process. The file itself stays, which is harmless — its
    // content is only a hint.
    let dir = state_dir("kill");
    let sock = common::endpoint("kill");
    let db = dir.join("openpi.db");

    let mut first = command(&dir, &sock)
        .stdout(Stdio::null())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("spawn first daemon");
    let mut stream = common::connect(&sock).await;
    let first_pid = health_pid(&mut stream).await;
    drop(stream);

    first.start_kill().expect("SIGKILL the first daemon");
    let status = tokio::time::timeout(Duration::from_secs(10), first.wait())
        .await
        .expect("killed daemon must be reaped")
        .expect("wait for the killed daemon");
    assert!(!status.success(), "expected a kill, got {status}");
    assert!(dir.join("daemon.lock").is_file(), "the lock file remains");
    {
        // Take and immediately release it: proof the kernel dropped the dead
        // holder's lock (and that the stale file does not block anyone). Keeping
        // this guard alive would block the replacement daemon below.
        let probe = openpi_daemon::single_instance::InstanceLock::acquire(&db)
            .expect("a dead holder must not keep the lock");
        assert_eq!(probe.path(), dir.join("daemon.lock"));
    }

    let mut second = command(&dir, &sock)
        .stdout(Stdio::null())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("spawn replacement daemon");
    let mut stream = common::connect(&sock).await;
    let second_pid = health_pid(&mut stream).await;
    assert_eq!(Some(second_pid), second.id());
    assert_ne!(second_pid, first_pid);

    shutdown(&mut second, &sock).await;
}
