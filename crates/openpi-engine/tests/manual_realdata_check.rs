//! Throwaway manual check against a COPY of real data. Delete after use.
use openpi_engine::session_journal::{is_history_digest, SessionJournal};
use std::time::Instant;

#[allow(dead_code)]
#[ignore = "manual real-data check: needs /tmp/opicheck populated (see header comment)"]
fn real_session_window_and_digest() {
    std::env::set_var("OPENPI_DIR", "/tmp/opicheck");
    let sid = "3a7a8bbb-10dc-4742-8820-5df55180ddc3";

    // A/B: the old path (full parse + prune) vs the new windowed path.
    let t0 = Instant::now();
    let full = SessionJournal::open(sid);
    let raw = full.load_raw_history_messages();
    let old_ms = t0.elapsed().as_millis();

    let t1 = Instant::now();
    let journal = SessionJournal::open(sid);
    let old_open_ms = t1.elapsed().as_millis();

    let t2 = Instant::now();
    let window = journal.load_history_messages();
    let new_ms = t2.elapsed().as_millis();
    let open_us = old_open_ms; // reported below as open() cost

    println!("journal bytes      : {}", std::fs::metadata(&journal.file_path).unwrap().len());
    println!("full raw messages  : {} in {} ms", raw.len(), old_ms);
    println!("open() (tail read) : {} ms", open_us);
    println!("window load        : {} ms", new_ms);
    println!("window messages    : {}", window.len());
    println!("user turns (scan)  : {}", journal.count_user_turns());
    println!("first is digest    : {}", is_history_digest(&window[0]));

    let digest = match &window[0].content {
        Some(openpi_engine::protocol::ChatContent::Text(t)) => t.clone(),
        _ => String::new(),
    };
    println!("--- digest ({}) ---\n{}", digest.chars().count(), digest);
    let user_turns = window
        .iter()
        .filter(|m| m.role == "user" && !is_history_digest(m))
        .count();
    println!("retained user turns: {}", user_turns);

    assert!(is_history_digest(&window[0]), "long session must get a digest");
    assert_eq!(user_turns, 5, "window keeps five turns");
    assert!(
        new_ms * 3 < old_ms.max(1),
        "windowed load ({new_ms} ms) must be much cheaper than full parse ({old_ms} ms)"
    );
}

#[allow(dead_code)]
#[ignore = "manual real-data check: needs /tmp/opicheck populated (see header comment)"]
fn dead_tables_are_dropped_on_a_real_db_copy() {
    std::fs::copy("/tmp/opicheck/db.sqlite", "/tmp/opicheck/db2.sqlite").unwrap();
    let before: i64 = {
        let conn = rusqlite::Connection::open("/tmp/opicheck/db2.sqlite").unwrap();
        conn.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table'
             AND name IN ('sessions','session_history','session_events','session_graph_state')",
            [],
            |r| r.get(0),
        )
        .unwrap()
    };
    println!("dead tables before : {}", before);

    let _storage = openpi_storage::Storage::open("/tmp/opicheck/db2.sqlite").unwrap();

    let conn = rusqlite::Connection::open("/tmp/opicheck/db2.sqlite").unwrap();
    let after: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table'
             AND name IN ('sessions','session_history','session_events','session_graph_state')",
            [],
            |r| r.get(0),
        )
        .unwrap();
    let live: i64 = conn
        .query_row("SELECT COUNT(*) FROM tasks", [], |r| r.get(0))
        .unwrap();
    println!("dead tables after  : {} (tasks rows kept: {})", after, live);
    assert_eq!(before, 4, "the real DB carried all four dead tables");
    assert_eq!(after, 0);
}
