//! [INPUT]: Durable collaboration deliveries and completed worker turns.
//! [OUTPUT]: Regression coverage for execution-scoped receipts and buffered inboxes.
//! [POS]: Session collaboration completion lifecycle tests.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
use super::tests::{send, session, ui};
use super::*;

fn receipts(db: &Database, parent: &str) -> Vec<Message> {
    repository::pending_callbacks(db, Some(parent)).unwrap()
}

#[test]
fn one_worker_execution_reports_once_for_all_carried_deliveries() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let parent = session(&db, "Parent");
    let child = session(&db, "Child");
    let first = send(&db, &parent, &child, "first");
    let second = send(&db, &parent, &child, "second");
    let turn = begin_turn(&db, &child, &first.id, None, None, "owner").unwrap();
    settlement::claim_steered(&db, &second.id, &child, &turn).unwrap();
    sessions::append_message(
        &db,
        &child,
        &ui("assistant", "one execution result"),
        Some(&turn),
    )
    .unwrap();
    sessions::end_turn(&db, &turn, "completed", None, None, false).unwrap();
    settle_turn(&db, &turn).unwrap();
    settle_turn(&db, &turn).unwrap();
    let notices = receipts(&db, &parent);
    assert_eq!(
        notices.len(),
        1,
        "one execution must not report the same result per input"
    );
    for id in [&first.id, &second.id] {
        let row = get(&db, id).unwrap().unwrap();
        assert_eq!(row.status, "completed");
        assert_eq!(row.result.as_deref(), Some("one execution result"));
    }
}

#[test]
fn a_completion_turn_atomically_takes_the_buffer_without_hiding_distinct_results() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let parent = session(&db, "Parent");
    let child = session(&db, "Child");
    for n in 0..5 {
        let task = send(&db, &parent, &child, &format!("work-{n}"));
        let turn = begin_turn(&db, &child, &task.id, None, None, "owner").unwrap();
        // Equal text from different executions is still two independent results.
        sessions::append_message(&db, &child, &ui("assistant", "same text"), Some(&turn)).unwrap();
        sessions::end_turn(
            &db,
            &turn,
            if n == 4 { "error" } else { "completed" },
            Some("TEST_FAILURE"),
            None,
            false,
        )
        .unwrap();
        settle_turn(&db, &turn).unwrap();
    }
    let pending = receipts(&db, &parent);
    assert_eq!(pending.len(), 5);
    let turn = begin_turn(&db, &parent, &pending[0].id, None, None, "owner").unwrap();
    assert!(
        receipts(&db, &parent).is_empty(),
        "one wake must claim the accumulated inbox"
    );
    let mut primary = get(&db, &pending[0].id).unwrap().unwrap();
    primary.content = completion::prepared_content(&db, &primary).unwrap();
    let body: Value = serde_json::from_str(&primary.content).unwrap();
    assert_eq!(body["completions"].as_array().unwrap().len(), 4);
    assert_eq!(
        primary.content.matches("same text").count(),
        4,
        "each successful independent execution occurs once"
    );
    assert!(primary.content.contains("TEST_FAILURE"));
    for receipt in &pending[1..] {
        let row = get(&db, &receipt.id).unwrap().unwrap();
        assert_eq!(row.host_turn_id.as_deref(), Some(turn.as_str()));
    }
    sessions::append_message(&db, &parent, &ui("user", &primary.content), Some(&turn)).unwrap();
    sessions::end_turn(&db, &turn, "completed", None, None, false).unwrap();
    settle_turn(&db, &turn).unwrap();
    assert!(receipts(&db, &parent).is_empty());
    for receipt in &pending {
        assert_eq!(get(&db, &receipt.id).unwrap().unwrap().status, "completed");
    }
}

#[test]
fn send_now_claims_the_whole_completion_batch() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let parent = session(&db, "Parent");
    let a = session(&db, "A");
    let b = session(&db, "B");
    let first = completed(&db, &parent, &a, "a", "result-a");
    let second = completed(&db, &parent, &b, "b", "result-b");
    let turn = sessions::begin_turn(&db, &parent, None, None, "owner").unwrap();
    let content = completion::prepare(&db, &first).unwrap();
    settlement::claim_steered(&db, &first.id, &parent, &turn).unwrap();
    assert!(
        content.contains("result-b"),
        "send-now must carry the companion body"
    );
    assert!(!repository::pending_dispatch(&db)
        .unwrap()
        .iter()
        .any(|m| m.id == second.id));
}

fn completed(db: &Database, parent: &str, worker: &str, key: &str, result: &str) -> Message {
    let task = send(db, parent, worker, key);
    let turn = begin_turn(db, worker, &task.id, None, None, "owner").unwrap();
    sessions::append_message(db, worker, &ui("assistant", result), Some(&turn)).unwrap();
    sessions::end_turn(db, &turn, "completed", None, None, false).unwrap();
    settle_turn(db, &turn).unwrap().unwrap()
}

