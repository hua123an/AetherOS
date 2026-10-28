//! The queue behind the daemon's `follow_up` RPC command (gap D4).
//!
//! The desktop sends `{"type":"follow_up","message":…,"images":…}`
//! (`apps/desktop/src-tauri/src/ipc_handlers.rs`, `follow_up_conversation`) for
//! every 追问, but the supervisor's dispatch had no `"follow_up"` arm: the frame
//! fell through to `_ => Ok(json!(true))`, so the desktop reported success while
//! the message was thrown away. That is the D1b family of bug — a fake `true`
//! standing in for unimplemented behaviour.
//!
//! A follow-up differs from a `prompt` in exactly one way: it may arrive **while
//! a turn is still running**, and then it has to wait instead of being rejected
//! (losing the user's text) or racing the running turn (the engine refuses
//! overlapping turns). This module owns that decision and the bounded FIFO
//! behind it, with no access to the supervisor, so the ordering/limit rules are
//! testable without a live daemon — the same reason `prompt_images` and
//! `agent_backend::status_for` live on their own.

use openpi_engine::backend::TurnImage;
use std::collections::VecDeque;

/// How many follow-ups one session may park behind its running turn.
///
/// Unbounded would let a client (or an impatient user hammering Enter) pin
/// memory with frames nobody will read for minutes. Eight is enough to cover
/// "I typed three more thoughts while it was thinking" and small enough that a
/// full queue means something is genuinely wrong.
pub const MAX_PENDING_FOLLOW_UPS: usize = 8;

/// One follow-up captured at enqueue time.
///
/// The frame is parsed the moment it arrives, not when it finally runs: the
/// client is long gone by then, and `prompt_images::parse_images` is the single
/// place that decides which attachments are usable. A drained turn is therefore
/// exactly what the user sent (minus the images the parser deliberately drops).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QueuedTurn {
    pub message: String,
    pub images: Vec<TurnImage>,
    /// Ticket in the on-disk sidecar (gap D4c), `None` for a turn that was never
    /// parked on disk (it started immediately, or persistence failed loudly).
    ///
    /// The supervisor deletes exactly this entry when it hands the turn to the
    /// engine, so a restart can never re-run a turn that already started.
    pub parked_id: Option<u64>,
}

impl QueuedTurn {
    pub fn new(message: impl Into<String>, images: Vec<TurnImage>) -> Self {
        Self {
            message: message.into(),
            images,
            parked_id: None,
        }
    }
}

/// What a `follow_up` should do, decided without touching the engine.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FollowUpAction {
    /// No turn running, nothing parked: start it now, exactly like a `prompt`.
    Start,
    /// Park it. `position` is 1-based: 1 means "runs next".
    Queue { position: usize },
    /// The queue is at [`MAX_PENDING_FOLLOW_UPS`]; the caller must say so.
    QueueFull { capacity: usize },
}

/// Decides between starting and parking a follow-up.
///
/// An already-parked turn wins over an idle session on purpose: if something is
/// waiting, the new frame joins the back of the line so a follow-up never jumps
/// the queue it was told it had joined.
pub fn plan_follow_up(running: bool, pending: usize) -> FollowUpAction {
    if pending > 0 {
        if pending >= MAX_PENDING_FOLLOW_UPS {
            FollowUpAction::QueueFull {
                capacity: MAX_PENDING_FOLLOW_UPS,
            }
        } else {
            FollowUpAction::Queue {
                position: pending + 1,
            }
        }
    } else if running {
        FollowUpAction::Queue { position: 1 }
    } else {
        FollowUpAction::Start
    }
}

/// Result of actually appending to a [`FollowUpQueue`].
///
/// Separate from [`FollowUpAction`] because the real position is decided under
/// the lock: two frames can race between "plan" and "enqueue", and the number
/// reported to the client must be the one the queue really assigned.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnqueueOutcome {
    Queued { position: usize },
    Full { capacity: usize },
}

/// Bounded FIFO of follow-ups that have not started yet.
#[derive(Debug, Default)]
pub struct FollowUpQueue {
    pending: VecDeque<QueuedTurn>,
}

impl FollowUpQueue {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn len(&self) -> usize {
        self.pending.len()
    }

    pub fn is_empty(&self) -> bool {
        self.pending.is_empty()
    }

    pub fn front(&self) -> Option<&QueuedTurn> {
        self.pending.front()
    }

    /// Appends at the back, or refuses loudly when full.
    pub fn enqueue(&mut self, turn: QueuedTurn) -> EnqueueOutcome {
        if self.pending.len() >= MAX_PENDING_FOLLOW_UPS {
            return EnqueueOutcome::Full {
                capacity: MAX_PENDING_FOLLOW_UPS,
            };
        }
        self.pending.push_back(turn);
        EnqueueOutcome::Queued {
            position: self.pending.len(),
        }
    }

    pub fn pop_front(&mut self) -> Option<QueuedTurn> {
        self.pending.pop_front()
    }

