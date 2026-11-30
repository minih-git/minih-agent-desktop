//! The stage facts one workbench card draws, checked over the same database and
//! the same write path as the module above.
use super::*;

/// What a plugin's card can draw: where the task stands and since when, the
/// questions it waits on, a blocker's code, and — at the review stage — what was
/// delivered. Every step below is the host's own write path, so this is the
/// projection a workbench sees, not a hand-built row.
#[test]
fn the_ledger_projects_the_stage_facts_a_card_needs() {
    let (_dir, db) = database();
    let owner = employee(&db, "Router 后端", "accept-edits", None);
    let created = task(&db, "acme.bot", &owner, "Fix the login timeout");
    let session = created.task.session_id.clone();

    let row = || {
        list(
            &db,
            LedgerQuery {
                limit: None,
                cursor: None,
            },
        )
        .unwrap()["tasks"][0]
            .clone()
    };

    // Queued: a stage with its clock, and nothing to wait on or report.
    let fresh = row();
    assert_eq!(fresh["stage"], json!("queued"));
    assert!(fresh["stageChangedAt"].is_i64(), "the stage has no clock");
    assert_eq!(fresh["waiting"], json!([]));
    assert_eq!(fresh["blocker"], json!(null));
    assert_eq!(fresh["result"], json!(null));

    // A question is `person/answer`, and the question itself is what the person
    // has to answer, so the card may show it.
    crate::task_stage::waiting_open(
        &db,
        &json!({
            "sessionId": session,
            "requestId": "req-1",
            "kind": "ask",
            "question": "Which environment should the fix run against?",
            "options": ["staging", "production"],
        }),
    )
    .unwrap();
    let asked = row();
    assert_eq!(asked["stage"], json!("person/answer"));
    assert_eq!(
        asked["waiting"],
        json!([{
            "question": "Which environment should the fix run against?",
            "options": ["staging", "production"],
        }])
    );

    // A permission request is a tool and a reason, not a question: the stage is
    // the plugin's business, the tool the agent asked for is the conversation's.
    crate::task_stage::waiting_open(
        &db,
        &json!({
            "sessionId": session,
            "requestId": "req-2",
            "kind": "permission",
            "toolName": "shell",
            "reason": "run the test suite",
        }),
    )
    .unwrap();
    assert_eq!(
        row()["waiting"].as_array().unwrap().len(),
        1,
        "a permission request was reshaped into a question"
    );

    // A delivery writes the summary but does not move the stage; the turn does.
    crate::task_stage::report_ready(
        &db,
        &json!({
            "sessionId": session,
            "summary": "The timeout was a missing retry on a stale token.",
            "acceptance": [{ "criterion": "the test passes", "met": true }],
        }),
    )
    .unwrap();
    assert_eq!(
        row()["result"],
        json!(null),
        "a result appeared before the review stage"
    );

    crate::task_stage::turn_ended(&db, db.conn(), &session, "completed", None).unwrap();
    let delivered = row();
    assert_eq!(delivered["stage"], json!("person/accept"));
    assert_eq!(delivered["waiting"], json!([]));
    assert_eq!(
        delivered["result"],
        json!({ "summary": "The timeout was a missing retry on a stale token." })
    );

    // A blocker the employee reported is prose about where it got stuck; the
    // plugin gets a code, and the prose stays in the conversation.
    crate::task_stage::report_blocked(
        &db,
        &json!({
            "sessionId": session,
            "status": "blocked",
            "where": "src/auth.ts",
            "tried": "re-read the file twice",
            "suggestion": "ask the owner of the auth module",
        }),
    )
    .unwrap();
    let stuck = row();
    assert_eq!(stuck["stage"], json!("blocked"));
    assert_eq!(stuck["blocker"], json!({ "reason": "blocked" }));
    assert_eq!(
        stuck["result"],
        json!(null),
        "a blocked task was still delivering a summary"
    );
    assert!(
        !stuck.to_string().contains("re-read the file twice"),
        "the employee's own words reached a plugin: {stuck}"
    );

    // A failed delivery names its own reason, and that code is the whole answer.
    crate::task_stage::block_delivery(
        &db,
        &created.task.id,
        "push",
        "the remote refused the ref",
    )
    .unwrap();
    let blocked_delivery = row();
    assert_eq!(blocked_delivery["blocker"], json!({ "reason": "delivery" }));
    assert!(
        !blocked_delivery.to_string().contains("the remote refused"),
        "a delivery's diagnostic reached a plugin: {blocked_delivery}"
    );
}

/// The bounds are the write path's, but a row written before they existed still
/// has to fit the shape a plugin reads: the projection applies them again.
#[test]
fn the_ledger_projection_reapplies_the_waiting_bounds_to_an_old_row() {
    let (_dir, db) = database();
    let owner = employee(&db, "Router 后端", "accept-edits", None);
    let created = task(&db, "acme.bot", &owner, "An older row");
    let question = "q".repeat(900);
    let entries: Vec<Value> = (0..10)
        .map(|index| {
            json!({
                "requestId": format!("req-{index}"),
                "kind": "ask",
                "question": question,
                "options": ["a", "b", "c", "d", "e", "f"],
                "openedAt": "2026-11-01T00:00:00.000Z",
            })
        })
        .collect();
    db.conn()
        .execute(
            "UPDATE tasks SET waiting_json=?2 WHERE id=?1",
            params![created.task.id, serde_json::to_string(&entries).unwrap()],
        )
        .unwrap();

    let page = list(
        &db,
        LedgerQuery {
            limit: None,
            cursor: None,
        },
    )
    .unwrap();
    let waiting = page["tasks"][0]["waiting"].as_array().unwrap();
    assert_eq!(waiting.len(), crate::task_stage::MAX_WAITING_REQUESTS);
    assert_eq!(
        waiting[0]["question"].as_str().unwrap().chars().count(),
        crate::task_stage::MAX_WAITING_QUESTION_CHARS
    );
    assert_eq!(
        waiting[0]["options"].as_array().unwrap().len(),
        crate::task_stage::MAX_WAITING_OPTIONS
    );
    assert_eq!(
        waiting[0]["options"][0].as_str().unwrap().chars().count(),
        1,
        "a short option was truncated"
    );
}