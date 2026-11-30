//! Ending a plugin's own work, and the quotas a manifest may declare.
//!
//! Both are about the same question — how much of the person's task list a
//! plugin may hold and when it may let go — so they are checked here, next to
//! the data layer that answers them.
use super::*;

/// One task driven to the stage a test needs, through the host's own writer.
fn staged(db: &Database, plugin: &str, employee_id: &str, stage: &str) -> Created {
    let created = task(db, plugin, employee_id, "Ship the fix");
    let session = created.task.session_id.clone();
    match stage {
        "person/accept" => {
            crate::task_stage::report_ready(
                db,
                &json!({ "sessionId": session, "summary": "Done and checked." }),
            )
            .unwrap();
            crate::task_stage::turn_ended(db, db.conn(), &session, "completed", None).unwrap();
        }
        "failed" => {
            crate::task_stage::turn_ended(db, db.conn(), &session, "error", Some("AGENT_CRASHED"))
                .unwrap();
        }
        "stopped" => {
            crate::task_stage::turn_ended(db, db.conn(), &session, "aborted", None).unwrap();
        }
        "delivery-blocked" => {
            crate::task_stage::block_delivery(db, &created.task.id, "push", "the remote refused")
                .unwrap();
        }
        other => panic!("unknown stage fixture: {other}"),
    }
    created
}

#[test]
fn a_task_may_end_at_the_review_stage_a_failure_or_the_persons_own_stop() {
    let (_dir, db) = database();
    let owner = employee(&db, "Router 后端", "accept-edits", None);

    for (stage, expected) in [
        ("person/accept", ArchiveStep::Accept),
        ("failed", ArchiveStep::Plain),
        ("stopped", ArchiveStep::Plain),
    ] {
        let created = staged(&db, "acme.bot", &owner, stage);
        assert_eq!(
            archivable(&db, "acme.bot", &created.task.id)
                .unwrap_or_else(|error| { panic!("{stage} should be archivable: {error}") }),
            expected,
            "{stage}"
        );
    }
}

#[test]
fn work_that_is_still_running_is_not_the_plugins_to_throw_away() {
    let (_dir, db) = database();
    let owner = employee(&db, "Router 后端", "accept-edits", None);

    // A fresh task is `queued`; a question makes it `person/answer`. Both are
    // work somebody is still holding, so archiving is refused rather than
    // quietly abandoning it.
    let queued = task(&db, "acme.bot", &owner, "Fresh");
    crate::task_stage::waiting_open(
        &db,
        &json!({
            "sessionId": queued.task.session_id,
            "requestId": "req-1",
            "kind": "ask",
            "question": "Which branch?",
        }),
    )
    .unwrap();
    for (label, task_id) in [
        ("person/answer", queued.task.id.as_str()),
        (
            "queued",
            task(&db, "acme.bot", &owner, "Untouched").task.id.as_str(),
        ),
        (
            "delivery-blocked",
            staged(&db, "acme.bot", &owner, "delivery-blocked")
                .task
                .id
                .as_str(),
        ),
    ] {
        let error = archivable(&db, "acme.bot", task_id)
            .unwrap_err()
            .to_string();
        assert!(
            error.starts_with("INVALID_STATE:"),
            "{label} answered {error}"
        );
    }
}

#[test]
fn another_plugins_task_is_not_found_rather_than_refused() {
    let (_dir, db) = database();
    let owner = employee(&db, "Router 后端", "accept-edits", None);
    let created = staged(&db, "acme.bot", &owner, "person/accept");
    let error = archivable(&db, "acme.other", &created.task.id)
        .unwrap_err()
        .to_string();
    assert!(error.starts_with("NOT_FOUND:"), "{error}");
}

/// Archiving reviewed work is consenting to it: the row leaves the open list
/// *and* carries the acceptance the person's own button writes.
#[test]
fn archiving_the_review_stage_accepts_it_first() {
    let (_dir, db) = database();
    let owner = employee(&db, "Router 后端", "accept-edits", None);
    let created = staged(&db, "acme.bot", &owner, "person/accept");

    let archived = archive(&db, "acme.bot", &created.task.id).unwrap();
    assert!(archived["task"]["archivedAt"].is_string());
    let accepted = crate::tasks::get_task(&db, &created.task.id)
        .unwrap()
        .unwrap()
        .accepted_at;
    assert!(accepted.is_some(), "archiving did not accept the work");
    // The session leaves the sidebar with the task.
    let session_archived: Option<i64> = db
        .conn()
        .query_row(
            "SELECT archived_at FROM sessions WHERE id=?1",
            params![created.task.session_id],
            |row| row.get(0),
        )
        .unwrap();
    assert!(session_archived.is_some());
}

/// A declared quota is honoured up to the host's own ceiling, and an absent one
/// keeps the default: a plugin asking for a thousand tasks gets the cap, one
/// asking for nothing is not punished.
#[test]
fn a_declared_quota_is_bounded_by_the_host_ceiling() {
    let grant = |open: Option<i64>, hourly: Option<i64>| {
        Grant::with_limits("acme.bot", None, open, hourly).unwrap()
    };
    assert_eq!(grant(None, None).max_open_tasks, MAX_OPEN_TASKS_PER_PLUGIN);
    assert_eq!(grant(None, None).max_creates_per_hour, HOURLY_CREATE_LIMIT);
    assert_eq!(grant(Some(25), Some(40)).max_open_tasks, 25);
    assert_eq!(grant(Some(25), Some(40)).max_creates_per_hour, 40);
    assert_eq!(
        grant(Some(1_000), Some(1_000)).max_open_tasks,
        MAX_OPEN_TASKS_CEILING
    );
    assert_eq!(
        grant(Some(1_000), Some(1_000)).max_creates_per_hour,
        HOURLY_CREATE_CEILING
    );
    // Zero and negatives read as "not declared", not as "no tasks at all".
    assert_eq!(
        grant(Some(0), Some(-4)).max_open_tasks,
        MAX_OPEN_TASKS_PER_PLUGIN
    );
}

/// The declared quota is what `create` measures against, so a plugin that asked
/// for two open tasks can hold two.
#[test]
fn create_stops_at_the_declared_open_task_quota() {
    let (_dir, db) = database();
    let owner = employee(&db, "Router 后端", "accept-edits", None);
    let grant = Grant::with_limits("acme.bot", None, Some(2), None).unwrap();
    let request = |title: &'static str| CreateRequest {
        employee_id: &owner,
        title,
        prompt: PROMPT,
        project_id: None,
        max_permission: None,
    };

    crate::plugin_tasks::create(&db, &grant, request("One")).unwrap();
    crate::plugin_tasks::create(&db, &grant, request("Two")).unwrap();
    let error = crate::plugin_tasks::create(&db, &grant, request("Three"))
        .unwrap_err()
        .to_string();
    assert!(error.starts_with("LIMIT_EXCEEDED:"), "{error}");
    assert!(error.contains("its quota is 2"), "{error}");
}
