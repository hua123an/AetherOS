use anyhow::Result;
use chrono::Utc;
use serde_json::{json, Value};
use std::fs::{create_dir_all, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use tracing::{error, warn};
use uuid::Uuid;

use crate::backend::TurnImage;
use crate::config::sessions_dir;
use crate::protocol::{ChatMessage, FunctionCall, ToolCall};

/// Global character budget for one request (~48,000 chars ~ 12,000 tokens).
const MAX_TOTAL_CHARS: usize = 48_000;
/// Never shrink a payload below this; it stops the halving loop from spinning.
const HARD_TOOL_FLOOR: usize = 400;
/// String values in tool-call arguments longer than this are folded away.
const ARG_STRING_KEEP: usize = 400;

// ── Bounded journal reads ─────────────────────────────────────────────────
//
// Every turn used to `read_to_string` the whole journal twice: once in `open()`
// just to recover `last_entry_id`, and again to rebuild history. A 2.5 MB
// session therefore paid ~5 MB of JSON parsing per turn, growing without bound
// as the session aged. Both reads are now windowed from the tail.

/// First window tried when looking for the newest turns.
const TAIL_INITIAL_BYTES: u64 = 512 * 1024;
/// Ceiling for the tail window; past this we accept a shorter history.
const TAIL_MAX_BYTES: u64 = 16 * 1024 * 1024;
/// Bytes of the journal head kept for the digest (the original task statement).
const DIGEST_HEAD_BYTES: u64 = 16 * 1024;
/// Bytes immediately before the retained window, also fed to the digest.
const DIGEST_WINDOW_BYTES: u64 = 64 * 1024;
/// One digest line, so thirty dropped turns cannot dominate the prompt.
const DIGEST_LINE_CHARS: usize = 90;
/// Total digest budget in characters (~350 tokens).
const DIGEST_MAX_CHARS: usize = 1400;
/// How many digest lines to keep from each end when truncating.
const DIGEST_EDGE_LINES: usize = 6;

// ── Bounded image journaling (D1c) ────────────────────────────────────────
//
// Images used to live only inside the request: `append_user_message` wrote a
// single text block, so after a daemon/desktop restart the replayed context was
// text-only and "我那张截图里第二行是什么" was unanswerable. They are journaled
// now — *bounded*, because a journal is a transcript, not a photo album.
//
// These caps are deliberately tighter than the wire accepts
// (`openpi-daemon::prompt_images`: 8 images, 8 MiB of base64 each). A journal
// line is appended to disk, re-read by every turn's history window, and the tail
// scanner only widens up to `TAIL_MAX_BYTES` (16 MiB) before it accepts a shorter
// history — images at wire size would let one turn exhaust that window and
// silently shorten the very history it belongs to.

/// Base64 payload cap for one journaled image (~1.5 MB of binary image data).
/// A 2000 px screenshot survives the desktop's own downscale under this.
pub const MAX_JOURNAL_IMAGE_BYTES: usize = 2 * 1024 * 1024;

/// Images journaled per turn. Equals the desktop composer's
/// `MAX_IMAGE_ATTACHMENTS`, so a normal turn is never truncated by count.
pub const MAX_JOURNAL_IMAGES_PER_TURN: usize = 4;

/// Base64 cap for the whole image set of one turn. Four images at the per-image
/// cap do not fit, so the turn total is bounded independently of it.
pub const MAX_JOURNAL_IMAGES_BYTES_PER_TURN: usize = 4 * 1024 * 1024;

/// Context cost charged for one inline image inside [`message_chars`].
///
/// Images are not text: a 2 MiB base64 string is 2M *characters* but only about
/// 1–1.5k prompt tokens, and charging the base64 would evict every older turn
/// the moment a screenshot arrived. A fixed token-equivalent keeps the 48k
/// budget honest about images without letting them raze the window.
const IMAGE_CHAR_EQUIVALENT: usize = 4_000;

/// Prefix of the synthetic digest message. It carries the `user` role to stay
/// valid across providers, so callers that count real user turns must skip it.
pub const HISTORY_DIGEST_MARKER: &str = "[OpenPI 早期对话摘要";

/// True when this message is a compaction digest rather than a user request.
pub fn is_history_digest(msg: &ChatMessage) -> bool {
    match &msg.content {
        Some(crate::protocol::ChatContent::Text(t)) => {
            t.trim_start().starts_with(HISTORY_DIGEST_MARKER)
        }
        _ => false,
    }
}

fn read_range(file: &mut std::fs::File, start: u64, len: u64) -> Vec<u8> {
    use std::io::{Read, Seek, SeekFrom};
    if len == 0 {
        return Vec::new();
    }
    let mut buf = vec![0u8; len as usize];
    if file.seek(SeekFrom::Start(start)).is_err() {
        return Vec::new();
    }
    let mut filled = 0usize;
    while filled < buf.len() {
        match file.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(_) => break,
        }
    }
    buf.truncate(filled);
    buf
}

/// Splits `bytes` (which begins at absolute offset `base`) into complete lines,
/// returning each line with its absolute offset. A leading fragment is dropped
/// when the read started mid-line.
fn complete_lines(bytes: &[u8], base: u64, skip_first_partial: bool) -> Vec<(u64, Vec<u8>)> {
    let mut out = Vec::new();
    let mut start = 0usize;
    let mut first = true;
    for (i, b) in bytes.iter().enumerate() {
        if *b != b'\n' {
            continue;
        }
        if !(first && skip_first_partial) && i > start {
            out.push((base + start as u64, bytes[start..i].to_vec()));
        }
        first = false;
        start = i + 1;
    }
    if start < bytes.len() && !(first && skip_first_partial) {
        out.push((base + start as u64, bytes[start..].to_vec()));
    }
    out
}

/// Matches a user message line. `serde_json` escapes quotes inside string
/// values, so an assistant reply that merely *mentions* `"role":"user"` at the
/// byte level cannot produce this sequence — no JSON parse needed to count.
fn is_user_line(line: &[u8]) -> bool {
    const NEEDLE: &[u8] = b"\"role\":\"user\"";
    line.windows(NEEDLE.len()).any(|w| w == NEEDLE)
}

/// Rebuilds the `data:<mime>;base64,<payload>` URL for one journaled image
/// block, or `None` when the block carries nothing usable.
///
/// Byte-identical to [`TurnImage::data_url`], which is what the turn actually
/// sent: replay has to reproduce the request, not approximate it.
fn image_block_to_data_url(block: &Value) -> Option<String> {
    let mime = block.get("mimeType").and_then(Value::as_str)?.trim();
    let data = block.get("data").and_then(Value::as_str)?;
    if mime.is_empty() || data.is_empty() {
        return None;
    }
    Some(format!("data:{};base64,{}", mime, data))
}

/// Reads the tail of `path` until it holds at least `want_user_turns` user
/// turns (or the file is exhausted), returning complete lines and the absolute
/// offset where the first returned line starts.
fn scan_tail_lines(path: &PathBuf, want_user_turns: usize) -> (Vec<(u64, Vec<u8>)>, u64) {
    let mut file = match std::fs::File::open(path) {
        Ok(f) => f,
        Err(_) => return (Vec::new(), 0),
    };
    let len = match file.metadata() {
        Ok(m) => m.len(),
        Err(_) => return (Vec::new(), 0),
    };
    if len == 0 {
        return (Vec::new(), 0);
    }

    let mut window = TAIL_INITIAL_BYTES.min(len);
    loop {
        let start = len.saturating_sub(window);
        let bytes = read_range(&mut file, start, len - start);
        let mut lines = complete_lines(&bytes, start, start > 0);

        let mut seen = 0usize;
        let mut cut = None;
        for idx in (0..lines.len()).rev() {
            if is_user_line(&lines[idx].1) {
                seen += 1;
                if seen == want_user_turns {
                    cut = Some(idx);
                    break;
                }
            }
        }

        if let Some(idx) = cut {
            let kept = lines.split_off(idx);
            let region_start = kept.first().map(|l| l.0).unwrap_or(len);
            return (kept, region_start);
        }
        if start == 0 || window >= TAIL_MAX_BYTES {
            let region_start = lines.first().map(|l| l.0).unwrap_or(len);
            return (lines, region_start);
        }
        window = (window * 4).min(TAIL_MAX_BYTES);
    }
}

/// Recovers the newest entry id from the tail instead of the whole journal.
fn last_entry_id_tail(path: &PathBuf) -> Option<String> {
    let mut file = std::fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    if len == 0 {
        return None;
    }
    // A single oversized tool result can exceed the first window, so grow until
    // something parses or the file is exhausted.
    let mut window = 64 * 1024u64;
    loop {
        let start = len.saturating_sub(window);
        let bytes = read_range(&mut file, start, len - start);
        let mut last = None;
        for (_, line) in complete_lines(&bytes, start, start > 0) {
            if let Ok(val) = serde_json::from_slice::<Value>(&line) {
                if let Some(id) = val.get("id").and_then(|v| v.as_str()) {
                    last = Some(id.to_string());
                }
            }
        }
        if last.is_some() || start == 0 || window >= TAIL_MAX_BYTES {
            return last;
        }
        window = (window * 4).min(TAIL_MAX_BYTES);
    }
}

