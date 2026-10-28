//! The disk sidecar behind parked follow-ups (gap D4c).
//!
//! D4 gave the daemon a bounded in-memory queue for 追问 that arrive while a
//! turn is running, and answered `{"status":"queued","position":N}` for them.
//! The queue lived only in `HashMap<String, FollowUpQueue>`, so a daemon restart
//! inside that window (deploy, crash, `install-daemon.sh`) deleted a message the
//! RPC had already acknowledged.
//!
//! This module owns the other half: a JSON sidecar that mirrors the in-memory
//! queues. Three rules decide its shape:
//!
//! * **Parked means on disk.** The write happens at enqueue time, before the RPC
//!   answers "queued".
//! * **Deleted at hand-off, not at settle.** The entry disappears when the turn
//!   is handed to the engine (`drain_follow_up`), because a crash in the middle
//!   of a turn must not re-run a turn the engine already started. A sidecar that
//!   outlived the hand-off would make recovery a duplicate-send machine.
//! * **A bad file never stops the daemon.** Malformed or unknown-version JSON is
//!   logged and renamed aside; the daemon starts anyway. Base64 is never
//!   truncated — an image too large to persist degrades that entry to text-only.
//!
//! The file lives next to the database, which is how the daemon already scopes
//! itself: `OPENPI_DB_PATH` wins, otherwise `OPENPI_DIR`/`~/.openpi`. That is the
//! same rule as `single_instance::lock_path`, so the isolated smokes (several
//! daemons, separate dirs) cannot see each other's parked turns.

use openpi_engine::backend::TurnImage;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

use crate::follow_up_queue::{FollowUpQueue, QueuedTurn, MAX_PENDING_FOLLOW_UPS};

/// Sidecar file name, created beside the database.
pub const STORE_FILE_NAME: &str = "follow-ups.json";

/// Schema version. A file with any other version is quarantined, not guessed at:
/// a future daemon may have changed what a field means, and silently reading it
/// would start turns nobody queued.
pub const STORE_VERSION: u32 = 1;

/// Hard cap on parked entries across all sessions (8 per session times a few
/// busy sessions). Bounds the file even if sessions are never settled.
pub const MAX_PERSISTED_ENTRIES: usize = 64;

/// Largest single base64 payload that may be persisted, per image.
///
/// Above it the entry is kept, but text-only: rewriting or slicing base64 would
/// corrupt the image, and a dropped image is visible (a `warn!`) whereas a
/// corrupted one would fail at the provider much later.
pub const MAX_PERSISTED_IMAGE_BYTES: usize = 1024 * 1024;

