//! [INPUT]: Host-authenticated replies, durable queue and transcript APIs.
//! [OUTPUT]: Batch steering isolation, snapshot and recovery regressions.
//! [POS]: Collaboration user-path tests for explicit and automatic report batches.
use super::tests::{send, session, ui};
use super::*;

fn reply(db: &Database, parent: &str, key: &str, notify: bool, kind: &str) -> Message {
    let worker = session(db, key);
    let task = send(db, parent, &worker, key);
    let turn = begin_turn(db, &worker, &task.id, None, None, "owner").unwrap();
    send_record(
        db,
        &json!({"sourceSessionId":worker,"sourceTurnId":turn,
        "pluginId":"pi.session-orchestrator","content":format!("report-{key}"),
        "idempotencyKey":key,"notifyOnCompletion":notify}),
        parent,
        kind,
    )
    .unwrap()
}

fn prepare(db: &Database, message: &Message) -> String {
    let response = handle(
        db,
        "session.collaboration.message",
        &json!({"messageId":message.id,"prepareBatch":true}),
    )
    .unwrap();
    response["message"]["content"].as_str().unwrap().to_string()
}

#[test]
fn explicit_reports_batch_without_changing_original_results_or_idempotency() {
    for append_first in [true, false] {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        let parent = session(&db, "Parent");
        let turn = sessions::begin_turn(&db, &parent, None, None, "owner").unwrap();
        let a = reply(&db, &parent, "a", false, "message");
        let b = reply(&db, &parent, "b", false, "message");
        let task = reply(&db, &parent, "independent", false, "task");
        let notify = reply(&db, &parent, "notify", true, "message");
        let plain = send_record(
            &db,
            &json!({"sourceSessionId":b.source_session_id,
            "pluginId":b.plugin_id,"content":"ordinary","idempotencyKey":"plain",
            "notifyOnCompletion":false}),
            &parent,
            "message",
        )
        .unwrap();
        let body = prepare(&db, &a);
        assert_eq!(body.matches("report-a").count(), 1);
        assert_eq!(body.matches("report-b").count(), 1);
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(
            parsed["completions"][0]["origin"]["sourceSessionId"],
            b.source_session_id
        );
        assert_eq!(parsed["completions"].as_array().unwrap().len(), 1);
        let mut row = ui("user", &body);
        row.steering = Some(true);
        row.session_message = Some(json!({"messageId":a.id}));
        if append_first {
            sessions::append_message(&db, &parent, &row, Some(&turn)).unwrap();
        }
        settlement::claim_steered(&db, &a.id, &parent, &turn).unwrap();
        if !append_first {
            sessions::append_message(&db, &parent, &row, Some(&turn)).unwrap();
        }
        assert_eq!(get(&db, &a.id).unwrap().unwrap().content, "report-a");
        let result = handle(
            &db,
            "session.collaboration.result",
            &json!({"sessionId":parent,"messageId":a.id}),
        )
        .unwrap();
        assert_eq!(result["message"]["content"], "report-a");
        let source_turn = get(&db, a.reply_to_message_id.as_ref().unwrap())
            .unwrap()
            .unwrap()
            .turn_id
            .unwrap();
        let retried = send_record(
            &db,
            &json!({"sourceSessionId":a.source_session_id,
            "sourceTurnId":source_turn,"pluginId":a.plugin_id,"content":"report-a",
            "idempotencyKey":"a","notifyOnCompletion":false}),
            &parent,
            "message",
        )
        .unwrap();
        assert_eq!(retried.id, a.id);
        assert_eq!(
            get(&db, &b.id).unwrap().unwrap().host_turn_id.as_deref(),
            Some(turn.as_str())
        );
        for ordinary in [&task, &notify, &plain] {
            assert_eq!(get(&db, &ordinary.id).unwrap().unwrap().status, "queued");
        }
        sessions::end_turn(&db, &turn, "completed", None, None, false).unwrap();
        settle_turn(&db, &turn).unwrap();
        assert!(!completion::has_snapshot(&db, &a.id).unwrap());
    }
}

#[test]
fn frozen_send_does_not_consume_late_reports_and_legacy_claims_only_primary() {
    for prepared in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        let parent = session(&db, "Parent");
        let turn = sessions::begin_turn(&db, &parent, None, None, "owner").unwrap();
        let a = reply(&db, &parent, "a", false, "message");
        let b = reply(&db, &parent, "b", false, "message");
        let body = if prepared {
            prepare(&db, &a)
        } else {
            a.content.clone()
        };
        let c = reply(&db, &parent, "c", false, "message");
        settlement::claim_steered(&db, &a.id, &parent, &turn).unwrap();
        settlement::claim_steered(&db, &a.id, &parent, &turn).unwrap();
        assert_eq!(
            get(&db, &b.id).unwrap().unwrap().status,
            if prepared { "running" } else { "queued" }
        );
        assert_eq!(get(&db, &c.id).unwrap().unwrap().status, "queued");
        assert!(!body.contains("report-c"));
        assert!(repository::pending_dispatch(&db)
            .unwrap()
            .iter()
            .any(|m| m.id == c.id));
    }
}