/// One digest line per retained message, collapsing it to a single short line.
fn digest_line(msg: &ChatMessage) -> Option<String> {
    // A user turn with images carries `Parts`, and its text lives in one of
    // them: reading only `Text` would drop exactly the turns a person is most
    // likely to refer back to ("what was in that screenshot?").
    let (raw_text, images) = match &msg.content {
        Some(crate::protocol::ChatContent::Text(t)) => (t.trim().to_string(), 0usize),
        Some(crate::protocol::ChatContent::Parts(parts)) => {
            let text = parts
                .iter()
                .filter_map(|part| match part {
                    crate::protocol::ChatContentPart::Text { text, .. } => Some(text.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join(" ");
            let images = parts
                .iter()
                .filter(|part| matches!(part, crate::protocol::ChatContentPart::ImageUrl { .. }))
                .count();
            (text.trim().to_string(), images)
        }
        _ => (String::new(), 0),
    };
    if raw_text.is_empty() && images == 0 {
        return None;
    }
    let flat = raw_text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut short: String = flat.chars().take(DIGEST_LINE_CHARS).collect();
    if flat.chars().count() > DIGEST_LINE_CHARS {
        short.push('…');
    }
    if images > 0 {
        // Say the pictures were there. The digest cannot carry them, and a line
        // that silently reads as text-only is what made image turns disappear.
        short.push_str(&format!("（含 {} 张图片）", images));
    }
    match msg.role.as_str() {
        "user" => Some(format!("· 用户：{}", short)),
        // Only final answers: intermediate steps are noise once the turn is over.
        "assistant" if msg.tool_calls.is_none() => Some(format!("· 我答：{}", short)),
        _ => None,
    }
}

/// Characters a message carries: `content`, tool-call arguments, and reasoning.
///
/// The budget used to count only `content`. A `write` call's file body lives in
/// `tool_calls[].function.arguments`, so it was invisible to every limit: one
/// real session accumulated 270,723 characters of assistant messages that way,
/// which is what pushed its requests to 78k tokens. `reasoning_content` was
/// invisible for the same reason and reached 98,143 characters in one turn.
fn message_chars(m: &ChatMessage) -> usize {
    let content = match &m.content {
        Some(crate::protocol::ChatContent::Text(t)) => t.chars().count(),
        Some(crate::protocol::ChatContent::Parts(parts)) => parts
            .iter()
            .map(|part| match part {
                crate::protocol::ChatContentPart::Text { text, .. } => text.chars().count(),
                // Journaled images: charged a fixed token-equivalent, never their
                // base64 length (see `IMAGE_CHAR_EQUIVALENT`).
                crate::protocol::ChatContentPart::ImageUrl { .. } => IMAGE_CHAR_EQUIVALENT,
            })
            .sum(),
        _ => 0,
    };
    let args: usize = m
        .tool_calls
        .as_ref()
        .map(|calls| {
            calls
                .iter()
                .map(|c| c.function.arguments.chars().count())
                .sum()
        })
        .unwrap_or(0);
    let reasoning = m
        .reasoning_content
        .as_ref()
        .map_or(0, |r| r.chars().count());
    content + args + reasoning
}

/// Length of the longest single string value inside a JSON document.
fn longest_string_len(raw: &str) -> usize {
    fn walk(v: &Value) -> usize {
        match v {
            Value::String(s) => s.chars().count(),
            Value::Array(a) => a.iter().map(walk).max().unwrap_or(0),
            Value::Object(o) => o.values().map(walk).max().unwrap_or(0),
            _ => 0,
        }
    }
    serde_json::from_str::<Value>(raw)
        .map(|v| walk(&v))
        .unwrap_or(0)
}

/// Replace every over-long string value in a tool call's JSON arguments with a
/// short marker. The JSON stays valid — providers reject malformed arguments —
/// and the small fields (`path`, `name`) survive, so the model still sees *what*
/// it did, just not the payload. Returns `None` when nothing needed shrinking.
pub(crate) fn shrink_arguments(raw: &str, max_string_chars: usize) -> Option<String> {
    fn shrink(v: &mut Value, max: usize) -> bool {
        match v {
            Value::String(s) if s.chars().count() > max => {
                let n = s.chars().count();
                *s = format!("[已省略 {n} 字符，完整内容见会话记录]");
                true
            }
            Value::Array(a) => a.iter_mut().fold(false, |hit, x| shrink(x, max) | hit),
            Value::Object(o) => o.values_mut().fold(false, |hit, x| shrink(x, max) | hit),
            _ => false,
        }
    }
    let mut v: Value = serde_json::from_str(raw).ok()?;
    if shrink(&mut v, max_string_chars) {
        serde_json::to_string(&v).ok()
    } else {
        None
    }
}

/// Fold the oversized string values of one message's tool calls in place.
pub(crate) fn shrink_message_arguments(m: &mut ChatMessage, max_string_chars: usize) -> bool {
    let Some(calls) = m.tool_calls.as_mut() else {
        return false;
    };
    let mut changed = false;
    for call in calls.iter_mut() {
        if call.function.arguments.chars().count() <= max_string_chars {
            continue;
        }
        if let Some(smaller) = shrink_arguments(&call.function.arguments, max_string_chars) {
            call.function.arguments = smaller;
            changed = true;
        }
    }
    changed
}

/// Fold an oversized `reasoning_content` down to a marker.
///
/// Reasoning is real request payload: the provider receives every character of
/// it on each call. It is kept for the recent steps (reasoning models expect it
/// echoed back) but older scratchpad is pure overhead — one measured turn held
/// 98,143 characters of it. The marker keeps the field present, so a provider
/// that wants it still sees *that* there was reasoning, just not the text.
pub(crate) fn shrink_message_reasoning(m: &mut ChatMessage, max_chars: usize) -> bool {
    let Some(r) = m.reasoning_content.as_ref() else {
        return false;
    };
    let n = r.chars().count();
    if n <= max_chars {
        return false;
    }
    m.reasoning_content = Some(format!("[已省略 {n} 字符的思考内容以节省上下文]"));
    true
}

#[derive(Clone, Copy)]
enum PayloadKind {
    Result,
    Arguments,
    Reasoning,
}

/// One step of budget reduction: shrink the single largest payload, whether it
/// is a tool-result body, a string inside a tool call's arguments, or a block of
/// reasoning. Returns false when there is nothing left worth shrinking.
fn shrink_largest_payload(messages: &mut [ChatMessage]) -> bool {
    let mut worst_result: Option<(usize, usize)> = None;
    let mut worst_arg: Option<(usize, usize)> = None;
    let mut worst_reasoning: Option<(usize, usize)> = None;
    for (i, m) in messages.iter().enumerate() {
        if m.role == "tool" {
            if let Some(crate::protocol::ChatContent::Text(t)) = &m.content {
                let n = t.chars().count();
                if n > HARD_TOOL_FLOOR * 2 && worst_result.is_none_or(|(_, w)| n > w) {
                    worst_result = Some((i, n));
                }
            }
        }
        if let Some(calls) = &m.tool_calls {
            for c in calls {
                let n = longest_string_len(&c.function.arguments);
                if n > ARG_STRING_KEEP * 2 && worst_arg.is_none_or(|(_, w)| n > w) {
                    worst_arg = Some((i, n));
                }
            }
        }
        if let Some(r) = &m.reasoning_content {
            let n = r.chars().count();
            if n > ARG_STRING_KEEP * 2 && worst_reasoning.is_none_or(|(_, w)| n > w) {
                worst_reasoning = Some((i, n));
            }
        }
    }

    let worst = [
        worst_result.map(|(i, n)| (i, n, PayloadKind::Result)),
        worst_arg.map(|(i, n)| (i, n, PayloadKind::Arguments)),
        worst_reasoning.map(|(i, n)| (i, n, PayloadKind::Reasoning)),
    ]
    .into_iter()
    .flatten()
    .max_by_key(|&(_, n, _)| n);

    match worst {
        None => false,
        // Arguments and reasoning fold outright, which frees the whole payload
        // in one step instead of halving repeatedly.
        Some((idx, _, PayloadKind::Arguments)) => {
            shrink_message_arguments(&mut messages[idx], ARG_STRING_KEEP)
        }
        Some((idx, _, PayloadKind::Reasoning)) => {
            shrink_message_reasoning(&mut messages[idx], ARG_STRING_KEEP)
        }
        Some((idx, len, PayloadKind::Result)) => {
            let target = (len / 2).max(HARD_TOOL_FLOOR);
            if let Some(crate::protocol::ChatContent::Text(ref mut t)) = messages[idx].content {
                let total = t.chars().count();
                let head = (target * 3) / 4;
                let tail = target.saturating_sub(head);
                let head_s: String = t.chars().take(head).collect();
                let tail_s: String = t.chars().skip(total.saturating_sub(tail)).collect();
                *t = format!(
                    "{}\n... [历史工具执行结果已自动截断，已省略 {} 字符以节省上下文] ...\n{}",
                    head_s,
                    total.saturating_sub(head + tail),
                    tail_s
                );
            }
            true
        }
    }
}

/// Backend-agnostic usage aggregation for a replayed conversation. Field
/// vocabulary is the journal's own (`input/output/cacheRead/cacheWrite`);
/// pi `message_end` and codex turn items are normalised into it at append
/// time, so one struct serves every backend and the usage panel.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct UsageSummary {
    /// Excludes the cached portion (see `append_assistant_message`).
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub assistant_messages: usize,
    pub user_messages: usize,
    pub tool_results: usize,
    pub models_seen: Vec<String>,
}

/// Full-fidelity context reconstructed from the journal alone.
#[derive(Debug, Clone, Default)]
pub struct ConversationContext {
    /// Every journaled message, unpruned.
    ///
    /// A user turn that carried images comes back as `ChatContent::Parts`
    /// (`image_url` parts followed by the text), i.e. the same message the model
    /// received — text-only turns stay plain `ChatContent::Text`.
    pub messages: Vec<ChatMessage>,
    pub usage: UsageSummary,
    pub entry_count: usize,
}

// ── B3: one schema, three writers, validated at the one write boundary ────
//
// Three writers funnel into one file: codex (`codex.rs::journal_turn_items`),
// pi (`backend/mod.rs::journal_pi_assistant`) and the native loop
// (`agent_loop.rs`). All of them end in [`SessionJournal::append_entry`], which
// used to serialize whatever it was handed. A line written with the wrong
// `type`, a missing `role`, a `content` block without `type`, an assistant turn
// with no text, a numeric `timestamp` or an image block without `data` was
// therefore **written happily** — and only discovered by `replay()` /
// `load_history_messages()` on some *later* turn, where it surfaced as a
// mysterious empty or garbage context with the culprit long gone from the logs.
// A corrupt line is also permanent: every future turn of that session replays
// it. Refusing at write time and naming the field is strictly cheaper than
// debugging the symptom later.
//
// The contract below is *derived from the readers*, not invented:
//
// - [`SessionJournal::entry_to_message`] — which entries become chat messages,
//   and what each block type must carry. An entry it returns `None` for is a
//   turn the model will never see again.
// - `image_block_to_data_url` — an image block without a mime type or without a
//   payload silently disappears from replay.
// - `last_entry_id_tail` — `id`, the parent chain of the next entry.
// - [`SessionJournal::replay`] — `message.usage`, read with `unwrap_or(0)` per
//   key, so a non-integer token count is silently billed as zero.
// - The transcript readers outside this module (`openpi-daemon::supervisor`,
//   `cloud_sync`) parse the top-level `timestamp` with `as_str()`.
//
// Anything the readers merely tolerate is deliberately **not** rejected: a
// refusal is only worth it when the reader would drop, blank out, or mis-bill
// the line.

/// Entry kinds a writer may persist.
///
/// `message` is the transcript; the other two are bookkeeping the transcript
/// readers skip (the daemon reads `model_change` for the session's model
/// label). An unknown kind is invisible to every reader, so it is rejected
/// rather than written as a line nobody will ever interpret.
const ENTRY_KINDS: [&str; 3] = ["message", "model_change", "thinking_level_change"];

/// Exactly the three arms of `entry_to_message`'s role match. Any other role
/// falls through to `None`: the turn vanishes from the history.
const MESSAGE_ROLES: [&str; 3] = ["user", "assistant", "toolResult"];

/// Numeric keys of `message.usage`, as `replay()` reads them.
const USAGE_KEYS: [&str; 5] = [
    "input",
    "output",
    "cacheRead",
    "cacheWrite",
    "totalTokens",
];

/// Why an entry was refused: the dotted path of the offending field, and what
/// the readers would have done with it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct EntryRejection {
    /// e.g. `message.content[1].data`.
    pub field: String,
    /// Phrased as the consequence, so the log line explains why it matters.
    pub detail: String,
}

impl EntryRejection {
    fn new(field: impl Into<String>, detail: impl Into<String>) -> Self {
        Self {
            field: field.into(),
            detail: detail.into(),
        }
    }
}

impl std::fmt::Display for EntryRejection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} {}", self.field, self.detail)
    }
}

/// A string field; empty is allowed (the readers accept `""` and the writers
/// use it for "no reasoning" / "no output").
fn entry_str<'a>(container: &'a Value, key: &str, field: &str) -> Result<&'a str, EntryRejection> {
    match container.get(key) {
        Some(Value::String(s)) => Ok(s),
        Some(_) => Err(EntryRejection::new(
            field,
            "must be a string; the readers use `as_str()` and silently drop anything else",
        )),
        None => Err(EntryRejection::new(
            field,
            "is missing; every reader needs it to interpret the entry",
        )),
    }
}

/// A string field the readers cannot do without (they fall back to `""`, which
/// breaks the thing the field identifies).
fn entry_non_empty_str<'a>(
    container: &'a Value,
    key: &str,
    field: &str,
) -> Result<&'a str, EntryRejection> {
    let raw = entry_str(container, key, field)?;
    if raw.trim().is_empty() {
        return Err(EntryRejection::new(
            field,
            "must not be empty; the reader falls back to \"\" and the entry loses its identity",
        ));
    }
    Ok(raw)
}

/// The write-boundary contract: `Ok(())` means every reader in this module (and
/// the transcript readers in the daemon) can interpret the entry.
pub(crate) fn validate_entry(entry: &Value) -> Result<(), EntryRejection> {
    if !entry.is_object() {
        return Err(EntryRejection::new(
            "entry",
            "must be a JSON object; a journal line is one entry, and a bare value parses to nothing",
        ));
    }

    let kind = entry_non_empty_str(entry, "type", "type")?;
    if !ENTRY_KINDS.contains(&kind) {
        return Err(EntryRejection::new(
            "type",
            format!(
                "is `{kind}`, which no reader knows (expected one of {ENTRY_KINDS:?}); \
                 the line would be written and then ignored forever"
            ),
        ));
    }

    // `last_entry_id_tail` chains the next entry's `parentId` off this.
    entry_non_empty_str(entry, "id", "id")?;
    // `supervisor` / `cloud_sync` order transcripts by this string.
    entry_str(entry, "timestamp", "timestamp")?;

    match kind {
        "message" => validate_message(entry.get("message")),
        "model_change" => {
            // The daemon shows this record as the session's model.
            entry_non_empty_str(entry, "provider", "provider")?;
            entry_non_empty_str(entry, "modelId", "modelId")?;
            entry_str(entry, "name", "name")?;
            Ok(())
        }
        "thinking_level_change" => {
            entry_non_empty_str(entry, "thinkingLevel", "thinkingLevel")?;
            Ok(())
        }
        _ => unreachable!("knocked out by the ENTRY_KINDS check above"),
    }
}