#[test]
fn buffering_preserves_sources_and_isolates_plugin_ceiling_and_ordinary_work() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let parent = session(&db, "Parent");
    let worker = session(&db, "Worker A");
    let other = session(&db, "Worker B");
    let a = completed(&db, &parent, &worker, "a", "same");
    let b = completed(&db, &parent, &other, "b", "same");
    let plugin = completed(&db, &parent, &worker, "plugin", "other plugin");
    let ceiling = completed(&db, &parent, &worker, "ceiling", "other ceiling");
    db.conn()
        .execute(
            "UPDATE session_collaboration_messages SET plugin_id='another-plugin' WHERE id=?1",
            params![plugin.id],
        )
        .unwrap();
    db.conn()
        .execute(
            "UPDATE session_collaboration_messages SET permission_ceiling='auto' WHERE id=?1",
            params![ceiling.id],
        )
        .unwrap();
    let ordinary = send(&db, &worker, &parent, "explicit task");
    let turn = begin_turn(&db, &parent, &a.id, None, None, "owner").unwrap();
    let mut primary = get(&db, &a.id).unwrap().unwrap();
    primary.content = completion::prepared_content(&db, &primary).unwrap();
    let body: Value = serde_json::from_str(&primary.content).unwrap();
    let entries = body["completions"].as_array().unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(primary.source_session_id, worker);
    assert_eq!(
        primary.content.matches("same").count(),
        2,
        "independent equal-text results remain distinct"
    );
    assert!(entries
        .iter()
        .any(|entry| entry["origin"]["sourceSessionId"] == other));
    assert_eq!(
        get(&db, &b.id).unwrap().unwrap().host_turn_id.as_deref(),
        Some(turn.as_str())
    );
    for id in [&plugin.id, &ceiling.id, &ordinary.id] {
        assert_eq!(get(&db, id).unwrap().unwrap().status, "queued");
    }
}

#[test]
fn a_persisted_wake_keeps_its_buffer_held_across_recovery() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    let db = Database::open(&path).unwrap();
    let parent = session(&db, "Parent");
    let worker = session(&db, "Worker");
    let a = completed(&db, &parent, &worker, "a", "first");
    let b = completed(&db, &parent, &worker, "b", "second");
    let ordinary = send(&db, &worker, &parent, "orphaned explicit task");
    let queued = crate::turn_queue::push(
        &db,
        serde_json::from_value(json!({
            "sessionId":parent,"principal":"desktop","inputHash":"wake",
            "content":a.content,"sessionMessageId":a.id,"permissionMode":"ask","origin":"owner"
        }))
        .unwrap(),
    )
    .unwrap();
    drop(db);
    let db = Database::open(&path).unwrap();
    recover(&db).unwrap();
    recover(&db).unwrap();
    for id in [&a.id, &b.id] {
        assert_eq!(get(&db, id).unwrap().unwrap().status, "queued");
    }
    assert_eq!(
        get(&db, &ordinary.id).unwrap().unwrap().status,
        "interrupted"
    );
    assert_eq!(
        crate::turn_queue::list(&db, Some(&parent)).unwrap().len(),
        1
    );
    // Only the controller's resumed wake removes its queue entry and starts.
    crate::turn_queue::remove(&db, &queued.id).unwrap();
    let turn = begin_turn(&db, &parent, &a.id, None, None, "owner").unwrap();
    assert_eq!(
        get(&db, &b.id).unwrap().unwrap().host_turn_id.as_deref(),
        Some(turn.as_str())
    );
}

#[test]
fn cancelling_a_buffered_receipt_keeps_other_results_deliverable() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let parent = session(&db, "Parent");
    let worker = session(&db, "Worker");
    let a = completed(&db, &parent, &worker, "a", "first result");
    let b = completed(&db, &parent, &worker, "b", "second result");
    handle(
        &db,
        "session.collaboration.cancel",
        &json!({"sessionId":parent,"messageId":a.id}),
    )
    .unwrap();
    assert_eq!(get(&db, &a.id).unwrap().unwrap().status, "cancelled");
    assert_eq!(get(&db, &b.id).unwrap().unwrap().status, "queued");
    let turn = begin_turn(&db, &parent, &b.id, None, None, "owner").unwrap();
    let body = get(&db, &b.id).unwrap().unwrap().content;
    assert!(body.contains("second result"));
    assert!(!body.contains("first result"));
    sessions::end_turn(&db, &turn, "completed", None, None, false).unwrap();
    settle_turn(&db, &turn).unwrap();
    assert!(receipts(&db, &parent).is_empty());
    for receipt in [&a, &b] {
        let original = get(&db, receipt.reply_to_message_id.as_ref().unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(original.status, "completed");
        assert!(original.result.is_some());
    }
}

