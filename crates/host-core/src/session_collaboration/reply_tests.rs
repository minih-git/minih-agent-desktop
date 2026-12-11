//! A delivery answered inside its own turn: the requester already has the
//! result, so the settlement writes no second report — unless the turn kept
//! working after that answer, in which case the answer was progress.
//!
//! `tests.rs` keeps the delivery lifecycle every other rule shares; this file
//! exists so the reply link, the "did work follow" rule and the receipts they
//! decide stay readable next to each other, and so neither test module crosses
//! the module budget.

use super::tests::{send, session, ui};
use super::*;

/// One base instant every case here builds on. Timestamps are written
/// explicitly rather than read from the clock, so "before" and "after" a reply
/// are facts of the fixture and never of scheduling.
const BASE_MS: i64 = 1_700_000_000_000;

/// The reply a turn sends back to the session that dispatched its delivery,
/// stamped at `at_ms` so its place in the turn is a property of the test.
fn reply_at(
    db: &Database,
    source: &str,
    target: &str,
    turn: &str,
    key: &str,
    at_ms: i64,
) -> String {
    let message = send_record_on(
        db,
        db.conn(),
        &json!({
            "sourceSessionId": source,
            "sourceTurnId": turn,
            "pluginId": "pi.session-orchestrator",
            "content": "The login timeout is fixed",
            "idempotencyKey": key,
            "notifyOnCompletion": true,
        }),
        target,
        "message",
        None,
    )
    .unwrap();
    stamp(db, &message.id, at_ms);
    message.id
}

/// The default reply for cases that do not care where it sits: before the work
/// the case then records, so a stale "work after" cannot decide the outcome.
fn reply(db: &Database, source: &str, target: &str, turn: &str, key: &str) -> String {
    reply_at(db, source, target, turn, key, BASE_MS)
}

/// Move a ledger row to an exact instant.
fn stamp(db: &Database, message_id: &str, at_ms: i64) {
    db.conn()
        .execute(
            "UPDATE session_collaboration_messages SET created_at=?2, updated_at=?2 WHERE id=?1",
            params![message_id, at_ms],
        )
        .unwrap();
}

/// One tool call in the turn, at an exact instant. A test writes these instead
/// of running a tool: the rule under test reads the transcript index, and what
/// matters is only which tool ran and when.
fn tool_at(db: &Database, session_id: &str, turn: &str, seq: i64, tool: &str, at_ms: i64) {
    db.conn()
        .execute(
            "INSERT INTO messages
             (id,session_id,turn_id,seq,role,tool_name,is_error,text,created_at,streaming)
             VALUES (?1,?2,?3,?4,'tool',?5,0,NULL,?6,0)",
            params![
                format!("call-{session_id}-{seq}"),
                session_id,
                turn,
                seq,
                tool,
                at_ms
            ],
        )
        .unwrap();
}

/// A real tool call: it changes something outside the conversation.
fn work_at(db: &Database, session_id: &str, turn: &str, seq: i64, at_ms: i64) {
    tool_at(db, session_id, turn, seq, "Bash", at_ms);
}

fn receipts(db: &Database, delivery: &str) -> i64 {
    db.conn()
        .query_row(
            "SELECT COUNT(*) FROM session_collaboration_messages
             WHERE reply_to_message_id=?1 AND kind='completion'",
            params![delivery],
            |row| row.get(0),
        )
        .unwrap()
}