fn validate_message(message: Option<&Value>) -> Result<(), EntryRejection> {
    let message = message.ok_or_else(|| {
        EntryRejection::new(
            "message",
            "is missing; a `message` entry without it is skipped by every reader",
        )
    })?;
    if !message.is_object() {
        return Err(EntryRejection::new("message", "must be a JSON object"));
    }

    let role = entry_non_empty_str(message, "role", "message.role")?;
    if !MESSAGE_ROLES.contains(&role) {
        return Err(EntryRejection::new(
            "message.role",
            format!(
                "is `{role}`, which `entry_to_message` does not handle (expected one of \
                 {MESSAGE_ROLES:?}); the turn would vanish from the history"
            ),
        ));
    }

    let content = match message.get("content") {
        Some(Value::Array(blocks)) => blocks,
        Some(_) => {
            return Err(EntryRejection::new(
                "message.content",
                "must be an array of blocks; every reader walks it with `as_array()` and \
                 treats anything else as \"no content\"",
            ))
        }
        None => {
            return Err(EntryRejection::new(
                "message.content",
                "is missing; `entry_to_message` treats the turn as empty",
            ))
        }
    };

    for (index, block) in content.iter().enumerate() {
        validate_block(role, index, block)?;
    }

    match role {
        "user" => require_something_to_replay(
            content,
            |block| block_type(block) == Some("text"),
            |block| block_type(block) == Some("image"),
            "message.content",
            "carries neither a `text` nor an `image` block, so `entry_to_message` returns None \
             and the user's instruction disappears from the context",
        ),
        "assistant" => require_something_to_replay(
            content,
            |block| {
                block_type(block) == Some("text")
                    && block
                        .get("text")
                        .and_then(Value::as_str)
                        .is_some_and(|text| !text.trim().is_empty())
            },
            |block| block_type(block) == Some("toolCall"),
            "message.content",
            "replays as an assistant turn with no text and no tool call; the provider rejects \
             that empty step and every later turn inherits it",
        ),
        "toolResult" => {
            // `entry_to_message` defaults this to `""`, and a tool result that
            // matches no tool call id makes the next request invalid.
            entry_non_empty_str(message, "toolCallId", "message.toolCallId")?;
            Ok(())
        }
        _ => unreachable!("role was checked against MESSAGE_ROLES above"),
    }?;

    validate_usage(message)
}

/// The block that makes the entry replayable at all must be present.
fn require_something_to_replay<F, G>(
    content: &[Value],
    first: F,
    second: G,
    field: &str,
    detail: &str,
) -> Result<(), EntryRejection>
where
    F: Fn(&Value) -> bool,
    G: Fn(&Value) -> bool,
{
    if content.iter().any(|block| first(block) || second(block)) {
        Ok(())
    } else {
        Err(EntryRejection::new(field, detail))
    }
}

fn block_type(block: &Value) -> Option<&str> {
    block.get("type").and_then(Value::as_str)
}

/// Per-role block shapes, i.e. exactly what `entry_to_message` reads back.
fn validate_block(role: &str, index: usize, block: &Value) -> Result<(), EntryRejection> {
    let path = |suffix: &str| format!("message.content[{index}]{suffix}");

    if !block.is_object() {
        return Err(EntryRejection::new(
            path(""),
            "must be a JSON object; a bare value has no `type` and is skipped",
        ));
    }
    let kind = match block_type(block) {
        Some(kind) => kind,
        None => {
            return Err(EntryRejection::new(
                path(".type"),
                "is missing or not a string; readers dispatch on `type`, so the block is \
                 invisible",
            ))
        }
    };

    match (role, kind) {
        ("user", "text") | ("assistant", "text") | ("toolResult", "text") => {
            // Empty text is legitimate: a tool that printed nothing, or an
            // assistant turn whose payload is a tool call.
            entry_str(block, "text", &path(".text"))?;
        }
        ("user", "image") => {
            // `image_block_to_data_url` needs both, or the picture is dropped
            // from replay while the turn reads back as text-only.
            entry_non_empty_str(block, "mimeType", &path(".mimeType"))?;
            entry_non_empty_str(block, "data", &path(".data"))?;
        }
        ("assistant", "thinking") => {
            entry_str(block, "thinking", &path(".thinking"))?;
        }
        ("assistant", "toolCall") => {
            entry_non_empty_str(block, "id", &path(".id"))?;
            entry_non_empty_str(block, "name", &path(".name"))?;
            match block.get("arguments") {
                Some(Value::Object(_)) | Some(Value::String(_)) => {}
                Some(_) => {
                    return Err(EntryRejection::new(
                        path(".arguments"),
                        "must be an object or a JSON string; `entry_to_message` re-serializes it \
                         into the tool call's arguments",
                    ))
                }
                None => {
                    return Err(EntryRejection::new(
                        path(".arguments"),
                        "is missing; the replayed tool call would have no arguments",
                    ))
                }
            }
        }
        _ => {
            return Err(EntryRejection::new(
                path(".type"),
                format!(
                    "is `{kind}`, which no `{role}` reader handles; the block (and possibly the \
                     whole turn) would be dropped"
                ),
            ))
        }
    }
    Ok(())
}

/// `replay()` reads every usage key with `unwrap_or(0)`: a string or a float
/// token count is not an error there, it is silently reported as zero tokens.
fn validate_usage(message: &Value) -> Result<(), EntryRejection> {
    let usage = match message.get("usage") {
        None | Some(Value::Null) => return Ok(()),
        Some(Value::Object(map)) => map,
        Some(_) => {
            return Err(EntryRejection::new(
                "message.usage",
                "must be a JSON object; `replay()` reads it with `get()`, so this would be \
                 billed as zero tokens",
            ))
        }
    };
    for key in USAGE_KEYS {
        if let Some(value) = usage.get(key) {
            if !value.is_null() && value.as_u64().is_none() {
                return Err(EntryRejection::new(
                    format!("message.usage.{key}"),
                    "must be a non-negative integer; `replay()` falls back to 0 and the usage \
                     panel silently under-reports the turn",
                ));
            }
        }
    }
    Ok(())
}

pub struct SessionJournal {
    pub session_id: String,
    pub file_path: PathBuf,
    pub last_entry_id: Option<String>,
}

impl SessionJournal {
    pub fn open(session_id: &str) -> Self {
        let dir = sessions_dir();
        let _ = create_dir_all(&dir);
        let file_path = dir.join(format!("{}.jsonl", session_id));
        Self {
            session_id: session_id.to_string(),
            last_entry_id: last_entry_id_tail(&file_path),
            file_path,
        }
    }

    pub fn prune_history_messages(
        mut raw_messages: Vec<ChatMessage>,
        max_turns: usize,
    ) -> Vec<ChatMessage> {
        if raw_messages.is_empty() {
            return raw_messages;
        }

        // 1. Identify turn boundaries (indices where role == "user")
        let user_indices: Vec<usize> = raw_messages
            .iter()
            .enumerate()
            .filter(|(_, m)| m.role == "user")
            .map(|(i, _)| i)
            .collect();

        let num_user_turns = user_indices.len();
        if num_user_turns == 0 {
            return raw_messages;
        }

        // 2. Slice to the most recent `max_turns` (default 5 turns)
        let retained_start = if num_user_turns > max_turns {
            user_indices[num_user_turns - max_turns]
        } else {
            0
        };

        let mut sliced: Vec<ChatMessage> = raw_messages.drain(retained_start..).collect();

        // 3. Compact older toolResult outputs
        // Identify the last user turn index in `sliced`
        let sliced_user_indices: Vec<usize> = sliced
            .iter()
            .enumerate()
            .filter(|(_, m)| m.role == "user")
            .map(|(i, _)| i)
            .collect();

        let last_user_turn_idx = sliced_user_indices.last().copied().unwrap_or(0);

        for (idx, msg) in sliced.iter_mut().enumerate() {
            if msg.role == "tool" {
                if let Some(crate::protocol::ChatContent::Text(ref mut txt)) = msg.content {
                    let total_chars = txt.chars().count();
                    // Tools from older turns: aggressively truncate to ~400 chars if > 600 chars
                    if idx < last_user_turn_idx {
                        if total_chars > 600 {
                            let head: String = txt.chars().take(250).collect();
                            let tail: String =
                                txt.chars().skip(total_chars.saturating_sub(150)).collect();
                            *txt = format!(
                                "{}\n... [历史工具执行结果已自动截断，已省略 {} 字符以节省上下文] ...\n{}",
                                head,
                                total_chars.saturating_sub(400),
                                tail
                            );
                        }
                    } else {
                        // Even in the most recent turn from history, cap massive outputs (> 3,500 chars)
                        if total_chars > 3500 {
                            let head: String = txt.chars().take(1500).collect();
                            let tail: String =
                                txt.chars().skip(total_chars.saturating_sub(600)).collect();
                            *txt = format!(
                                "{}\n... [单步执行结果过大已保护性截断，已省略 {} 字符] ...\n{}",
                                head,
                                total_chars.saturating_sub(2100),
                                tail
                            );
                        }
                    }
                }
            }
        }

        // 3b. Fold older tool-call arguments and reasoning. A `write` call carries
        // the whole file body in its arguments, and nothing above counted it — one
        // session held 270,723 characters of these. Keep the newest turn intact so
        // the model can still reason about what it is doing right now.
        for (idx, msg) in sliced.iter_mut().enumerate() {
            if idx >= last_user_turn_idx {
                break;
            }
            shrink_message_arguments(msg, ARG_STRING_KEEP);
            shrink_message_reasoning(msg, ARG_STRING_KEEP);
        }

        // 4. Global character budget enforcement, over content *and* arguments.
        fn total_chars(messages: &[ChatMessage]) -> usize {
            messages.iter().map(message_chars).sum()
        }

        // 4a. Drop the oldest complete turns until within budget, keeping at least
        // the newest turn.
        loop {
            if total_chars(&sliced) <= MAX_TOTAL_CHARS {
                break;
            }
            let u_indices: Vec<usize> = sliced
                .iter()
                .enumerate()
                .filter(|(_, m)| m.role == "user")
                .map(|(i, _)| i)
                .collect();
            if u_indices.len() <= 1 {
                break;
            }
            sliced.drain(0..u_indices[1]);
        }

        // 4b. A single turn can still exceed the budget on its own: a tool-heavy
        // turn kept every result bounded only per-message (step 3 above), so dozens
        // of results could carry hundreds of KB into the next request. That leaked
        // past the budget — real calls were observed at 25k-42k tokens. Repeatedly
        // halve the largest remaining tool result until we fit, or every result
        // reaches the hard floor.
        loop {
            let before = total_chars(&sliced);
            if before <= MAX_TOTAL_CHARS {
                break;
            }
            if !shrink_largest_payload(&mut sliced) {
                break;
            }
            // Defensive: never spin if a step somehow failed to free anything.
            if total_chars(&sliced) >= before {
                break;
            }
        }

        sliced
    }

    /// History window for one turn: the newest 5 user turns (payloads folded),
    /// preceded by a digest of the turns that fell out of that window.
    ///
    /// The old implementation kept 5 turns and silently dropped everything
    /// older — no summary, no pointer — so an agent in turn 8 had literally no
    /// record of what was asked in turn 1. The digest restores continuity at a
    /// fixed ~350-token cost.
    pub fn load_history_messages(&self) -> Vec<ChatMessage> {
        const MAX_TURNS: usize = 5;

        // Ask for one turn more than we keep, so the cut point is unambiguous.
        let (lines, region_start) = scan_tail_lines(&self.file_path, MAX_TURNS + 1);
        if lines.is_empty() {
            return Vec::new();
        }

        let messages: Vec<ChatMessage> = lines
            .iter()
            .filter_map(|(_, line)| serde_json::from_slice::<Value>(line).ok())
            .filter_map(|entry| Self::entry_to_message(&entry))
            .collect();

        let user_idx: Vec<usize> = messages
            .iter()
            .enumerate()
            .filter(|(_, m)| m.role == "user")
            .map(|(i, _)| i)
            .collect();
        let split = if user_idx.len() > MAX_TURNS {
            user_idx[user_idx.len() - MAX_TURNS]
        } else {
            0
        };

        let dropped_recent = &messages[..split];
        let kept: Vec<ChatMessage> = messages[split..].to_vec();
        let mut pruned = Self::prune_history_messages(kept, MAX_TURNS);

        if region_start > 0 || !dropped_recent.is_empty() {
            if let Some(digest) = self.build_history_digest(region_start, dropped_recent) {
                pruned.insert(0, digest);
            }
        }

        pruned
    }

