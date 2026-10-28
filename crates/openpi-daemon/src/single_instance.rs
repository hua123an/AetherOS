//! One daemon per data directory, enforced by the kernel instead of by hope.
//!
//! D5 (`docs/backend-abstraction-gaps.md`): during a deploy two `openpi-daemon`
//! processes were observed alive at the same time, both holding
//! `~/.openpi/openpi.sock` in their fd table, only the newer one answering
//! `health`. It was not a socket steal — the app simply spawned a second daemon
//! while the first was still running, and nothing anywhere said a word. The old
//! process kept an engine, a SQLite connection and a live `pi --mode rpc` child
//! alive while serving an endpoint nobody could reach.
//!
//! The guard is an exclusive `flock` (via [`File::try_lock`], i.e. `flock` on
//! Unix and `LockFileEx` on Windows) taken **before** the database is opened and
//! before the socket is bound. Two properties matter:
//!
//! * The lock belongs to the open file description, so the kernel drops it when
//!   the process dies — clean exit, panic, even `SIGKILL`. There is no
//!   stale-lock bookkeeping here to get wrong, and a crash cannot leave a lock
//!   behind that blocks the next start.
//! * The lock file is never unlinked, on drop or anywhere else. Unlinking a lock
//!   file is the classic way to lose the guarantee: the next process creates a
//!   fresh inode at the same path, both lock "their" file and both run. The file
//!   is a handle, not a marker; its content is only the holder's pid, kept so a
//!   refused second instance can name who is in the way.
//!
//! The lock is keyed on the **database**, not on the socket or the directory:
//! two writers on one SQLite file is the dangerous half of the duplication, and
//! the isolation rules in `AGENTS.md` (copied DB + separate socket for the LAN
//! self-test, `env -i` smokes with their own `HOME`/`OPENPI_DIR`) all move the
//! database. Anything that moves the DB gets its own lock for free; anything
//! that shares the DB — including the app-spawned daemon and a hand-started one
//! carrying an explicit `OPENPI_SOCKET_PATH` for the *same* `~/.openpi`, which
//! is exactly the observed duplicate — collides and is refused.

use std::fmt;
use std::fs::{File, OpenOptions};
use std::io::{self, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Default database file name; the daemon's own default is `openpi.db`.
const DEFAULT_DB_NAME: &str = "openpi.db";
/// Lock file name used beside a default (`openpi.db`) database.
const LOCK_FILE_NAME: &str = "daemon.lock";
/// How long to wait for the holder to publish its pid (see [`read_holder_pid`]).
const PID_SETTLE_ATTEMPTS: usize = 25;
const PID_SETTLE_INTERVAL: Duration = Duration::from_millis(10);

/// Exclusive per-data-dir lock. Hold it for the whole process lifetime; dropping
/// it closes the fd and releases the lock.
#[derive(Debug)]
pub struct InstanceLock {
    path: PathBuf,
    pid: u32,
    /// Never read after construction on purpose: the fd *is* the lock, so it
    /// must stay open for as long as this value lives.
    _file: File,
}

impl InstanceLock {
    /// Take the single-instance lock that owns `db_path`.
    ///
    /// Call this before opening the database and before binding the socket: the
    /// whole point is that a duplicate cannot become a second writer or a second
    /// owner of an unreachable endpoint.
    pub fn acquire(db_path: &Path) -> Result<Self, LockError> {
        let path = lock_path(db_path);
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent).map_err(|source| LockError::Io {
                path: path.clone(),
                source,
            })?;
        }
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            // Truncating on open would erase the holder's pid before we ever
            // learn that the lock is taken — the whole diagnostic point.
            .truncate(false)
            .open(&path)
            .map_err(|source| LockError::Io {
                path: path.clone(),
                source,
            })?;

        match file.try_lock() {
            Ok(()) => {}
            Err(std::fs::TryLockError::WouldBlock) => {
                let holder_pid = read_holder_pid(&path);
                return Err(LockError::AlreadyRunning { path, holder_pid });
            }
            Err(std::fs::TryLockError::Error(source)) => {
                return Err(LockError::Io { path, source });
            }
        }

        let pid = std::process::id();
        record_pid(&file, pid).map_err(|source| LockError::Io {
            path: path.clone(),
            source,
        })?;
        Ok(Self {
            path,
            pid,
            _file: file,
        })
    }

    /// Path of the lock file this instance holds.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Pid recorded in the lock file (this process).
    pub fn pid(&self) -> u32 {
        self.pid
    }
}

/// Why the guard could not be taken.
#[derive(Debug)]
pub enum LockError {
    /// A live process holds the lock. Reported as an error, never retried: the
    /// caller must exit non-zero instead of running as a duplicate.
    AlreadyRunning {
        path: PathBuf,
        /// `None` when the holder has not published a pid (or the file is not
        /// readable). The pid is a diagnostic; the held lock is the truth.
        holder_pid: Option<u32>,
    },
    /// The lock file could not be created or locked for another reason
    /// (permissions, read-only dir, filesystem without locking support).
    Io { path: PathBuf, source: io::Error },
}