#[test]
fn batches_bound_rows_and_serialized_bytes_and_leave_overflow_pending() {
    for large in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        let parent = session(&db, "Parent");
        let worker = session(&db, "Worker");
        let count = if large { 12 } else { 66 };
        let result = if large {
            "\"\\".repeat(2_000)
        } else {
            "same text".into()
        };
        let mut ids = Vec::new();
        for n in 0..count {
            ids.push(completed(&db, &parent, &worker, &format!("work-{n}"), &result).id);
        }
        begin_turn(&db, &parent, &ids[0], None, None, "owner").unwrap();
        let mut primary = get(&db, &ids[0]).unwrap().unwrap();
        primary.content = completion::prepared_content(&db, &primary).unwrap();
        let body: Value = serde_json::from_str(&primary.content).unwrap();
        let size = 1 + body["completions"].as_array().unwrap().len();
        assert!(primary.content.len() <= completion::MAX_BATCH_BYTES);
        assert!(size <= 64 && size > 1 && size < count);
        if !large {
            assert_eq!(size, 64);
        }
        let pending = ids
            .iter()
            .filter(|id| get(&db, id).unwrap().unwrap().status == "queued")
            .count();
        assert_eq!(pending, count - size);
    }
}

#[test]
fn an_explicit_final_answer_suppresses_receipts_for_the_whole_execution_group() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let parent = session(&db, "Parent");
    let worker = session(&db, "Worker");
    let a = send(&db, &parent, &worker, "a");
    let b = send(&db, &parent, &worker, "b");
    let turn = begin_turn(&db, &worker, &a.id, None, None, "owner").unwrap();
    settlement::claim_steered(&db, &b.id, &worker, &turn).unwrap();
    handle(
        &db,
        "session.collaboration.send",
        &json!({
            "sourceSessionId":worker,"sourceTurnId":turn,"sessionId":parent,
            "pluginId":"pi.session-orchestrator","kind":"message","content":"final answer",
            "idempotencyKey":"answer","notifyOnCompletion":false
        }),
    )
    .unwrap();
    sessions::end_turn(&db, &turn, "completed", None, None, false).unwrap();
    assert!(settle_turn(&db, &turn).unwrap().is_none());
    assert!(receipts(&db, &parent).is_empty());
    for id in [&a.id, &b.id] {
        assert_eq!(get(&db, id).unwrap().unwrap().status, "completed");
    }
}

#[test]
fn cancelling_a_carried_delivery_interrupts_its_actual_turn_once() {
    for batch in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        let parent = session(&db, "Parent");
        let worker = session(&db, "Worker");
        let (a, b, target) = if batch {
            (
                completed(&db, &parent, &worker, "a", "first"),
                completed(&db, &parent, &worker, "b", "second"),
                parent.clone(),
            )
        } else {
            (
                send(&db, &parent, &worker, "a"),
                send(&db, &parent, &worker, "b"),
                worker.clone(),
            )
        };
        let turn = begin_turn(&db, &target, &a.id, None, None, "owner").unwrap();
        if !batch {
            settlement::claim_steered(&db, &b.id, &target, &turn).unwrap();
        }
        let selected = handle(
            &db,
            "session.collaboration.cancel",
            &json!({"sessionId":target,"messageId":b.id}),
        )
        .unwrap();
        assert_eq!(selected["runningTurnIds"], json!([turn]));
        let all = handle(
            &db,
            "session.collaboration.cancel",
            &json!({"sessionId":target}),
        )
        .unwrap();
        assert_eq!(
            all["runningTurnIds"],
            json!([turn]),
            "the carrier is interrupted once, not once per input"
        );
        sessions::end_turn(&db, &turn, "aborted", None, None, false).unwrap();
        settle_turn(&db, &turn).unwrap();
        assert_eq!(get(&db, &b.id).unwrap().unwrap().status, "cancelled");
        if batch {
            for receipt in [&a, &b] {
                assert_eq!(
                    get(&db, receipt.reply_to_message_id.as_ref().unwrap())
                        .unwrap()
                        .unwrap()
                        .status,
                    "completed"
                );
            }
            assert!(receipts(&db, &parent).is_empty());
        }
    }
}

#[test]
fn a_single_completion_keeps_its_legacy_body_and_enclosing_origin() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let parent = session(&db, "Parent");
    let worker = session(&db, "Worker");
    let receipt = completed(&db, &parent, &worker, "single", "single-unique-result");
    let turn = begin_turn(&db, &parent, &receipt.id, None, None, "owner").unwrap();
    let claimed = get(&db, &receipt.id).unwrap().unwrap();
    assert_eq!(claimed.content, receipt.content);
    assert_eq!(claimed.content.matches("single-unique-result").count(), 1);
    sessions::append_message(&db, &parent, &ui("user", &claimed.content), Some(&turn)).unwrap();
    let transcript = sessions::get_session(&db, &parent).unwrap().unwrap();
    assert_eq!(
        transcript.messages.last().unwrap().session_message,
        Some(repository::origin(&receipt))
    );
}