    /// Compresses everything older than the retained window into one message.
    ///
    /// Three sources, in file order: the head of the journal (where the task
    /// was originally stated), the bytes immediately before the window (the
    /// turns that just fell out), and the turns this read itself dropped.
    /// Each source is byte-bounded, so the cost stays flat as the session grows.
    fn build_history_digest(
        &self,
        region_start: u64,
        dropped_recent: &[ChatMessage],
    ) -> Option<ChatMessage> {
        let mut older: Vec<ChatMessage> = Vec::new();
        if region_start > 0 {
            let head_len = DIGEST_HEAD_BYTES.min(region_start);
            let pre_start = region_start.saturating_sub(DIGEST_WINDOW_BYTES);
            let windows = [
                (0u64, head_len),
                (pre_start, region_start - pre_start),
            ];
            let mut seen: Vec<u64> = Vec::new();
            if let Ok(mut file) = std::fs::File::open(&self.file_path) {
                for (start, len) in windows {
                    if len == 0 {
                        continue;
                    }
                    let bytes = read_range(&mut file, start, len);
                    for (abs, line) in complete_lines(&bytes, start, start > 0) {
                        if seen.contains(&abs) {
                            continue;
                        }
                        seen.push(abs);
                        if let Ok(entry) = serde_json::from_slice::<Value>(&line) {
                            if let Some(msg) = Self::entry_to_message(&entry) {
                                older.push(msg);
                            }
                        }
                    }
                }
            }
        }
        older.extend(dropped_recent.iter().cloned());

        let mut lines: Vec<String> = older.iter().filter_map(digest_line).collect();
        if lines.is_empty() {
            return None;
        }

        if lines.len() > DIGEST_EDGE_LINES * 2 {
            let omitted = lines.len() - DIGEST_EDGE_LINES * 2;
            let tail = lines.split_off(lines.len() - DIGEST_EDGE_LINES);
            lines.truncate(DIGEST_EDGE_LINES);
            lines.push(format!("…（中间省略 {} 条要点）…", omitted));
            lines.extend(tail);
        }

        let mut body = String::new();
        for line in lines {
            if body.chars().count() + line.chars().count() > DIGEST_MAX_CHARS {
                body.push_str("…（摘要已达上限，其余从略）");
                break;
            }
            body.push_str(&line);
            body.push('\n');
        }

        Some(ChatMessage::user(format!(
            "{} · 系统自动压缩，不是新的用户请求]\n\
             更早的对话已移出上下文窗口，以下是按时间顺序保留的要点，用于保持连贯：\n\
             {}\n\
             完整会话日志：{}\n\
             需要逐字细节时，用 read / grep 工具读上面这个文件。\n\
             [摘要结束]",
            HISTORY_DIGEST_MARKER,
            body.trim_end(),
            self.file_path.display()
        )))
    }