    /// Puts a turn back at the head, used when the engine turns out to still be
    /// busy: losing it would be exactly the silent drop this queue exists to
    /// prevent, and FIFO order has to survive the retry.
    pub fn push_front(&mut self, turn: QueuedTurn) {
        self.pending.push_front(turn);
    }
}


#[cfg(test)]
mod tests {
    use super::*;

    fn image(mime: &str) -> TurnImage {
        TurnImage {
            media_type: mime.to_string(),
            data_base64: "AAAA".to_string(),
        }
    }

    fn turn(text: &str) -> QueuedTurn {
        QueuedTurn::new(text, Vec::new())
    }

    #[test]
    fn idle_session_starts_the_follow_up_immediately() {
        assert_eq!(plan_follow_up(false, 0), FollowUpAction::Start);
    }

    #[test]
    fn running_turn_queues_and_drains_in_fifo_order() {
        // A turn is running: the first follow-up parks at position 1.
        assert_eq!(
            plan_follow_up(true, 0),
            FollowUpAction::Queue { position: 1 }
        );
        let mut queue = FollowUpQueue::new();
        assert_eq!(
            queue.enqueue(turn("first")),
            EnqueueOutcome::Queued { position: 1 }
        );
        // The next one sees the queue length through the planner...
        assert_eq!(
            plan_follow_up(true, queue.len()),
            FollowUpAction::Queue { position: 2 }
        );
        assert_eq!(
            queue.enqueue(turn("second")),
            EnqueueOutcome::Queued { position: 2 }
        );

        // ...and draining on settle replays them in arrival order.
        assert_eq!(queue.pop_front().map(|t| t.message), Some("first".into()));
        // A frame that arrives while the drained turn is starting joins the back.
        assert_eq!(
            queue.enqueue(turn("third")),
            EnqueueOutcome::Queued { position: 2 }
        );
        assert_eq!(queue.pop_front().map(|t| t.message), Some("second".into()));
        assert_eq!(queue.pop_front().map(|t| t.message), Some("third".into()));
        assert!(queue.pop_front().is_none());
        assert!(queue.is_empty());
    }

    #[test]
    fn a_queued_turn_is_not_overtaken_by_an_idle_session() {
        // Scheduler stalled: nothing is running but something is still parked.
        // The new frame must join the back of the line, not start ahead of it.
        assert_eq!(
            plan_follow_up(false, 2),
            FollowUpAction::Queue { position: 3 }
        );
    }

    #[test]
    fn full_queue_is_rejected_explicitly() {
        let mut queue = FollowUpQueue::new();
        for i in 0..MAX_PENDING_FOLLOW_UPS {
            assert_eq!(
                queue.enqueue(turn(&format!("turn {}", i))),
                EnqueueOutcome::Queued { position: i + 1 }
            );
        }
        let expected_full = EnqueueOutcome::Full {
            capacity: MAX_PENDING_FOLLOW_UPS,
        };
        assert_eq!(queue.enqueue(turn("one too many")), expected_full);
        // The rejected frame is not silently swallowed into the queue.
        assert_eq!(queue.len(), MAX_PENDING_FOLLOW_UPS);
        // Planning says the same thing before the enqueue is attempted.
        assert_eq!(
            plan_follow_up(true, MAX_PENDING_FOLLOW_UPS),
            FollowUpAction::QueueFull {
                capacity: MAX_PENDING_FOLLOW_UPS
            }
        );
    }

    #[test]
    fn requeued_turn_keeps_its_place_at_the_head() {
        let mut queue = FollowUpQueue::new();
        queue.enqueue(turn("first"));
        queue.enqueue(turn("second"));
        let front = queue.pop_front().expect("front turn");
        // The engine was still busy; the turn has to survive the retry, in order.
        queue.push_front(front);
        assert_eq!(queue.pop_front().map(|t| t.message), Some("first".into()));
        assert_eq!(queue.pop_front().map(|t| t.message), Some("second".into()));
    }

    #[test]
    fn queued_turn_keeps_images_parsed_at_enqueue_time() {
        // The frame is parsed once, at enqueue time: the client is gone by the
        // time the turn runs, so re-reading it later is not an option.
        let frame = serde_json::json!({
            "images": [
                {"type": "image", "data": "AAAA", "mimeType": "image/png"},
                // Dropped by the existing parser, not by the queue.
                {"type": "document", "data": "BBBB", "mimeType": "application/pdf"}
            ]
        });
        let parsed = crate::prompt_images::parse_images(frame.get("images"));
        let queued = QueuedTurn::new("what is in the screenshot?", parsed);
        assert_eq!(
            queued.images,
            vec![image("image/png")],
            "the queue must carry exactly what the image parser accepted"
        );
        let mut queue = FollowUpQueue::new();
        queue.enqueue(queued);
        let drained = queue.pop_front().expect("drained turn");
        assert_eq!(drained.message, "what is in the screenshot?");
        assert_eq!(drained.images, vec![image("image/png")]);
    }
}