/// T1: the answer is recorded as a reply and replaces the receipt. The work
/// before the answer is what the answer reports, so it cannot keep the receipt.
#[test]
fn an_answer_sent_back_to_the_requester_supersedes_the_receipt() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let parent = session(&db, "Parent");
    let child = session(&db, "Child");
    let delivery = send(&db, &parent, &child, "work");
    let turn = begin_turn(&db, &child, &delivery.id, None, None, "owner").unwrap();
    sessions::append_message(
        &db,
        &child,
        &ui("assistant", "The login timeout is fixed"),
        Some(&turn),
    )
    .unwrap();
    // Real work before the answer: it is what the answer reports, so it cannot
    // keep the receipt. Its instant is earlier and its sequence later, which is
    // exactly how a replayed transcript can look.
    work_at(&db, &child, &turn, 1, BASE_MS - 2_000);

    let answered = get(&db, &reply(&db, &child, &parent, &turn, "reply"))
        .unwrap()
        .unwrap();
    assert_eq!(
        answered.reply_to_message_id.as_deref(),
        Some(delivery.id.as_str())
    );

    sessions::end_turn(&db, &turn, "completed", None, None, false).unwrap();
    assert!(
        settle_turn(&db, &turn).unwrap().is_none(),
        "an answered delivery writes no receipt"
    );
    assert_eq!(receipts(&db, &delivery.id), 0);

    // Only the report is gone: the delivery still closed with its result.
    let settled = get(&db, &delivery.id).unwrap().unwrap();
    assert_eq!(settled.status, "completed");
    assert_eq!(
        settled.result.as_deref(),
        Some("The login timeout is fixed")
    );
    let result = handle(
        &db,
        "session.collaboration.result",
        &json!({"sessionId": child, "messageId": delivery.id}),
    )
    .unwrap();
    assert_eq!(result["message"]["result"], "The login timeout is fixed");

    // And the answer itself is still the report the requester will act on: Main
    // starts it through the ordinary send path, exactly as before.
    let waiting = get(&db, &answered.id).unwrap().unwrap();
    assert_eq!(waiting.kind, "message");
    assert_eq!(waiting.status, "queued");
}

/// T2: a failing turn reports the failure whatever it managed to send.
#[test]
fn a_failed_turn_still_reports_even_after_answering() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let parent = session(&db, "Parent");
    let child = session(&db, "Child");
    let delivery = send(&db, &parent, &child, "work");
    let turn = begin_turn(&db, &child, &delivery.id, None, None, "owner").unwrap();
    reply(&db, &child, &parent, &turn, "partial");

    sessions::end_turn(&db, &turn, "error", Some("PROVIDER_FAILED"), None, false).unwrap();
    let receipt = settle_turn(&db, &turn)
        .unwrap()
        .expect("a failure is never superseded by an earlier message");
    assert_eq!(receipt.kind, "completion");
    assert_eq!(receipt.target_session_id, parent);
    assert_eq!(
        receipt.reply_to_message_id.as_deref(),
        Some(delivery.id.as_str())
    );
    let failure: serde_json::Value = serde_json::from_str(&receipt.content).unwrap();
    assert_eq!(failure["status"], "failed");
    assert_eq!(failure["error"], "PROVIDER_FAILED");
    assert_eq!(get(&db, &delivery.id).unwrap().unwrap().status, "failed");
}

/// T3: answering somebody else is not answering the requester.
#[test]
fn a_message_to_a_third_session_is_not_a_reply() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let parent = session(&db, "Parent");
    let child = session(&db, "Child");
    let other = session(&db, "Other");
    let delivery = send(&db, &parent, &child, "work");
    let turn = begin_turn(&db, &child, &delivery.id, None, None, "owner").unwrap();
    sessions::append_message(&db, &child, &ui("assistant", "Done"), Some(&turn)).unwrap();

    let sent = get(&db, &reply(&db, &child, &other, &turn, "third"))
        .unwrap()
        .unwrap();
    assert!(sent.reply_to_message_id.is_none());

    sessions::end_turn(&db, &turn, "completed", None, None, false).unwrap();
    let receipt = settle_turn(&db, &turn).unwrap().unwrap();
    assert_eq!(receipt.kind, "completion");
    assert_eq!(
        receipt.reply_to_message_id.as_deref(),
        Some(delivery.id.as_str())
    );
    assert_eq!(receipts(&db, &delivery.id), 1);
}