impl fmt::Display for LockError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            LockError::AlreadyRunning { path, holder_pid } => {
                let holder = match holder_pid {
                    Some(pid) => format!("pid {pid}"),
                    None => "a process that did not record its pid".to_string(),
                };
                write!(
                    f,
                    "another openpi-daemon ({holder}) already holds {} — refusing to run as a \
                     second instance on this data directory; a duplicate serves an endpoint \
                     nobody can reach and becomes a second SQLite writer. Stop the running \
                     daemon first (scripts/install-daemon.sh does that).",
                    path.display()
                )
            }
            LockError::Io { path, source } => write!(
                f,
                "cannot take the single-instance lock {}: {source}",
                path.display()
            ),
        }
    }
}

impl std::error::Error for LockError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            LockError::Io { source, .. } => Some(source),
            LockError::AlreadyRunning { .. } => None,
        }
    }
}

/// Lock file guarding `db_path`.
///
/// A default database (`…/openpi.db`) gets `…/daemon.lock` next to it, so the
/// usual state dir holds `~/.openpi/daemon.lock`. Any other database path gets
/// `<name>.lock` beside it, which is what keeps copied-DB runs (`OPENPI_DB_PATH`
/// in a scratch dir) independent of the daemon serving `~/.openpi`.
pub fn lock_path(db_path: &Path) -> PathBuf {
    let file_name = db_path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    if file_name.is_empty() {
        // Degenerate (a directory-like path): keep it inside that directory
        // rather than inventing a sibling name.
        return db_path.join(LOCK_FILE_NAME);
    }
    if file_name == DEFAULT_DB_NAME {
        db_path.with_file_name(LOCK_FILE_NAME)
    } else {
        db_path.with_file_name(format!("{file_name}.lock"))
    }
}

/// Publish our pid so a later instance can name the holder.
fn record_pid(file: &File, pid: u32) -> io::Result<()> {
    let mut file = file;
    file.set_len(0)?;
    file.seek(SeekFrom::Start(0))?;
    writeln!(file, "{pid}")?;
    file.flush()
}

fn read_pid_once(path: &Path) -> Option<u32> {
    std::fs::read_to_string(path).ok()?.trim().parse().ok()
}

/// Read the holder's pid, tolerating the write ordering.
///
/// The winner writes its pid *after* taking the lock, so a loser that arrives in
/// the microseconds between those two steps would read the previous holder's pid
/// (or nothing). Requiring two identical reads one interval apart makes that
/// window unobservable, and falling back to the last readable value keeps the
/// message useful when the holder is a foreign process that never writes one.
fn read_holder_pid(path: &Path) -> Option<u32> {
    let mut previous = None;
    let mut latest = None;
    for _ in 0..PID_SETTLE_ATTEMPTS {
        std::thread::sleep(PID_SETTLE_INTERVAL);
        let current = read_pid_once(path);
        if current.is_some() && current == previous {
            return current;
        }
        if current.is_some() {
            latest = current;
        }
        previous = current;
    }
    latest
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "openpi-lock-{label}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn the_default_database_gets_a_daemon_lock_beside_it() {
        let dir = PathBuf::from("/state");
        assert_eq!(lock_path(&dir.join("openpi.db")), dir.join("daemon.lock"));
    }

    #[test]
    fn an_overridden_database_gets_its_own_lock_file() {
        let dir = PathBuf::from("/state");
        assert_eq!(lock_path(&dir.join("copy.db")), dir.join("copy.db.lock"));
    }

    #[test]
    fn a_second_lock_on_the_same_database_is_refused_with_the_holder_pid() {
        let db = temp_dir("same").join("openpi.db");
        let first = InstanceLock::acquire(&db).expect("first instance must start");
        assert_eq!(first.pid(), std::process::id());
        assert_eq!(first.path(), db.with_file_name("daemon.lock"));

        let err = InstanceLock::acquire(&db).expect_err("second instance must be refused");
        match &err {
            LockError::AlreadyRunning { holder_pid, path } => {
                assert_eq!(*holder_pid, Some(std::process::id()));
                assert_eq!(path, &db.with_file_name("daemon.lock"));
            }
            other => panic!("expected AlreadyRunning, got {other:?}"),
        }
        let message = err.to_string();
        assert!(
            message.contains(&format!("pid {}", std::process::id())),
            "message must name the holder: {message}"
        );
        assert!(
            message.contains("refusing to run as a second instance"),
            "message must say what happened: {message}"
        );
    }

    #[test]
    fn different_data_dirs_do_not_collide() {
        // The isolated-smoke case: separate OPENPI_DIR / OPENPI_DB_PATH, several
        // daemons alive at once, all of them legitimate.
        let a = InstanceLock::acquire(&temp_dir("iso-a").join("openpi.db")).expect("first dir");
        let b = InstanceLock::acquire(&temp_dir("iso-b").join("openpi.db")).expect("second dir");
        assert_ne!(a.path(), b.path());
    }

    #[test]
    fn a_copied_database_gets_a_lock_of_its_own() {
        // LAN self-test shape from AGENTS.md: the real ~/.openpi daemon running, a
        // second daemon on a DB copy with its own socket. The copy must not fight
        // over ~/.openpi/daemon.lock.
        let live = InstanceLock::acquire(&temp_dir("live").join("openpi.db")).expect("live db");
        let copy = InstanceLock::acquire(&temp_dir("copy").join("trial.db")).expect("copied db");
        assert_ne!(live.path(), copy.path());
        assert!(copy.path().to_string_lossy().ends_with("trial.db.lock"));
    }
}