/// Total file budget. Oldest entries are evicted past this, so an endless stream
/// of huge prompts cannot grow the sidecar without bound.
pub const MAX_STORE_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredImage {
    media_type: String,
    data_base64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredEntry {
    /// Monotonic ticket: the only ordering that survives a restart, because the
    /// per-session queues are rebuilt from scratch.
    seq: u64,
    session_id: String,
    message: String,
    #[serde(default)]
    images: Vec<StoredImage>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredFile {
    version: u32,
    #[serde(default)]
    next_seq: u64,
    #[serde(default)]
    entries: Vec<StoredEntry>,
}

impl StoredFile {
    fn fresh() -> Self {
        Self {
            version: STORE_VERSION,
            next_seq: 1,
            entries: Vec::new(),
        }
    }
}

/// What a restore found on disk, described in the same order the turns were
/// parked.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct RestoredFollowUps {
    /// Session ids that now have turns waiting, in first-parked order. Draining
    /// in this order is what keeps recovery faithful to what the user sent.
    pub sessions: Vec<String>,
    pub total: usize,
}

impl RestoredFollowUps {
    pub fn is_empty(&self) -> bool {
        self.total == 0
    }
}

/// The sidecar mirror of the in-memory follow-up queues.
#[derive(Debug, Clone)]
pub struct FollowUpStore {
    path: PathBuf,
}


impl FollowUpStore {
    /// Store resolved from the daemon's own environment.
    pub fn from_env() -> Self {
        Self::at(default_path())
    }

    /// Store at an explicit path (tests, and any caller that already resolved
    /// the state dir).
    pub fn at(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Mirrors a turn that is about to park in memory.
    ///
    /// Returns the ticket to keep on the queued turn; `None` means "not
    /// persisted" (the turn is still queued in memory, but a restart would lose
    /// it) and is always accompanied by a `warn!`/`error!`.
    pub fn park(&self, session_id: &str, turn: &QueuedTurn) -> Option<u64> {
        let mut file = match self.read_file() {
            Ok(Some(file)) => file,
            Ok(None) => StoredFile::fresh(),
            // A transient read failure must not clobber whatever is on disk.
            Err(error) => {
                tracing::error!(
                    "cannot read parked follow-ups at {}: {}; a follow-up for {} stays in memory only",
                    self.path.display(),
                    error,
                    session_id
                );
                return None;
            }
        };

        let images = self.persistable_images(session_id, turn);
        let seq = file.next_seq.max(1);
        file.next_seq = seq + 1;
        file.entries.push(StoredEntry {
            seq,
            session_id: session_id.to_string(),
            message: turn.message.clone(),
            images,
        });
        file.entries.sort_by_key(|entry| entry.seq);

        while file.entries.len() > MAX_PERSISTED_ENTRIES {
            let evicted = file.entries.remove(0);
            tracing::warn!(
                "follow-up sidecar {} is full ({} entries); dropped the oldest parked follow-up for session {}",
                self.path.display(),
                MAX_PERSISTED_ENTRIES,
                evicted.session_id
            );
        }

        if self.write_bounded(&mut file) {
            Some(seq)
        } else {
            None
        }
    }

    /// Deletes exactly the entry a turn came from.
    ///
    /// Called at hand-off — right before the engine is asked to run the turn —
    /// so a crash mid-turn cannot resurrect it. Losing the *file* write here is
    /// only a durability gap, never a duplicate run.
    pub fn forget_turn(&self, turn: &QueuedTurn) {
        if let Some(seq) = turn.parked_id {
            self.forget(seq);
        }
    }

    /// Removes one parked entry by ticket.
    pub fn forget(&self, seq: u64) {
        let mut file = match self.read_file() {
            Ok(Some(file)) => file,
            Ok(None) => return,
            Err(error) => {
                tracing::error!(
                    "cannot read parked follow-ups at {} while removing entry {}: {}",
                    self.path.display(),
                    seq,
                    error
                );
                return;
            }
        };
        let before = file.entries.len();
        file.entries.retain(|entry| entry.seq != seq);
        if file.entries.len() == before {
            return;
        }
        if !self.write_bounded(&mut file) {
            tracing::warn!(
                "could not remove handed-off follow-up {} from {}; it may be replayed once after a restart, and the engine will refuse the overlap",
                seq,
                self.path.display()
            );
        }
    }


    /// Drops every parked entry of one session. An abort means "stop", so the
    /// queue for that session must not come back after a restart either.
    pub fn forget_session(&self, session_id: &str) -> usize {
        let mut file = match self.read_file() {
            Ok(Some(file)) => file,
            Ok(None) => return 0,
            Err(error) => {
                tracing::error!(
                    "cannot read parked follow-ups at {} while dropping session {}: {}",
                    self.path.display(),
                    session_id,
                    error
                );
                return 0;
            }
        };
        let before = file.entries.len();
        file.entries.retain(|entry| entry.session_id != session_id);
        let dropped = before - file.entries.len();
        if dropped > 0 {
            let _ = self.write_bounded(&mut file);
        }
        dropped
    }

    /// Reads what a previous process left parked, oldest first.
    ///
    /// Never fails: a file that cannot be understood is logged with `error!` and
    /// renamed aside, because a corrupt sidecar must not keep the daemon down.
    pub fn recover(&self) -> Vec<(String, QueuedTurn)> {
        let file = match self.read_file() {
            Ok(Some(file)) => file,
            Ok(None) => return Vec::new(),
            Err(error) => {
                tracing::error!(
                    "cannot read parked follow-ups at {}: {}; continuing without them",
                    self.path.display(),
                    error
                );
                return Vec::new();
            }
        };
        let mut entries = file.entries;
        entries.sort_by_key(|entry| entry.seq);
        entries
            .into_iter()
            .filter(|entry| !entry.session_id.is_empty())
            .map(|entry| {
                let turn = QueuedTurn {
                    message: entry.message,
                    images: entry
                        .images
                        .into_iter()
                        .map(|image| TurnImage {
                            media_type: image.media_type,
                            data_base64: image.data_base64,
                        })
                        .collect(),
                    parked_id: Some(entry.seq),
                };
                (entry.session_id, turn)
            })
            .collect()
    }

    /// Rebuilds the in-memory queues from disk — the startup half of D4c.
    ///
    /// `queues` is the supervisor's own map after a restart, which is empty, so
    /// this is literally "make the in-memory state look like the disk again".
    /// Entries land in ticket order, so each session's queue is in the order the
    /// user sent its 追问.
    pub fn restore_into(&self, queues: &mut HashMap<String, FollowUpQueue>) -> RestoredFollowUps {
        let mut restored = RestoredFollowUps::default();
        for (session_id, turn) in self.recover() {
            let queue = queues.entry(session_id.clone()).or_default();
            if queue.len() >= MAX_PENDING_FOLLOW_UPS {
                tracing::warn!(
                    "session {} already has {} recovered follow-up(s); dropping a parked one rather than exceeding the in-memory bound",
                    session_id,
                    MAX_PENDING_FOLLOW_UPS
                );
                // Keep the file honest with memory: otherwise this entry would be
                // dropped again on every start and sit there forever.
                if let Some(seq) = turn.parked_id {
                    self.forget(seq);
                }
                continue;
            }
            if !restored.sessions.contains(&session_id) {
                restored.sessions.push(session_id);
            }
            queue.enqueue(turn);
            restored.total += 1;
        }
        restored
    }

    /// Number of entries currently on disk (tests and diagnostics).
    pub fn pending_count(&self) -> usize {
        match self.read_file() {
            Ok(Some(file)) => file.entries.len(),
            _ => 0,
        }
    }

    /// Keeps the images the sidecar can carry honestly.
    fn persistable_images(&self, session_id: &str, turn: &QueuedTurn) -> Vec<StoredImage> {
        if turn.images.is_empty() {
            return Vec::new();
        }
        let oversized = turn
            .images
            .iter()
            .any(|image| image.data_base64.len() > MAX_PERSISTED_IMAGE_BYTES);
        if oversized {
            tracing::warn!(
                "parked follow-up for session {} has an image larger than {} bytes; persisting it text-only (base64 is never truncated)",
                session_id,
                MAX_PERSISTED_IMAGE_BYTES
            );
            return Vec::new();
        }
        turn.images
            .iter()
            .map(|image| StoredImage {
                media_type: image.media_type.clone(),
                data_base64: image.data_base64.clone(),
            })
            .collect()
    }


    /// `Ok(None)` for "no file yet"; `Err` only for real IO trouble. A file that
    /// exists but does not parse is quarantined here and reported as "nothing to
    /// recover", so no caller has to special-case corruption.
    fn read_file(&self) -> std::io::Result<Option<StoredFile>> {
        let bytes = match std::fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };
        match serde_json::from_slice::<StoredFile>(&bytes) {
            Ok(file) if file.version == STORE_VERSION => Ok(Some(file)),
            Ok(file) => {
                self.quarantine(&format!(
                    "unknown sidecar version {} (this daemon speaks {})",
                    file.version, STORE_VERSION
                ));
                Ok(None)
            }
            Err(error) => {
                self.quarantine(&format!("malformed JSON: {error}"));
                Ok(None)
            }
        }
    }

    /// Moves an unreadable sidecar aside so it cannot poison the next start.
    fn quarantine(&self, reason: &str) {
        let name = self
            .path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| STORE_FILE_NAME.to_string());
        let aside = self.path.with_file_name(format!(
            "{}.corrupt-{}",
            name,
            uuid::Uuid::new_v4().simple()
        ));
        match std::fs::rename(&self.path, &aside) {
            Ok(()) => tracing::error!(
                "parked follow-up sidecar {} is unusable ({}); moved it to {} and continuing empty",
                self.path.display(),
                reason,
                aside.display()
            ),
            Err(rename_error) => {
                // Renaming is the polite option; the daemon still has to start.
                match std::fs::remove_file(&self.path) {
                    Ok(()) => tracing::error!(
                        "parked follow-up sidecar {} is unusable ({}); dropped it ({} on rename)",
                        self.path.display(),
                        reason,
                        rename_error
                    ),
                    Err(remove_error) => tracing::error!(
                        "parked follow-up sidecar {} is unusable ({}); could not move it aside ({}) or drop it ({})",
                        self.path.display(),
                        reason,
                        rename_error,
                        remove_error
                    ),
                }
            }
        }
    }


    /// Serializes and writes, evicting the oldest entries until the file fits.
    fn write_bounded(&self, file: &mut StoredFile) -> bool {
        loop {
            let bytes = match serde_json::to_vec(file) {
                Ok(bytes) => bytes,
                Err(error) => {
                    tracing::error!(
                        "cannot serialize parked follow-ups for {}: {}",
                        self.path.display(),
                        error
                    );
                    return false;
                }
            };
            if bytes.len() as u64 <= MAX_STORE_BYTES || file.entries.len() <= 1 {
                return self.write_atomic(&bytes);
            }
            let evicted = file.entries.remove(0);
            tracing::warn!(
                "parked follow-ups at {} exceed {} bytes; dropped the oldest entry (session {})",
                self.path.display(),
                MAX_STORE_BYTES,
                evicted.session_id
            );
        }
    }

    /// Write-then-rename so a crash mid-write leaves the previous file intact.
    fn write_atomic(&self, bytes: &[u8]) -> bool {
        let Some(parent) = self.path.parent() else {
            tracing::error!(
                "parked follow-up sidecar {} has no parent directory",
                self.path.display()
            );
            return false;
        };
        if let Err(error) = std::fs::create_dir_all(parent) {
            tracing::error!(
                "cannot create data dir {} for parked follow-ups: {}",
                parent.display(),
                error
            );
            return false;
        }
        let name = self
            .path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| STORE_FILE_NAME.to_string());
        let tmp = self.path.with_file_name(format!("{name}.tmp"));
        if let Err(error) = std::fs::write(&tmp, bytes) {
            tracing::error!(
                "cannot write parked follow-ups to {}: {}",
                tmp.display(),
                error
            );
            return false;
        }
        if let Err(error) = std::fs::rename(&tmp, &self.path) {
            tracing::error!(
                "cannot move {} into place as {}: {}",
                tmp.display(),
                self.path.display(),
                error
            );
            let _ = std::fs::remove_file(&tmp);
            return false;
        }
        true
    }
}