/// T4: a send from outside a turn, or from a turn that is working on no delivery
/// of this session's own, claims no provenance.
#[test]
fn a_send_that_is_not_the_answer_to_the_delivery_is_not_a_reply() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let parent = session(&db, "Parent");
    let child = session(&db, "Child");
    let delivery = send(&db, &parent, &child, "work");
    let turn = begin_turn(&db, &child, &delivery.id, None, None, "owner").unwrap();

    // No sending turn at all: an ordinary delivery, exactly as before.
    let plain = handle(
        &db,
        "session.collaboration.send",
        &json!({"sourceSessionId":child,"sessionId":parent,
            "pluginId":"pi.session-orchestrator","content":"Update",
            "idempotencyKey":"no-turn"}),
    )
    .unwrap();
    assert!(plain["message"].get("replyToMessageId").is_none());

    // A running turn that owns no delivery of its own: the ledger holds nothing
    // for this send to answer, so it stays a plain delivery.
    let stranger = session(&db, "Stranger");
    let stranger_turn = sessions::begin_turn(&db, &stranger, None, None, "owner").unwrap();
    let unrelated = reply(&db, &stranger, &parent, &stranger_turn, "unrelated");
    assert!(get(&db, &unrelated)
        .unwrap()
        .unwrap()
        .reply_to_message_id
        .is_none());

    sessions::end_turn(&db, &turn, "completed", None, None, false).unwrap();
    let receipt = settle_turn(&db, &turn).unwrap().unwrap();
    assert_eq!(receipt.kind, "completion");
    assert_eq!(receipts(&db, &delivery.id), 1);
}

/// T5: a delivery a running turn accepted as steering input is answered the
/// same way, and its receipt is suppressed by the carrying turn's settlement.
/// The carrying turn's own work before the answer changes nothing.
#[test]
fn a_carried_delivery_answered_in_its_turn_supersedes_the_receipt() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let parent = session(&db, "Parent");
    let child = session(&db, "Child");
    let notice = send_record(
        &db,
        &json!({"sourceSessionId":parent,"pluginId":"pi.session-orchestrator",
            "content":"Review the change","idempotencyKey":"carried",
            "notifyOnCompletion":true}),
        &child,
        "message",
    )
    .unwrap();
    // The child is already working, so the delivery rides that turn.
    let host_turn = sessions::begin_turn(&db, &child, None, None, "owner").unwrap();
    work_at(&db, &child, &host_turn, 0, BASE_MS - 2_000);
    handle(
        &db,
        "session.collaboration.steered",
        &json!({"messageId":notice.id,"sessionId":child,"turnId":host_turn}),
    )
    .unwrap();

    let answered = get(
        &db,
        &reply(&db, &child, &parent, &host_turn, "carried-reply"),
    )
    .unwrap()
    .unwrap();
    assert_eq!(
        answered.reply_to_message_id.as_deref(),
        Some(notice.id.as_str())
    );

    sessions::end_turn(&db, &host_turn, "completed", None, None, false).unwrap();
    assert!(settle_turn(&db, &host_turn).unwrap().is_none());
    assert_eq!(receipts(&db, &notice.id), 0);
    assert_eq!(get(&db, &notice.id).unwrap().unwrap().status, "completed");
}

/// T6: the idempotent replay of the answering send returns the same row.
#[test]
fn replaying_the_answering_send_returns_the_same_row() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let parent = session(&db, "Parent");
    let child = session(&db, "Child");
    let delivery = send(&db, &parent, &child, "work");
    let turn = begin_turn(&db, &child, &delivery.id, None, None, "owner").unwrap();

    let first = reply(&db, &child, &parent, &turn, "once");
    let again = reply(&db, &child, &parent, &turn, "once");
    assert_eq!(first, again);
    let rows: i64 = db
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM session_collaboration_messages
             WHERE reply_to_message_id=?1",
            params![delivery.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(rows, 1);

    sessions::end_turn(&db, &turn, "completed", None, None, false).unwrap();
    assert!(settle_turn(&db, &turn).unwrap().is_none());
}