    /// Every message in the journal, unpruned. For exports and tests only —
    /// the turn loop must use [`Self::load_history_messages`], which is windowed.
    pub fn load_raw_history_messages(&self) -> Vec<ChatMessage> {
        let content = match std::fs::read_to_string(&self.file_path) {
            Ok(c) => c,
            Err(_) => return Vec::new(),
        };
        content
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line.trim()).ok())
            .filter_map(|entry| Self::entry_to_message(&entry))
            .collect()
    }

    /// Number of real user turns in the whole journal.
    ///
    /// Byte-scanned without JSON parsing: the engine only needs this for the
    /// background-work cadence, and parsing every entry would reintroduce the
    /// per-turn cost this module just removed.
    pub fn count_user_turns(&self) -> usize {
        use std::io::{Read, Seek, SeekFrom};
        let mut file = match std::fs::File::open(&self.file_path) {
            Ok(f) => f,
            Err(_) => return 0,
        };
        if file.seek(SeekFrom::Start(0)).is_err() {
            return 0;
        }

        let mut count = 0usize;
        let mut leftover: Vec<u8> = Vec::new();
        let mut buf = vec![0u8; 256 * 1024];
        loop {
            let n = match file.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => n,
                Err(_) => break,
            };
            let mut data = std::mem::take(&mut leftover);
            data.extend_from_slice(&buf[..n]);
            // Only count complete lines so a chunk boundary cannot split a match.
            let end = match data.iter().rposition(|b| *b == b'\n') {
                Some(pos) => pos + 1,
                None => {
                    leftover = data;
                    continue;
                }
            };
            leftover = data[end..].to_vec();
            count += data[..end]
                .split(|b| *b == b'\n')
                .filter(|line| is_user_line(line))
                .count();
        }
        if is_user_line(&leftover) {
            count += 1;
        }
        count
    }

    /// Converts one journal entry into a chat message, or `None` for entries
    /// that are not part of the transcript (model changes, thinking levels, …).
    fn entry_to_message(entry: &Value) -> Option<ChatMessage> {
        if entry.get("type").and_then(|t| t.as_str()) != Some("message") {
            return None;
        }
        let msg = entry.get("message")?;
        let role = msg.get("role").and_then(|r| r.as_str()).unwrap_or("");

        match role {
            "user" => {
                let mut text_parts = Vec::new();
                let mut image_urls = Vec::new();
                if let Some(contents) = msg.get("content").and_then(|c| c.as_array()) {
                    for c in contents {
                        match c.get("type").and_then(|t| t.as_str()) {
                            Some("text") => {
                                if let Some(txt) = c.get("text").and_then(|t| t.as_str()) {
                                    text_parts.push(txt.to_string());
                                }
                            }
                            // Journaled image (D1c). Rebuilt as the very same
                            // `data:<mime>;base64,<payload>` URL the turn put on
                            // the wire, in the order the user attached them.
                            Some("image") => {
                                if let Some(url) = image_block_to_data_url(c) {
                                    image_urls.push(url);
                                }
                            }
                            _ => {}
                        }
                    }
                }
                if !image_urls.is_empty() {
                    // Same shape as the live request: images first, text last.
                    return Some(ChatMessage::user_with_image_urls(
                        text_parts.join("\n"),
                        image_urls,
                    ));
                }
                if text_parts.is_empty() {
                    None
                } else {
                    Some(ChatMessage::user(text_parts.join("\n")))
                }
            }

            "assistant" => {
                let mut text_parts = Vec::new();
                let mut reasoning_parts = Vec::new();
                let mut tool_calls = Vec::new();

                if let Some(contents) = msg.get("content").and_then(|c| c.as_array()) {
                    for c in contents {
                        let c_type = c.get("type").and_then(|t| t.as_str()).unwrap_or("");
                        if c_type == "text" {
                            if let Some(txt) = c.get("text").and_then(|t| t.as_str()) {
                                text_parts.push(txt.to_string());
                            }
                        } else if c_type == "thinking" || c_type == "reasoning" {
                            if let Some(txt) = c
                                .get("thinking")
                                .or_else(|| c.get("text"))
                                .or_else(|| c.get("reasoning"))
                                .and_then(|v| v.as_str())
                            {
                                reasoning_parts.push(txt.to_string());
                            }
                        } else if c_type == "toolCall" {
                            let id = c.get("id").and_then(|v| v.as_str()).unwrap_or("");
                            let name = c.get("name").and_then(|v| v.as_str()).unwrap_or("");
                            let args = c.get("arguments").cloned().unwrap_or(Value::Null);
                            let args_str = if args.is_string() {
                                args.as_str().unwrap().to_string()
                            } else {
                                serde_json::to_string(&args).unwrap_or_default()
                            };

                            tool_calls.push(ToolCall {
                                id: id.to_string(),
                                r#type: "function".to_string(),
                                function: FunctionCall {
                                    name: name.to_string(),
                                    arguments: args_str,
                                },
                            });
                        }
                    }
                }

                let mut chat_msg = ChatMessage::assistant(text_parts.join("\n"));
                if let Some(r) = msg
                    .get("reasoning_content")
                    .or_else(|| msg.get("reasoning"))
                    .and_then(|v| v.as_str())
                {
                    reasoning_parts.push(r.to_string());
                }
                if !reasoning_parts.is_empty() {
                    chat_msg.reasoning_content = Some(reasoning_parts.join("\n"));
                }
                if !tool_calls.is_empty() {
                    chat_msg.tool_calls = Some(tool_calls);
                }
                Some(chat_msg)
            }

            "toolResult" => {
                let tool_call_id = msg.get("toolCallId").and_then(|v| v.as_str()).unwrap_or("");
                let mut text_parts = Vec::new();

                if let Some(contents) = msg.get("content").and_then(|c| c.as_array()) {
                    for c in contents {
                        if c.get("type").and_then(|t| t.as_str()) == Some("text") {
                            if let Some(txt) = c.get("text").and_then(|t| t.as_str()) {
                                text_parts.push(txt.to_string());
                            }
                        }
                    }
                }
                let res_str = if text_parts.is_empty() {
                    "(no output)".to_string()
                } else {
                    text_parts.join("\n")
                };

                Some(ChatMessage::tool_result(tool_call_id, res_str))
            }

            _ => None,
        }
    }

    /// Full-fidelity reconstruction of a conversation from the journal alone
    /// (L2 context plane: the journal is the authority; pi/codex session
    /// stores are demotable caches). No digest truncation, no backend cache.
    ///
    /// Images are part of that fidelity: a turn journaled through
    /// [`Self::append_user_message_with_images`] replays as the same
    /// `image_url` parts (same mime types, same base64, same order) the model
    /// saw, so "what was in that screenshot?" survives a restart. A turn whose
    /// images were dropped by the caps replays as text — the drop was reported
    /// with a `warn!` when it happened.
    pub fn replay(&self) -> ConversationContext {
        let mut ctx = ConversationContext {
            messages: self.load_raw_history_messages(),
            ..Default::default()
        };
        let Ok(content) = std::fs::read_to_string(&self.file_path) else {
            return ctx;
        };
        for line in content.lines() {
            let Ok(entry) = serde_json::from_str::<Value>(line.trim()) else {
                continue;
            };
            ctx.entry_count += 1;
            let Some(message) = entry.get("message") else {
                continue;
            };
            match message.get("role").and_then(Value::as_str) {
                Some("assistant") => {
                    ctx.usage.assistant_messages += 1;
                    if let Some(model) = message.get("model").and_then(Value::as_str) {
                        if !ctx.usage.models_seen.iter().any(|m| m == model) {
                            ctx.usage.models_seen.push(model.to_string());
                        }
                    }
                    if let Some(usage) = message.get("usage") {
                        let get = |key: &str| {
                            usage.get(key).and_then(Value::as_u64).unwrap_or(0)
                        };
                        // `input` already excludes the cached portion (see
                        // append_assistant_message) so the sums stay
                        // double-count-free.
                        ctx.usage.input_tokens += get("input");
                        ctx.usage.output_tokens += get("output");
                        ctx.usage.cache_read_tokens += get("cacheRead");
                        ctx.usage.cache_write_tokens += get("cacheWrite");
                    }
                }
                Some("user") => ctx.usage.user_messages += 1,
                Some("toolResult") => ctx.usage.tool_results += 1,
                _ => {}
            }
        }
        ctx
    }

    /// The one line-writing core every writer funnels through.
    ///
    /// Prefer [`Self::append_entry`]; callers inside this module name
    /// themselves in `writer` so a refusal log says *who* tried to write a
    /// malformed entry (see the B3 note above).
    pub fn append_entry(&mut self, entry: &Value) -> Result<()> {
        self.append_entry_as("append_entry", entry)
    }

    fn append_entry_as(&mut self, writer: &'static str, entry: &Value) -> Result<()> {
        if let Err(rejection) = validate_entry(entry) {
            // Loud, and nothing is written: a line the readers cannot
            // interpret would be replayed by every future turn of this
            // session, so refusing beats persisting a permanently poisoned
            // context.
            error!(
                session = %self.session_id,
                writer,
                field = %rejection.field,
                "journal: refused a malformed entry ({}) — not writing it; it would be read \
                 back as an empty or garbled turn on every later replay",
                rejection.detail
            );
            return Err(anyhow::anyhow!(
                "journal entry rejected by {writer} in session {}: {rejection}",
                self.session_id
            ));
        }

        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.file_path)?;

        let line = serde_json::to_string(entry)?;
        writeln!(file, "{}", line)?;

        if let Some(id) = entry.get("id").and_then(|v| v.as_str()) {
            self.last_entry_id = Some(id.to_string());
        }

        Ok(())
    }

    pub fn append_user_message(&mut self, text: &str) -> Result<String> {
        self.append_user_message_with_images(text, &[])
    }

    /// Appends the user turn **together with the images it carried**, so
    /// [`Self::replay`] can rebuild the exact multimodal context the model saw.
    ///
    /// A text-only call writes byte-for-byte the entry `append_user_message`
    /// has always written: one `text` block and no new fields, so nothing about
    /// the common case changes (and no reader needs updating for it).
    ///
    /// A turn that carries images grows the same `content` array with
    /// `{"type":"image","mimeType":…,"data":<base64>}` blocks, images first and
    /// text last — the same order `ChatMessage::user_with_image_urls` puts them
    /// in on the wire, which is why replay reproduces the request exactly. The
    /// shape is the one the daemon already accepts on the way in
    /// (`openpi-daemon::prompt_images`) and the desktop already renders
    /// (`web/lib/helpers.ts::contentImages`), so this is an additive field, not
    /// a new format: an old journal has no image blocks and reads as before, and
    /// a reader that predates this change sees a block type it ignores.
    ///
    /// Images past [`MAX_JOURNAL_IMAGES_PER_TURN`] / [`MAX_JOURNAL_IMAGE_BYTES`]
    /// / [`MAX_JOURNAL_IMAGES_BYTES_PER_TURN`] are **dropped, one `warn!` each**,
    /// never truncated in place: half a base64 payload decodes to nothing, so a
    /// silent cut would turn "the picture is there" into "the picture is corrupt".
    pub fn append_user_message_with_images(
        &mut self,
        text: &str,
        images: &[TurnImage],
    ) -> Result<String> {
        let entry_id = Uuid::new_v4().simple().to_string()[..8].to_string();
        let now = Utc::now();

        let mut content: Vec<Value> = Vec::new();
        for image in self.journalable_images(images) {
            content.push(json!({
                "type": "image",
                "mimeType": image.media_type,
                "data": image.data_base64
            }));
        }
        content.push(json!({
            "type": "text",
            "text": text
        }));

        let entry = json!({
            "type": "message",
            "id": entry_id,
            "parentId": self.last_entry_id,
            "timestamp": now.to_rfc3339(),
            "message": {
                "role": "user",
                "content": content,
                "timestamp": now.timestamp_millis()
            }
        });

        self.append_entry_as("append_user_message", &entry)?;
        Ok(entry_id)
    }

    /// The images of one turn that fit in the journal, in the user's order.
    ///
    /// Rejected images are reported, not silently squeezed in: a journal entry
    /// that grew to tens of megabytes would push the oldest retained turn out of
    /// the tail window on every read, which is a much worse failure than a
    /// missing picture nobody was told about.
    fn journalable_images<'a>(&self, images: &'a [TurnImage]) -> Vec<&'a TurnImage> {
        let mut kept: Vec<&TurnImage> = Vec::new();
        let mut kept_bytes = 0usize;
        for (index, image) in images.iter().enumerate() {
            let bytes = image.data_base64.len();
            let reason = if kept.len() >= MAX_JOURNAL_IMAGES_PER_TURN {
                Some(format!(
                    "per-turn count cap ({} images)",
                    MAX_JOURNAL_IMAGES_PER_TURN
                ))
            } else if bytes == 0 {
                Some("empty payload".to_string())
            } else if image.media_type.trim().is_empty() {
                Some("missing mime type".to_string())
            } else if bytes > MAX_JOURNAL_IMAGE_BYTES {
                Some(format!(
                    "{} base64 bytes > per-image cap {}",
                    bytes, MAX_JOURNAL_IMAGE_BYTES
                ))
            } else if kept_bytes + bytes > MAX_JOURNAL_IMAGES_BYTES_PER_TURN {
                Some(format!(
                    "would exceed the per-turn cap of {} base64 bytes",
                    MAX_JOURNAL_IMAGES_BYTES_PER_TURN
                ))
            } else {
                None
            };
            match reason {
                Some(reason) => warn!(
                    session = %self.session_id,
                    image = index,
                    "journal: image not stored ({}) — it will be missing from replay; \
                     the model still saw it this turn",
                    reason
                ),
                None => {
                    kept_bytes += bytes;
                    kept.push(image);
                }
            }
        }
        if kept.len() < images.len() {
            warn!(
                session = %self.session_id,
                stored = kept.len(),
                offered = images.len(),
                bytes = kept_bytes,
                "journal: stored only part of this turn's images"
            );
        }
        kept
    }

    #[allow(clippy::too_many_arguments)]
    pub fn append_assistant_message(
        &mut self,
        text: &str,
        reasoning: &str,
        tool_calls: &[ToolCall],
        provider: &str,
        model: &str,
        input_tokens: usize,
        output_tokens: usize,
        cache_read_tokens: usize,
        cache_creation_tokens: usize,
        stop_reason: &str,
    ) -> Result<String> {
        let entry_id = Uuid::new_v4().simple().to_string()[..8].to_string();
        let now = Utc::now();

        let mut content = Vec::new();

        if !reasoning.is_empty() {
            content.push(json!({
                "type": "thinking",
                "thinking": reasoning
            }));
        }

        if !text.is_empty() {
            content.push(json!({
                "type": "text",
                "text": text
            }));
        }

        for tc in tool_calls {
            let parsed_args: Value = serde_json::from_str(&tc.function.arguments)
                .unwrap_or_else(|_| json!({ "raw": tc.function.arguments }));
            content.push(json!({
                "type": "toolCall",
                "id": tc.id,
                "name": tc.function.name,
                "arguments": parsed_args
            }));
        }

        let entry = json!({
            "type": "message",
            "id": entry_id,
            "parentId": self.last_entry_id,
            "timestamp": now.to_rfc3339(),
            "message": {
                "role": "assistant",
                "content": content,
                "api": "openai-completions",
                "provider": provider,
                "model": model,
                // `input` excludes the cached portion so the usage panel's
                // hit-rate (cacheRead / (input + cacheRead)) is not double-counted;
                // totalTokens stays the full prompt + completion.
                "usage": {
                    "input": input_tokens.saturating_sub(cache_read_tokens),
                    "output": output_tokens,
                    "cacheRead": cache_read_tokens,
                    "cacheWrite": cache_creation_tokens,
                    "totalTokens": input_tokens + output_tokens
                },
                "stopReason": stop_reason,
                "timestamp": now.timestamp_millis()
            }
        });

        self.append_entry_as("append_assistant_message", &entry)?;
        Ok(entry_id)
    }

    pub fn append_tool_result(
        &mut self,
        tool_call_id: &str,
        tool_name: &str,
        output: &str,
        is_error: bool,
    ) -> Result<String> {
        let entry_id = Uuid::new_v4().simple().to_string()[..8].to_string();
        let now = Utc::now();

        let entry = json!({
            "type": "message",
            "id": entry_id,
            "parentId": self.last_entry_id,
            "timestamp": now.to_rfc3339(),
            "message": {
                "role": "toolResult",
                "toolCallId": tool_call_id,
                "toolName": tool_name,
                "content": [
                    { "type": "text", "text": output }
                ],
                "isError": is_error,
                "timestamp": now.timestamp_millis()
            }
        });

        self.append_entry_as("append_tool_result", &entry)?;
        Ok(entry_id)
    }

    pub fn append_model_change(
        &mut self,
        provider: &str,
        model_id: &str,
        model_name: &str,
    ) -> Result<String> {
        let entry_id = Uuid::new_v4().simple().to_string()[..8].to_string();
        let now = Utc::now();

        let entry = json!({
            "type": "model_change",
            "id": entry_id,
            "parentId": self.last_entry_id,
            "timestamp": now.to_rfc3339(),
            "provider": provider,
            "modelId": model_id,
            "name": model_name
        });

        self.append_entry_as("append_model_change", &entry)?;
        Ok(entry_id)
    }

    pub fn append_thinking_level_change(&mut self, level: &str) -> Result<String> {
        let entry_id = Uuid::new_v4().simple().to_string()[..8].to_string();
        let now = Utc::now();

        let entry = json!({
            "type": "thinking_level_change",
            "id": entry_id,
            "parentId": self.last_entry_id,
            "timestamp": now.to_rfc3339(),
            "thinkingLevel": level
        });

        self.append_entry_as("append_thinking_level_change", &entry)?;
        Ok(entry_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_prune_history_messages_turn_slicing() {
        let mut raw = Vec::new();
        // Create 10 user turns, each with an assistant tool call and tool result
        for i in 1..=10 {
            raw.push(ChatMessage::user(format!("User turn {}", i)));
            let mut asst = ChatMessage::assistant(format!("Assistant step {}", i));
            asst.tool_calls = Some(vec![ToolCall {
                id: format!("call_{}", i),
                r#type: "function".to_string(),
                function: FunctionCall {
                    name: "read".to_string(),
                    arguments: "{}".to_string(),
                },
            }]);
            raw.push(asst);
            raw.push(ChatMessage::tool_result(
                format!("call_{}", i),
                format!("Output {}", i),
            ));
        }

        assert_eq!(raw.len(), 30);
        let pruned = SessionJournal::prune_history_messages(raw, 4);

        // Retains 4 turns: turns 7, 8, 9, 10 => 12 messages
        assert_eq!(pruned.len(), 12);
        assert_eq!(pruned[0].role, "user");
        if let Some(crate::protocol::ChatContent::Text(ref txt)) = pruned[0].content {
            assert_eq!(txt, "User turn 7");
        } else {
            panic!("Expected text content");
        }
    }

    #[test]
    fn test_prune_history_messages_tool_truncation() {
        let mut raw = Vec::new();
        let giant_output = "A".repeat(3000);

        // Turn 1: has giant tool output
        raw.push(ChatMessage::user("Turn 1"));
        raw.push(ChatMessage::assistant("Running tool"));
        raw.push(ChatMessage::tool_result("call_1", &giant_output));

        // Turn 2: has giant tool output
        raw.push(ChatMessage::user("Turn 2"));
        raw.push(ChatMessage::assistant("Running tool"));
        raw.push(ChatMessage::tool_result("call_2", &giant_output));

        // Turn 3 (recent turn): has giant tool output
        raw.push(ChatMessage::user("Turn 3"));
        raw.push(ChatMessage::assistant("Running tool"));
        raw.push(ChatMessage::tool_result("call_3", &giant_output));

        // Turn 4 (most recent turn): has giant tool output
        raw.push(ChatMessage::user("Turn 4"));
        raw.push(ChatMessage::assistant("Running tool"));
        raw.push(ChatMessage::tool_result("call_4", &giant_output));

        let pruned = SessionJournal::prune_history_messages(raw, 5);
        assert_eq!(pruned.len(), 12);

        // Turn 1 tool result (idx 2) is older than the last 2 turns, should be truncated
        if let Some(crate::protocol::ChatContent::Text(ref txt)) = pruned[2].content {
            assert!(txt.len() < 3000);
            assert!(txt.contains("已自动截断"));
        } else {
            panic!("Expected text content");
        }

        // Turn 4 tool result (idx 11, most recent turn) should retain full output
        if let Some(crate::protocol::ChatContent::Text(ref txt)) = pruned[11].content {
            assert_eq!(txt.len(), 3000);
        } else {
            panic!("Expected text content");
        }
    }

    #[test]
    fn test_prune_history_messages_bounds_a_single_tool_heavy_turn() {
        // One turn with 40 tool results of 3,000 chars each = 120,000 chars, far
        // past the 48,000 budget. Previously only the per-message cap applied, so
        // the whole turn sailed through and real requests ballooned to 25k-42k
        // tokens. The total budget must now shrink it within a single turn.
        let mut raw = Vec::new();
        raw.push(ChatMessage::user("do a big task"));
        for i in 0..40 {
            let mut asst = ChatMessage::assistant("");
            asst.tool_calls = Some(vec![ToolCall {
                id: format!("call_{}", i),
                r#type: "function".to_string(),
                function: FunctionCall {
                    name: "bash".to_string(),
                    arguments: "{}".to_string(),
                },
            }]);
            raw.push(asst);
            raw.push(ChatMessage::tool_result(
                format!("call_{}", i),
                "Z".repeat(3000),
            ));
        }

        let pruned = SessionJournal::prune_history_messages(raw, 5);
        let total: usize = pruned
            .iter()
            .map(|m| match &m.content {
                Some(crate::protocol::ChatContent::Text(t)) => t.chars().count(),
                _ => 0,
            })
            .sum();
        assert!(
            total <= 48_000,
            "a single tool-heavy turn must respect the 48k budget, got {}",
            total
        );
    }

    fn write_call(id: &str, path: &str, body_len: usize) -> ChatMessage {
        let mut asst = ChatMessage::assistant("");
        asst.tool_calls = Some(vec![ToolCall {
            id: id.to_string(),
            r#type: "function".to_string(),
            function: FunctionCall {
                name: "write".to_string(),
                arguments: json!({
                    "path": path,
                    "content": "B".repeat(body_len),
                })
                .to_string(),
            },
        }]);
        asst
    }

    #[test]
    fn test_prune_bounds_write_arguments() {
        // The `db2133cc` shape: 270,723 characters of assistant messages, almost
        // all of it `write` call arguments. The budget counted only `content`, so
        // every one of these was invisible and the request reached 78k tokens.
        let mut raw = Vec::new();
        raw.push(ChatMessage::user("write a lot of files"));
        for i in 0..20 {
            raw.push(write_call(
                &format!("call_{i}"),
                &format!("/tmp/f{i}.txt"),
                15_000,
            ));
            raw.push(ChatMessage::tool_result(format!("call_{i}"), "ok"));
        }
        raw.push(ChatMessage::user("now summarize"));

        let pruned = SessionJournal::prune_history_messages(raw, 5);
        let total: usize = pruned.iter().map(message_chars).sum();
        assert!(
            total <= MAX_TOTAL_CHARS,
            "write arguments must count against the budget, got {total} chars"
        );

        // The file paths must survive so the model still knows what it did.
        let kept_path = pruned.iter().any(|m| {
            m.tool_calls.as_ref().is_some_and(|calls| {
                calls
                    .iter()
                    .any(|c| c.function.arguments.contains("/tmp/f0.txt"))
            })
        });
        assert!(kept_path, "the path field must not be folded away");

        // ...and every argument payload must still be valid JSON.
        for m in &pruned {
            for call in m.tool_calls.iter().flatten() {
                let parsed: Result<Value, _> = serde_json::from_str(&call.function.arguments);
                assert!(parsed.is_ok(), "folded arguments must stay valid JSON");
            }
        }
    }

    #[test]
    fn test_prune_keeps_the_live_turn_write_arguments() {
        // The newest turn is what the model is working on right now: a payload
        // that fits the budget must not be folded out from under it.
        let raw = vec![
            ChatMessage::user("write one file"),
            write_call("call_live", "/tmp/live.txt", 8_000),
        ];

        let pruned = SessionJournal::prune_history_messages(raw, 5);
        let body_kept = pruned.iter().any(|m| {
            m.tool_calls.as_ref().is_some_and(|calls| {
                calls
                    .iter()
                    .any(|c| c.function.arguments.contains(&"B".repeat(8_000)))
            })
        });
        assert!(body_kept, "the live turn's arguments must survive intact");
    }

    #[test]
    fn test_shrink_arguments_keeps_json_and_small_fields() {
        let raw = json!({
            "path": "/tmp/keep.txt",
            "content": "C".repeat(9_000),
            "nested": { "note": "D".repeat(3_000) },
        })
        .to_string();

        let shrunk = shrink_arguments(&raw, ARG_STRING_KEEP).expect("must shrink");
        assert!(shrunk.len() < raw.len() / 2, "payload must actually shrink");
        let v: Value = serde_json::from_str(&shrunk).expect("must stay valid JSON");
        assert_eq!(v["path"], "/tmp/keep.txt");
        assert!(v["nested"]["note"].as_str().unwrap().contains("已省略"));
    }

    #[test]
    fn test_shrink_arguments_is_a_noop_for_small_payloads() {
        let raw = json!({ "path": "/tmp/small.txt", "content": "hi" }).to_string();
        assert!(shrink_arguments(&raw, ARG_STRING_KEEP).is_none());
    }

    #[test]
    fn test_shrink_message_reasoning_folds_only_oversized() {
        let mut big = ChatMessage::assistant("answer");
        big.reasoning_content = Some("R".repeat(9_000));
        assert!(shrink_message_reasoning(&mut big, ARG_STRING_KEEP));
        let folded = big.reasoning_content.clone().unwrap();
        assert!(folded.contains("已省略 9000 字符"), "got {folded}");
        assert!(folded.chars().count() < 60, "marker must be short");

        // Idempotent: a second pass finds nothing left to fold.
        assert!(!shrink_message_reasoning(&mut big, ARG_STRING_KEEP));

        let mut small = ChatMessage::assistant("answer");
        small.reasoning_content = Some("short thought".into());
        assert!(!shrink_message_reasoning(&mut small, ARG_STRING_KEEP));
    }

    #[test]
    fn test_prune_bounds_reasoning_and_keeps_the_live_turn() {
        // Reasoning is resent on every call in a turn and reached 98,143 chars
        // in one measured turn; it must count against the budget.
        let mut raw = Vec::new();
        for i in 0..8 {
            raw.push(ChatMessage::user(format!("step {i}")));
            let mut asst = ChatMessage::assistant("ok");
            asst.reasoning_content = Some("T".repeat(20_000));
            raw.push(asst);
        }

        let pruned = SessionJournal::prune_history_messages(raw, 5);
        let total: usize = pruned.iter().map(message_chars).sum();
        assert!(
            total <= MAX_TOTAL_CHARS,
            "reasoning must count against the budget, got {total} chars"
        );

        // The newest assistant message keeps its reasoning intact.
        let last_reasoning = pruned
            .iter()
            .rev()
            .find_map(|m| m.reasoning_content.as_ref())
            .expect("reasoning present");
        assert_eq!(
            last_reasoning.chars().count(),
            20_000,
            "the live turn's reasoning must survive"
        );
    }

    #[test]
    fn test_prune_folds_reasoning_that_alone_blows_the_budget() {
        // One turn, no tool results: the only thing left to shrink is reasoning,
        // so the budget loop has to reach it instead of spinning.
        let mut raw = vec![ChatMessage::user("think hard")];
        let mut asst = ChatMessage::assistant("done");
        asst.reasoning_content = Some("T".repeat(120_000));
        raw.push(asst);

        let pruned = SessionJournal::prune_history_messages(raw, 5);
        let total: usize = pruned.iter().map(message_chars).sum();
        assert!(
            total <= MAX_TOTAL_CHARS,
            "reasoning alone must be folded to fit, got {total} chars"
        );
        assert!(pruned[1]
            .reasoning_content
            .as_ref()
            .unwrap()
            .contains("已省略"));
    }

    // ── Bounded tail reads + compaction digest ────────────────────────────

    fn temp_journal(name: &str) -> SessionJournal {
        let dir = std::env::temp_dir().join(format!("openpi-journal-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        SessionJournal {
            session_id: name.to_string(),
            file_path: dir.join(format!("{}.jsonl", name)),
            last_entry_id: None,
        }
    }

    fn append_turn(journal: &mut SessionJournal, n: usize, answer: &str) {
        journal
            .append_user_message(&format!("user turn {} asks for {}", n, answer))
            .unwrap();
        journal
            .append_assistant_message(answer, "", &[], "自建", "test-model", 1, 1, 0, 0, "stop")
            .unwrap();
    }

    #[test]
    fn tail_scan_cuts_to_the_requested_turn_count() {
        let mut journal = temp_journal("tail-scan");
        for n in 1..=8 {
            append_turn(&mut journal, n, &format!("answer-{n}"));
        }

        let (lines, region_start) = scan_tail_lines(&journal.file_path, 3);
        let users = lines.iter().filter(|(_, l)| is_user_line(l)).count();
        assert_eq!(users, 3, "exactly the requested newest turns");
        assert!(
            region_start > 0,
            "the cut turn starts mid-file, so older turns fall back to the digest"
        );
        // The offset must be exact: it addresses the start of the retained turn.
        let raw = std::fs::read(&journal.file_path).unwrap();
        assert_eq!(&raw[region_start as usize..region_start as usize + 2], b"{\"");
        let _ = std::fs::remove_dir_all(journal.file_path.parent().unwrap());
    }

    #[test]
    fn tail_scan_grows_the_window_for_a_giant_turn() {
        let mut journal = temp_journal("tail-scan-big");
        append_turn(&mut journal, 1, &"x".repeat(600 * 1024));
        append_turn(&mut journal, 2, "second");
        append_turn(&mut journal, 3, "third");

        // 512 KB cannot reach back to turn 1, so the scan has to widen.
        let (lines, region_start) = scan_tail_lines(&journal.file_path, 3);
        let users = lines.iter().filter(|(_, l)| is_user_line(l)).count();
        assert_eq!(users, 3, "window grew until the oldest turn was included");
        assert_eq!(region_start, 0, "turn 1 begins at byte 0");
        let _ = std::fs::remove_dir_all(journal.file_path.parent().unwrap());
    }

    #[test]
    fn last_entry_id_is_recovered_from_the_tail() {
        let mut journal = temp_journal("tail-id");
        append_turn(&mut journal, 1, "only");
        let expected = journal.last_entry_id.clone();
        assert!(expected.is_some());

        let reopened = SessionJournal::open(&journal.session_id);
        let _ = reopened; // open() resolves the real sessions dir; check the helper instead
        assert_eq!(last_entry_id_tail(&journal.file_path), expected);
        let _ = std::fs::remove_dir_all(journal.file_path.parent().unwrap());
    }

    #[test]
    fn pruned_turns_become_a_digest_instead_of_vanishing() {
        let mut journal = temp_journal("digest");
        for n in 1..=8 {
            append_turn(&mut journal, n, &format!("answer-{n}"));
        }

        let history = journal.load_history_messages();
        assert!(
            is_history_digest(&history[0]),
            "first message must be the compaction digest"
        );
        let digest = match &history[0].content {
            Some(crate::protocol::ChatContent::Text(t)) => t.clone(),
            _ => panic!("digest must be text"),
        };
        assert!(
            digest.contains("user turn 1 asks for answer-1"),
            "the oldest turn must survive as a digest line: {digest}"
        );
        assert!(digest.contains("user turn 3 asks"), "all dropped turns are summarised: {digest}");
        assert!(
            !digest.contains("user turn 4 asks"),
            "retained turns must not be duplicated in the digest"
        );
        assert!(digest.contains(journal.file_path.to_string_lossy().as_ref()));

        let user_turns = history
            .iter()
            .filter(|m| m.role == "user" && !is_history_digest(m))
            .count();
        assert_eq!(user_turns, 5, "window keeps the newest five turns");
        let _ = std::fs::remove_dir_all(journal.file_path.parent().unwrap());
    }

    #[test]
    fn short_sessions_get_no_digest_message() {
        let mut journal = temp_journal("no-digest");
        for n in 1..=3 {
            append_turn(&mut journal, n, "ok");
        }
        let history = journal.load_history_messages();
        assert!(
            !history.iter().any(is_history_digest),
            "three turns fit in the window, nothing to compact"
        );
        assert_eq!(history.iter().filter(|m| m.role == "user").count(), 3);
        let _ = std::fs::remove_dir_all(journal.file_path.parent().unwrap());
    }

    #[test]
    fn digest_stays_within_its_character_budget() {
        let mut journal = temp_journal("digest-budget");
        for n in 1..=40 {
            append_turn(&mut journal, n, &"y".repeat(400));
        }
        let history = journal.load_history_messages();
        let digest = match &history[0].content {
            Some(crate::protocol::ChatContent::Text(t)) => t.clone(),
            _ => panic!("digest must be text"),
        };
        assert!(
            digest.chars().count() <= DIGEST_MAX_CHARS + 400,
            "digest must stay bounded, got {}",
            digest.chars().count()
        );
        assert!(digest.contains("条要点") || digest.contains("从略"));
        let _ = std::fs::remove_dir_all(journal.file_path.parent().unwrap());
    }

    #[test]
    fn count_user_turns_scans_the_whole_journal() {
        let mut journal = temp_journal("count-turns");
        for n in 1..=9 {
            append_turn(&mut journal, n, "ok");
        }
        assert_eq!(journal.count_user_turns(), 9);
        let _ = std::fs::remove_dir_all(journal.file_path.parent().unwrap());
    }
    // ── D1c: images in the journal ────────────────────────────────────────

    fn image(media_type: &str, data: &str) -> TurnImage {
        TurnImage {
            media_type: media_type.to_string(),
            data_base64: data.to_string(),
        }
    }

    fn png(data: &str) -> TurnImage {
        image("image/png", data)
    }

    /// The `image_url` parts a replayed (or live) message carries, in order.
    fn image_urls(msg: &ChatMessage) -> Vec<String> {
        match &msg.content {
            Some(crate::protocol::ChatContent::Parts(parts)) => parts
                .iter()
                .filter_map(|part| match part {
                    crate::protocol::ChatContentPart::ImageUrl { image_url } => {
                        Some(image_url.url.clone())
                    }
                    _ => None,
                })
                .collect(),
            _ => Vec::new(),
        }
    }

    fn text_of(msg: &ChatMessage) -> String {
        match &msg.content {
            Some(crate::protocol::ChatContent::Text(t)) => t.clone(),
            Some(crate::protocol::ChatContent::Parts(parts)) => parts
                .iter()
                .filter_map(|part| match part {
                    crate::protocol::ChatContentPart::Text { text, .. } => Some(text.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n"),
            None => String::new(),
        }
    }

    /// The shape under test; identity/time fields are not what we compare.
    fn without_identity(mut entry: Value) -> Value {
        let obj = entry.as_object_mut().unwrap();
        for key in ["id", "parentId", "timestamp"] {
            obj.remove(key);
        }
        if let Some(message) = obj.get_mut("message").and_then(|m| m.as_object_mut()) {
            message.remove("timestamp");
        }
        entry
    }
    #[test]
    fn journaled_images_replay_byte_identically_in_order() {
        // The point of D1c: after a restart the replayed turn must be the request
        // the model actually saw — same two pictures, same order, same bytes —
        // so "第二行写的是什么" is answerable again.
        let mut journal = temp_journal("images-roundtrip");
        let shots = [
            png("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="),
            image("image/jpeg", "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8U"),
        ];
        journal
            .append_user_message_with_images("这两张图里第二行写的是什么？", &shots)
            .unwrap();

        let ctx = journal.replay();
        let user = ctx
            .messages
            .iter()
            .find(|m| m.role == "user")
            .expect("the user turn must replay");

        assert_eq!(
            image_urls(user),
            vec![shots[0].data_url(), shots[1].data_url()],
            "both images, original order, original base64"
        );
        assert_eq!(text_of(user), "这两张图里第二行写的是什么？");
        // Byte-identical to the message the live turn put on the wire.
        let live = ChatMessage::user_with_image_urls(
            "这两张图里第二行写的是什么？",
            vec![shots[0].data_url(), shots[1].data_url()],
        );
        assert_eq!(
            serde_json::to_value(user).unwrap(),
            serde_json::to_value(&live).unwrap(),
            "replay must rebuild the exact multimodal message"
        );
        // The text stays the last part (prompt-cache breakpoints hang off it).
        match user.content.as_ref().unwrap() {
            crate::protocol::ChatContent::Parts(parts) => assert!(matches!(
                parts.last(),
                Some(crate::protocol::ChatContentPart::Text { .. })
            )),
            _ => panic!("images must produce a parts message"),
        }
        let _ = std::fs::remove_dir_all(journal.file_path.parent().unwrap());
    }

    #[test]
    fn text_only_turns_keep_the_old_entry_shape() {
        // No schema churn for the common case: both entry points write the same
        // line, and the content is the single text block it always was.
        let mut journal = temp_journal("images-text-only");
        journal.append_user_message("hello").unwrap();
        journal
            .append_user_message_with_images("hello", &[])
            .unwrap();

        let raw = std::fs::read_to_string(&journal.file_path).unwrap();
        let lines: Vec<Value> = raw
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(
            lines[0]["message"]["content"],
            json!([{ "type": "text", "text": "hello" }])
        );
        assert!(
            !raw.contains("mimeType"),
            "a text-only journal must not grow image fields"
        );
        assert_eq!(
            without_identity(lines[0].clone()),
            without_identity(lines[1].clone()),
            "append_user_message and append_user_message_with_images(&[]) must agree"
        );

        // And it replays as a plain string, exactly as before.
        let ctx = journal.replay();
        let user = ctx.messages.iter().find(|m| m.role == "user").unwrap();
        assert_eq!(
            serde_json::to_value(user).unwrap()["content"],
            json!("hello")
        );
        let _ = std::fs::remove_dir_all(journal.file_path.parent().unwrap());
    }


    #[test]
    fn image_turns_survive_the_live_history_window() {
        // Not just `replay()`: the turn loop reads `load_history_messages`, so
        // the images have to come back through the windowed tail scan too.
        let mut journal = temp_journal("images-window");
        let shot = png(&"QUJD".repeat(400));
        journal
            .append_user_message_with_images("看这张截图", std::slice::from_ref(&shot))
            .unwrap();
        journal
            .append_assistant_message("看清了", "", &[], "自建", "test-model", 1, 1, 0, 0, "stop")
            .unwrap();
        append_turn(&mut journal, 2, "second");

        let history = journal.load_history_messages();
        let user = history
            .iter()
            .find(|m| m.role == "user" && text_of(m) == "看这张截图")
            .expect("the image turn must still be in the window");
        assert_eq!(image_urls(user), vec![shot.data_url()]);
        let _ = std::fs::remove_dir_all(journal.file_path.parent().unwrap());
    }

    #[test]
    fn oversized_image_is_dropped_whole_never_truncated() {
        // Half a base64 payload decodes to nothing, so the cap must reject the
        // image outright. The journal also has to stay bounded (no 2 MiB line).
        let mut journal = temp_journal("images-too-big");
        let huge = png(&"A".repeat(MAX_JOURNAL_IMAGE_BYTES + 8));
        let ok = png("QUJD");
        journal
            .append_user_message_with_images("一张太大一张正常", &[huge, ok.clone()])
            .unwrap();

        let ctx = journal.replay();
        let user = ctx.messages.iter().find(|m| m.role == "user").unwrap();
        assert_eq!(
            image_urls(user),
            vec![ok.data_url()],
            "only the image that fits is journaled, byte-identical"
        );
        let size = std::fs::metadata(&journal.file_path).unwrap().len();
        assert!(
            size < MAX_JOURNAL_IMAGE_BYTES as u64,
            "an oversized image must not be written at all, journal is {size} bytes"
        );
        let _ = std::fs::remove_dir_all(journal.file_path.parent().unwrap());
    }

    #[test]
    fn images_past_the_count_cap_are_dropped_in_order() {
        let mut journal = temp_journal("images-count-cap");
        let shots: Vec<TurnImage> = (0..MAX_JOURNAL_IMAGES_PER_TURN + 2)
            .map(|i| png(&format!("PAYLOAD{i}")))
            .collect();
        journal
            .append_user_message_with_images("六张图", &shots)
            .unwrap();

        let ctx = journal.replay();
        let user = ctx.messages.iter().find(|m| m.role == "user").unwrap();
        let expected: Vec<String> = shots
            .iter()
            .take(MAX_JOURNAL_IMAGES_PER_TURN)
            .map(TurnImage::data_url)
            .collect();
        assert_eq!(
            image_urls(user),
            expected,
            "the first {} images are kept, the rest are reported and dropped",
            MAX_JOURNAL_IMAGES_PER_TURN
        );
        let _ = std::fs::remove_dir_all(journal.file_path.parent().unwrap());
    }

    #[test]
    fn images_past_the_per_turn_byte_cap_are_dropped() {
        // Three images that each pass the per-image cap but together blow the
        // per-turn budget: the third must be reported, not squeezed in.
        let mut journal = temp_journal("images-turn-cap");
        let each = MAX_JOURNAL_IMAGE_BYTES;
        let shots: Vec<TurnImage> = (0..3).map(|_| png(&"B".repeat(each))).collect();
        journal
            .append_user_message_with_images("三张巨图", &shots)
            .unwrap();

        let ctx = journal.replay();
        let user = ctx.messages.iter().find(|m| m.role == "user").unwrap();
        let urls = image_urls(user);
        assert_eq!(urls.len(), 2, "only two fit in the per-turn byte budget");
        assert_eq!(urls[0], shots[0].data_url());
        assert_eq!(urls[1], shots[1].data_url());
        let size = std::fs::metadata(&journal.file_path).unwrap().len();
        assert!(
            size as usize <= MAX_JOURNAL_IMAGES_BYTES_PER_TURN + 4096,
            "one turn must not exceed the per-turn cap, journal is {size} bytes"
        );
        let _ = std::fs::remove_dir_all(journal.file_path.parent().unwrap());
    }

    #[test]
    fn legacy_entries_without_images_still_replay() {
        // The migration is additive: a journal written before D1c has no image
        // blocks and must keep replaying next to new entries. The legacy line
        // below is what `append_user_message` used to write, byte for byte.
        let mut journal = temp_journal("images-legacy");
        let legacy = json!({
            "type": "message",
            "id": "legacy01",
            "parentId": Value::Null,
            "timestamp": "2026-01-01T00:00:00+00:00",
            "message": {
                "role": "user",
                "content": [{ "type": "text", "text": "老会话里的纯文本问题" }],
                "timestamp": 1767225600000i64
            }
        });
        std::fs::write(
            &journal.file_path,
            format!("{}\n", serde_json::to_string(&legacy).unwrap()),
        )
        .unwrap();

        let shot = png("QUJD");
        journal
            .append_user_message_with_images("新会话里的截图", std::slice::from_ref(&shot))
            .unwrap();

        let ctx = journal.replay();
        assert_eq!(ctx.usage.user_messages, 2);
        let users: Vec<&ChatMessage> = ctx.messages.iter().filter(|m| m.role == "user").collect();
        assert_eq!(
            serde_json::to_value(users[0]).unwrap()["content"],
            json!("老会话里的纯文本问题"),
            "an entry with no image blocks still reads as plain text"
        );
        assert_eq!(image_urls(users[1]), vec![shot.data_url()]);
        let _ = std::fs::remove_dir_all(journal.file_path.parent().unwrap());
    }

    #[test]
    fn an_image_turn_never_disappears_from_the_digest() {
        // `digest_line` used to read only `Text` content, so an image turn was
        // skipped entirely — the user's instruction vanished from the summary.
        let msg = ChatMessage::user_with_image_urls(
            "第二行是什么？",
            vec![
                "data:image/png;base64,QUJD".to_string(),
                "data:image/png;base64,REVG".to_string(),
            ],
        );
        let line = digest_line(&msg).expect("an image turn must produce a digest line");
        assert!(line.contains("第二行是什么？"));
        assert!(line.contains("含 2 张图片"));
        // Text-only lines stay byte-identical to before.
        assert_eq!(digest_line(&ChatMessage::user("hi")).unwrap(), "· 用户：hi");
    }

    #[test]
    fn an_images_base64_never_counts_as_context_chars() {
        // A 2 MiB screenshot is ~2M characters but only ~1–1.5k tokens: charging
        // the base64 would evict every older turn the moment one arrived.
        let big = ChatMessage::user_with_image_urls(
            "x",
            vec![format!(
                "data:image/png;base64,{}",
                "A".repeat(2 * 1024 * 1024)
            )],
        );
        assert_eq!(message_chars(&big), 1 + IMAGE_CHAR_EQUIVALENT);
    }
}

#[cfg(test)]
mod replay_tests {
    use super::*;

    /// Redirects OPENPI_DIR to a fresh temp dir so the test is idempotent —
    /// journal files must never accumulate in the real ~/.openpi across runs.
    fn temp_journal(tag: &str) -> SessionJournal {
        let dir = std::env::temp_dir().join(format!(
            "openpi-replay-{}-{}-{}",
            tag,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::env::set_var("OPENPI_DIR", &dir);
        SessionJournal::open(&format!("replay-{}-{}", tag, std::process::id()))
    }

    #[test]
    fn replay_rebuilds_messages_usage_and_model_history_from_the_journal_alone() {
        let mut journal = temp_journal("full");
        journal.append_user_message("fix the bug").unwrap();
        journal
            .append_assistant_message(
                "done",
                "thinking out loud",
                &[],
                "selfhosted",
                "gemini-3.8-flash-high",
                100,
                50,
                20,
                10,
                "stop",
            )
            .unwrap();
        journal
            .append_tool_result("call-1", "bash", "ok", false)
            .unwrap();

        let ctx = journal.replay();
        assert!(ctx.messages.len() >= 3, "user + assistant + toolResult replayed");
        assert_eq!(ctx.usage.user_messages, 1);
        assert_eq!(ctx.usage.assistant_messages, 1);
        assert_eq!(ctx.usage.tool_results, 1);
        // input excludes the cached portion (100 - 20).
        assert_eq!(ctx.usage.input_tokens, 80);
        assert_eq!(ctx.usage.output_tokens, 50);
        assert_eq!(ctx.usage.cache_read_tokens, 20);
        assert_eq!(ctx.usage.cache_write_tokens, 10);
        assert_eq!(ctx.usage.models_seen, vec!["gemini-3.8-flash-high"]);
    }

    #[test]
    fn replay_of_an_empty_session_is_an_empty_context() {
        let journal = temp_journal("empty");
        let ctx = journal.replay();
        assert!(ctx.messages.is_empty());
        assert_eq!(ctx.entry_count, 0);
        assert_eq!(ctx.usage, UsageSummary::default());
    }
}

/// B3: the write boundary (`append_entry` / `append_entry_as`) is the one place
/// the three writers funnel through, so it is where the schema is enforced.
///
/// These tests build their entries by **asking the writers**, not by hand: the
/// point of the contract is that codex, pi and native keep producing entries
/// the readers can interpret, so a future writer change that breaks one of them
/// fails here (at the write, with a named field) instead of three turns later
/// as a mysteriously empty context.
#[cfg(test)]
mod write_boundary_tests {
    use super::*;

    fn temp_journal(name: &str) -> SessionJournal {
        let dir = std::env::temp_dir().join(format!("openpi-write-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        SessionJournal {
            session_id: name.to_string(),
            file_path: dir.join(format!("{}.jsonl", name)),
            last_entry_id: None,
        }
    }

    fn cleanup(journal: &SessionJournal) {
        let _ = std::fs::remove_dir_all(journal.file_path.parent().unwrap());
    }

    fn lines(journal: &SessionJournal) -> Vec<Value> {
        std::fs::read_to_string(&journal.file_path)
            .unwrap_or_default()
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .collect()
    }

    fn png(data: &str) -> TurnImage {
        TurnImage {
            media_type: "image/png".to_string(),
            data_base64: data.to_string(),
        }
    }

    fn tool_call() -> ToolCall {
        ToolCall {
            id: "call_1".to_string(),
            r#type: "function".to_string(),
            function: FunctionCall {
                name: "bash".to_string(),
                arguments: "{\"command\":\"ls\"}".to_string(),
            },
        }
    }

    /// One entry of every shape the three writers really produce, written
    /// through the public API (so nothing here can drift from the writers).
    fn write_one_of_each(journal: &mut SessionJournal) -> Vec<Value> {
        // native: the loop's user turn, text-only and with an attachment.
        journal.append_user_message("跑一下 ls").unwrap();
        journal
            .append_user_message_with_images("这张截图里第二行是什么？", &[png("QUJD")])
            .unwrap();
        // native: a tool-use step — no text, only a tool call.
        journal
            .append_assistant_message(
                "",
                "",
                &[tool_call()],
                "自建",
                "gemini-3.8-flash-high",
                10,
                5,
                0,
                0,
                "toolUse",
            )
            .unwrap();
        // native / codex: the answer itself.
        journal
            .append_assistant_message(
                "已执行",
                "",
                &[],
                "自建",
                "gemini-3.8-flash-high",
                10,
                5,
                2,
                1,
                "stop",
            )
            .unwrap();
        // native / codex / pi: a tool result, here with empty output.
        journal
            .append_tool_result("call_1", "bash", "", false)
            .unwrap();
        // pi: thinking + text arriving in one `message_end`.
        journal
            .append_assistant_message("hi there", "plan", &[], "自建", "m", 11, 3, 2, 0, "stop")
            .unwrap();
        // bookkeeping the daemon writes.
        journal
            .append_model_change("自建", "gemini-3.8-flash-high", "Gemini")
            .unwrap();
        journal.append_thinking_level_change("high").unwrap();
        lines(journal)
    }

    #[test]
    fn entries_from_every_writer_shape_pass_the_contract() {
        let mut journal = temp_journal("valid");
        let written = write_one_of_each(&mut journal);
        assert_eq!(
            written.len(),
            8,
            "a real writer produced an entry that was refused: {written:#?}"
        );
        for (index, entry) in written.iter().enumerate() {
            validate_entry(entry).unwrap_or_else(|rejection| {
                panic!("entry {index} written by a real writer is invalid: {rejection}")
            });
        }
        // The readers confirm it: nothing the writers produce is dropped.
        let ctx = journal.replay();
        assert_eq!(ctx.entry_count, 8);
        assert_eq!(ctx.usage.user_messages, 2);
        assert_eq!(ctx.usage.assistant_messages, 3);
        assert_eq!(ctx.usage.tool_results, 1);
        assert_eq!(ctx.messages.len(), 6, "the two bookkeeping lines are not turns");
        cleanup(&journal);
    }

    #[test]
    fn each_malformed_shape_is_refused_with_the_offending_field_named() {
        let mut journal = temp_journal("malformed");
        let written = write_one_of_each(&mut journal);
        let user = written[0].clone();
        let with_image = written[1].clone();
        let answer = written[3].clone();
        let tool_result = written[4].clone();

        let mut cases: Vec<(&str, Value, &str)> = Vec::new();

        let mut wrong_type = user.clone();
        wrong_type["type"] = json!("mesage");
        cases.push(("a typo'd `type`", wrong_type, "type"));

        let mut no_id = user.clone();
        no_id.as_object_mut().unwrap().remove("id");
        cases.push(("an entry without `id`", no_id, "id"));

        let mut numeric_timestamp = user.clone();
        numeric_timestamp["timestamp"] = json!(1767225600000i64);
        cases.push(("a non-string timestamp", numeric_timestamp, "timestamp"));

        let mut no_role = user.clone();
        no_role["message"].as_object_mut().unwrap().remove("role");
        cases.push(("a message without `role`", no_role, "message.role"));

        let mut foreign_role = user.clone();
        foreign_role["message"]["role"] = json!("system");
        cases.push((
            "a role no reader handles",
            foreign_role,
            "message.role",
        ));

        let mut string_content = user.clone();
        string_content["message"]["content"] = json!("跑一下 ls");
        cases.push((
            "a `content` that is not an array of blocks",
            string_content,
            "message.content",
        ));

        let mut block_without_type = user.clone();
        block_without_type["message"]["content"][0]
            .as_object_mut()
            .unwrap()
            .remove("type");
        cases.push((
            "a content block without `type`",
            block_without_type,
            "message.content[0].type",
        ));

        let mut nothing_to_replay = user.clone();
        nothing_to_replay["message"]["content"] = json!([]);
        cases.push((
            "a user turn with nothing to replay",
            nothing_to_replay,
            "message.content",
        ));

        let mut image_without_data = with_image.clone();
        image_without_data["message"]["content"][0]
            .as_object_mut()
            .unwrap()
            .remove("data");
        cases.push((
            "an image block without `data`",
            image_without_data,
            "message.content[0].data",
        ));

        let mut image_without_mime = with_image.clone();
        image_without_mime["message"]["content"][0]["mimeType"] = json!("");
        cases.push((
            "an image block without a mime type",
            image_without_mime,
            "message.content[0].mimeType",
        ));

        let mut empty_assistant = answer.clone();
        empty_assistant["message"]["content"] = json!([]);
        cases.push((
            "an assistant entry with no text",
            empty_assistant,
            "message.content",
        ));

        let mut reasoning_only = answer.clone();
        reasoning_only["message"]["content"] =
            json!([{ "type": "thinking", "thinking": "只想了，没回答" }]);
        cases.push((
            "an assistant entry that only reasoned",
            reasoning_only,
            "message.content",
        ));

        let mut string_tokens = answer.clone();
        string_tokens["message"]["usage"]["output"] = json!("25");
        cases.push((
            "a token count that is a string",
            string_tokens,
            "message.usage.output",
        ));

        let mut no_call_id = tool_result.clone();
        no_call_id["message"]
            .as_object_mut()
            .unwrap()
            .remove("toolCallId");
        cases.push((
            "a tool result without a toolCallId",
            no_call_id,
            "message.toolCallId",
        ));

        for (label, entry, field) in cases {
            let rejection = match validate_entry(&entry) {
                Ok(()) => panic!("`{label}` must be refused"),
                Err(rejection) => rejection,
            };
            assert_eq!(
                rejection.field, field,
                "`{label}` must name the field `{field}`, got: {rejection}"
            );
            assert!(
                rejection.detail.len() > 20,
                "`{label}` must say what the readers would do: {rejection}"
            );

            let error = match journal.append_entry(&entry) {
                Ok(()) => panic!("`{label}` must not be written"),
                Err(error) => error,
            };
            let message = error.to_string();
            assert!(
                message.contains(field) && message.contains(&journal.session_id),
                "`{label}`: the error must name the field and the session: {message}"
            );
        }

        assert_eq!(
            lines(&journal).len(),
            written.len(),
            "a refused entry must never reach the file"
        );
        cleanup(&journal);
    }
    #[test]
    fn a_refusal_is_an_error_that_names_the_writer_and_leaves_the_file_untouched() {
        let mut journal = temp_journal("refusal");
        journal.append_user_message("先写一条正常的一轮").unwrap();
        let before = std::fs::read_to_string(&journal.file_path).unwrap();
        let chained_to = journal.last_entry_id.clone();

        let malformed = json!({
            "type": "message",
            "id": "bad00001",
            "parentId": journal.last_entry_id,
            "timestamp": "2026-01-01T00:00:00+00:00",
            "message": { "role": "assistant", "content": [] }
        });
        let error = journal.append_entry(&malformed).unwrap_err();

        let message = error.to_string();
        assert!(
            message.contains("append_entry"),
            "the refusal must name the writer: {message}"
        );
        assert!(
            message.contains(&journal.session_id),
            "the refusal must name the session: {message}"
        );
        assert!(
            message.contains("message.content"),
            "the refusal must name the field: {message}"
        );
        assert_eq!(
            std::fs::read_to_string(&journal.file_path).unwrap(),
            before,
            "a refused entry must not be appended, not even partially"
        );
        assert_eq!(
            journal.last_entry_id, chained_to,
            "a refused entry must not advance the parent chain"
        );
        cleanup(&journal);
    }

    #[test]
    fn a_journal_with_legacy_or_bad_lines_still_replays_the_good_ones() {
        // Validation is a *write*-side gate. Journals already on disk contain
        // lines no writer would produce today (an imported `session_info`
        // header, a role nobody handles, a torn write). Refusing to append such
        // lines must never retro-break reading them: the good turns around them
        // keep replaying, and new turns keep appending after them.
        let mut journal = temp_journal("legacy-bad");
        let legacy = [
            json!({ "type": "session_info", "id": "legacy00", "name": "旧会话" }),
            json!({
                "type": "message",
                "id": "legacy01",
                "parentId": Value::Null,
                "timestamp": "2026-01-01T00:00:00+00:00",
                "message": { "role": "system", "content": [{ "type": "text", "text": "旧写者" }] }
            }),
            json!({
                "type": "message",
                "id": "legacy02",
                "parentId": "legacy01",
                "timestamp": "2026-01-01T00:00:01+00:00",
                "message": {
                    "role": "user",
                    "content": [{ "type": "text", "text": "旧会话里的纯文本问题" }],
                    "timestamp": 1767225601000i64
                }
            }),
        ];
        let mut raw = String::new();
        for entry in &legacy {
            raw.push_str(&serde_json::to_string(entry).unwrap());
            raw.push('\n');
        }
        // …and a line whose write was torn off mid-JSON.
        raw.push_str("{\"type\":\"message\",\"id\":\"legacy03\",\"mess\n");
        std::fs::write(&journal.file_path, raw).unwrap();

        // Two of the three would be refused today, which is the whole point:
        // the gate is for new writes, not for the history that already exists.
        assert!(validate_entry(&legacy[0]).is_err());
        assert!(validate_entry(&legacy[1]).is_err());
        assert!(validate_entry(&legacy[2]).is_ok());

        journal.append_user_message("新的问题").unwrap();
        journal
            .append_assistant_message("新的回答", "", &[], "自建", "m", 7, 3, 0, 0, "stop")
            .unwrap();

        let ctx = journal.replay();
        let texts: Vec<String> = ctx
            .messages
            .iter()
            .filter_map(|msg| match &msg.content {
                Some(crate::protocol::ChatContent::Text(text)) => Some(text.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(
            texts,
            vec![
                "旧会话里的纯文本问题".to_string(),
                "新的问题".to_string(),
                "新的回答".to_string()
            ],
            "the good legacy turn and both new turns must replay; the torn line is skipped"
        );
        assert_eq!(ctx.usage.user_messages, 2);
        assert_eq!(ctx.usage.assistant_messages, 1);
        assert_eq!(journal.load_history_messages().len(), 3);
        assert_eq!(journal.count_user_turns(), 2);
        cleanup(&journal);
    }
}