/// Where the sidecar lives.
///
/// Same resolution the daemon uses for its database (`OPENPI_DB_PATH`, else
/// `OPENPI_DIR`/`~/.openpi/openpi.db`), and the file sits beside that database —
/// the rule `single_instance::lock_path` already follows. Two daemons with
/// different dirs therefore keep two independent files, and a daemon pointed at
/// a *copy* of the database cannot replay the live one's 追问.
pub fn default_path() -> PathBuf {
    let db_path = match std::env::var("OPENPI_DB_PATH") {
        Ok(path) if !path.trim().is_empty() => PathBuf::from(path),
        _ => crate::supervisor::openpi_dir().join("openpi.db"),
    };
    sidecar_for(&db_path)
}

/// `<db dir>/follow-ups.json`.
pub fn sidecar_for(db_path: &Path) -> PathBuf {
    db_path.with_file_name(STORE_FILE_NAME)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "openpi-follow-ups-{label}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn store_in(dir: &Path) -> FollowUpStore {
        FollowUpStore::at(dir.join(STORE_FILE_NAME))
    }

    fn turn(text: &str) -> QueuedTurn {
        QueuedTurn::new(text, Vec::new())
    }

    /// The state a fresh daemon process has: empty in-memory queues.
    fn empty_queues() -> HashMap<String, FollowUpQueue> {
        HashMap::new()
    }

    fn messages(queue: &mut FollowUpQueue) -> Vec<String> {
        let mut out = Vec::new();
        while let Some(turn) = queue.pop_front() {
            out.push(turn.message);
        }
        out
    }

    #[test]
    fn two_parked_follow_ups_survive_a_supervisor_rebuild_in_order() {
        let dir = temp_dir("restart");
        // First daemon: a turn is running, two 追问 arrive and are parked.
        {
            let store = store_in(&dir);
            let mut queues = empty_queues();
            for text in ["first", "second"] {
                let queued = turn(text);
                let parked_id = store.park("s1", &queued).expect("persisted at enqueue");
                let mut persisted = queued.clone();
                persisted.parked_id = Some(parked_id);
                let queue = queues.entry("s1".to_string()).or_default();
                queue.enqueue(persisted);
            }
            // Both are really on disk, not just in the map.
            assert_eq!(store.pending_count(), 2);
        }

        // The daemon dies here. A new process has an empty queue map and the same
        // data dir.
        let restarted = store_in(&dir);
        let mut queues = empty_queues();
        let restored = restarted.restore_into(&mut queues);
        assert_eq!(restored.total, 2, "both parked follow-ups must come back");
        assert_eq!(restored.sessions, vec!["s1".to_string()]);
        assert_eq!(
            messages(queues.get_mut("s1").expect("recovered queue")),
            vec!["first".to_string(), "second".to_string()],
            "recovery must preserve the order the user typed them"
        );
    }

    #[test]
    fn a_handed_off_follow_up_is_gone_after_a_restart() {
        let dir = temp_dir("handoff");
        let store = store_in(&dir);
        let mut queues = empty_queues();
        for text in ["already running", "still waiting"] {
            let queued = turn(text);
            let parked_id = store.park("s1", &queued).expect("persisted at enqueue");
            let mut persisted = queued.clone();
            persisted.parked_id = Some(parked_id);
            queues
                .entry("s1".to_string())
                .or_default()
                .enqueue(persisted);
        }

        // What `drain_follow_up` does: take the head, then delete that entry at
        // hand-off — before the engine is asked to run it, so a crash mid-turn
        // cannot re-run a turn that already started.
        let handed_off = queues
            .get_mut("s1")
            .expect("queue")
            .pop_front()
            .expect("head turn");
        store.forget_turn(&handed_off);
        assert_eq!(handed_off.message, "already running");
        assert_eq!(store.pending_count(), 1, "hand-off deletes exactly one entry");

        // Crash right after the hand-off: the turn must not come back.
        let restarted = store_in(&dir);
        let mut rebuilt = empty_queues();
        let restored = restarted.restore_into(&mut rebuilt);
        assert_eq!(restored.total, 1);
        assert_eq!(
            messages(rebuilt.get_mut("s1").expect("recovered queue")),
            vec!["still waiting".to_string()],
            "the handed-off turn must not be started twice"
        );
    }

    #[test]
    fn a_corrupt_sidecar_still_lets_the_daemon_start() {
        // Malformed JSON: what a truncated write or a full disk leaves behind.
        let dir = temp_dir("corrupt");
        let store = store_in(&dir);
        std::fs::write(store.path(), b"{\"version\": 1, \"entries\": [{\"seq\"")
            .expect("seed corrupt sidecar");

        let mut queues = empty_queues();
        let restored = store.restore_into(&mut queues);
        assert!(restored.is_empty(), "corruption must not look like a queue");
        assert!(queues.is_empty());
        assert!(
            !store.path().exists(),
            "the unusable file must be moved aside, not retried forever"
        );
        let quarantined = std::fs::read_dir(&dir)
            .expect("list dir")
            .flatten()
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .contains(".corrupt-")
            })
            .count();
        assert_eq!(quarantined, 1, "the corrupt file is kept for inspection");

        // The daemon keeps working: parking and recovery still function.
        assert!(store.park("s1", &turn("after the wreck")).is_some());
        let mut queues = empty_queues();
        assert_eq!(store.restore_into(&mut queues).total, 1);

        // An unknown version is refused the same way (a newer daemon may have
        // changed what the fields mean, so guessing would start phantom turns).
        let other = store_in(&temp_dir("unknown-version"));
        std::fs::write(other.path(), br#"{"version": 99, "next_seq": 1, "entries": []}"#)
            .expect("seed future sidecar");
        let mut queues = empty_queues();
        assert!(other.restore_into(&mut queues).is_empty());
        assert!(!other.path().exists());
    }

    #[test]
    fn different_data_dirs_keep_separate_sidecars() {
        // The isolated-smoke case: several daemons, different OPENPI_DIR /
        // OPENPI_DB_PATH, none of them may see another's parked 追问.
        let a = store_in(&temp_dir("iso-a"));
        let b = store_in(&temp_dir("iso-b"));
        assert_ne!(a.path(), b.path());
        assert_ne!(
            sidecar_for(Path::new("/state-a/openpi.db")),
            sidecar_for(Path::new("/state-b/trial.db"))
        );

        assert!(a.park("s1", &turn("only for a")).is_some());
        let mut queues = empty_queues();
        assert!(b.restore_into(&mut queues).is_empty(), "b must not see a's file");
        assert!(queues.is_empty());
        assert_eq!(a.pending_count(), 1);
        assert_eq!(b.pending_count(), 0);
    }

    #[test]
    fn an_image_too_large_to_persist_degrades_to_text_instead_of_truncating() {
        let dir = temp_dir("big-image");
        let store = store_in(&dir);
        let oversized = QueuedTurn::new(
            "what is this?",
            vec![TurnImage {
                media_type: "image/png".to_string(),
                data_base64: "A".repeat(MAX_PERSISTED_IMAGE_BYTES + 1),
            }],
        );
        store.park("s1", &oversized).expect("entry still persists");

        let mut queues = empty_queues();
        assert_eq!(store.restore_into(&mut queues).total, 1);
        let recovered = queues
            .get_mut("s1")
            .expect("queue")
            .pop_front()
            .expect("recovered turn");
        assert_eq!(recovered.message, "what is this?", "the text is never lost");
        assert!(
            recovered.images.is_empty(),
            "an oversized image is dropped whole, never truncated"
        );
    }
}