/// T7: work after the answer means the answer was progress, so the receipt
/// still arrives — a lost final result is worse than a duplicate notice.
#[test]
fn work_after_the_answer_keeps_the_receipt() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let parent = session(&db, "Parent");
    let child = session(&db, "Child");
    let delivery = send(&db, &parent, &child, "work");
    let turn = begin_turn(&db, &child, &delivery.id, None, None, "owner").unwrap();
    reply(&db, &child, &parent, &turn, "progress");
    sessions::append_message(&db, &child, &ui("assistant", "Still going"), Some(&turn)).unwrap();
    work_at(&db, &child, &turn, 1, BASE_MS + 1_000);

    sessions::end_turn(&db, &turn, "completed", None, None, false).unwrap();
    let receipt = settle_turn(&db, &turn)
        .unwrap()
        .expect("progress is not the result, so the receipt must still arrive");
    assert_eq!(receipt.kind, "completion");
    assert_eq!(receipt.target_session_id, parent);
    assert_eq!(
        receipt.reply_to_message_id.as_deref(),
        Some(delivery.id.as_str())
    );
    assert_eq!(receipts(&db, &delivery.id), 1);
}

/// T8: only reporting tools after the answer — the answer is still the last
/// thing that happened, so no receipt.
#[test]
fn reporting_tool_use_after_the_answer_still_supersedes_the_receipt() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let parent = session(&db, "Parent");
    let child = session(&db, "Child");
    let delivery = send(&db, &parent, &child, "work");
    let turn = begin_turn(&db, &child, &delivery.id, None, None, "owner").unwrap();
    reply(&db, &child, &parent, &turn, "answer");
    // Bookkeeping and another delivery are not work.
    tool_at(&db, &child, &turn, 0, "TodoWrite", BASE_MS + 1_000);
    tool_at(&db, &child, &turn, 1, "SessionSend", BASE_MS + 2_000);

    sessions::end_turn(&db, &turn, "completed", None, None, false).unwrap();
    assert!(settle_turn(&db, &turn).unwrap().is_none());
    assert_eq!(receipts(&db, &delivery.id), 0);
}

/// T9: progress first, work, then the final report — the newest reply decides,
/// so the receipt is suppressed.
#[test]
fn the_newest_reply_decides_whether_the_receipt_is_suppressed() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let parent = session(&db, "Parent");
    let child = session(&db, "Child");
    let delivery = send(&db, &parent, &child, "work");
    let turn = begin_turn(&db, &child, &delivery.id, None, None, "owner").unwrap();
    let progress = reply_at(&db, &child, &parent, &turn, "progress", BASE_MS);
    work_at(&db, &child, &turn, 0, BASE_MS + 1_000);
    let answer = reply_at(&db, &child, &parent, &turn, "answer", BASE_MS + 2_000);
    assert_ne!(progress, answer);
    for id in [&progress, &answer] {
        assert_eq!(
            get(&db, id)
                .unwrap()
                .unwrap()
                .reply_to_message_id
                .as_deref(),
            Some(delivery.id.as_str())
        );
    }

    sessions::end_turn(&db, &turn, "completed", None, None, false).unwrap();
    assert!(
        settle_turn(&db, &turn).unwrap().is_none(),
        "the last word came after the work, so nothing followed it"
    );
    assert_eq!(receipts(&db, &delivery.id), 0);
}

/// The predicate on its own: every status but `completed` keeps its receipt.
#[test]
fn only_a_completed_delivery_is_superseded() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let parent = session(&db, "Parent");
    let child = session(&db, "Child");
    let delivery = send(&db, &parent, &child, "work");
    let turn = begin_turn(&db, &child, &delivery.id, None, None, "owner").unwrap();
    reply(&db, &child, &parent, &turn, "once");

    let mut row = get(&db, &delivery.id).unwrap().unwrap();
    for status in ["queued", "running", "failed", "cancelled", "interrupted"] {
        row.status = status.into();
        assert!(
            !settlement::reply_supersedes_receipt(&db, &row, &turn).unwrap(),
            "{status} must keep its receipt"
        );
    }
    row.status = "completed".into();
    assert!(settlement::reply_supersedes_receipt(&db, &row, &turn).unwrap());
}