#[test]
fn refused_batch_retry_drops_cancelled_companions_and_rechecks_permission() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let parent = session(&db, "Parent");
    let a = reply(&db, &parent, "a", false, "message");
    let b = reply(&db, &parent, "b", false, "message");
    assert!(prepare(&db, &a).contains("report-b"));
    settlement::cancel(&db, &json!({"sessionId":parent,"messageId":b.id})).unwrap();
    let late = reply(&db, &parent, "late", false, "message");
    // The refused snapshot still names B. Automatic admission must refresh it.
    let turn = begin_turn(&db, &parent, &a.id, None, None, "owner").unwrap();
    let body = completion::prepared_content(&db, &a).unwrap();
    assert!(body.contains("report-late"));
    assert!(!body.contains("report-b"));
    assert_eq!(get(&db, &late.id).unwrap().unwrap().status, "running");
    assert_eq!(get(&db, &b.id).unwrap().unwrap().status, "cancelled");
    sessions::end_turn(&db, &turn, "completed", None, None, false).unwrap();
    settle_turn(&db, &turn).unwrap();
    let c = reply(&db, &parent, "c", false, "message");
    db.conn()
        .execute(
            "UPDATE sessions SET permission_mode='auto' WHERE id=?1",
            params![parent],
        )
        .unwrap();
    assert!(completion::prepare(&db, &c)
        .unwrap_err()
        .to_string()
        .starts_with("PERMISSION_DENIED"));
}

#[test]
fn a_report_given_a_task_card_discards_its_refused_batch_snapshot() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let parent = session(&db, "Parent");
    let a = reply(&db, &parent, "a", false, "message");
    let b = reply(&db, &parent, "b", false, "message");
    assert!(prepare(&db, &a).contains("report-b"));
    let card = json!({"version":1,"taskId":"independent-task","goal":"Review the change",
        "criteria":[{"id":"c1","text":"Review completed"}],"boundaries":[],
        "permissionMode":"ask","mustAsk":[],"risk":"low",
        "requestedBy":{"kind":"user","hostId":"fixture"},"sourceUtterance":"Review the change",
        "createdAt":"2026-12-28T00:00:00.000Z","policyVersion":"steward-1"})
    .to_string();
    progress::set_mandate(&db, &a.id, &card).unwrap();
    begin_turn(&db, &parent, &a.id, None, None, "owner").unwrap();
    assert_eq!(completion::prepared_content(&db, &a).unwrap(), a.content);
    assert!(!completion::has_snapshot(&db, &a.id).unwrap());
    assert_eq!(get(&db, &b.id).unwrap().unwrap().status, "queued");
}

#[test]
fn explicit_report_companions_survive_only_with_a_held_wake_and_rescan_after_overflow() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    let db = Database::open(&path).unwrap();
    let parent = session(&db, "Parent");
    let a = reply(&db, &parent, "a", false, "message");
    let b = reply(&db, &parent, "b", false, "message");
    let c = reply(&db, &parent, "c", false, "message");
    for id in [&a.id, &b.id, &c.id] {
        db.conn()
            .execute(
                "UPDATE session_collaboration_messages SET content=?2 WHERE id=?1",
                params![id, "x".repeat(50_000)],
            )
            .unwrap();
    }
    crate::turn_queue::push(
        &db,
        serde_json::from_value(json!({"sessionId":parent,
        "principal":"desktop","inputHash":"wake","content":a.content,
        "sessionMessageId":a.id,"permissionMode":"ask","origin":"owner"}))
        .unwrap(),
    )
    .unwrap();
    prepare(&db, &get(&db, &a.id).unwrap().unwrap());
    drop(db);
    let db = Database::open(&path).unwrap();
    recover(&db).unwrap();
    assert_eq!(get(&db, &b.id).unwrap().unwrap().status, "queued");
    begin_turn(&db, &parent, &a.id, None, None, "owner").unwrap();
    assert_eq!(get(&db, &b.id).unwrap().unwrap().status, "queued");
    let pending = repository::pending_dispatch(&db).unwrap();
    assert!(pending.iter().any(|m| m.id == b.id));
    assert!(pending.iter().any(|m| m.id == c.id));
}
