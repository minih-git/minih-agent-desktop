//! `task.reassign`: the delivery that starts the work under its new employee.
//!
//! Reassigning is a **new dispatch**, not a message: the person picked an
//! employee, and that click is the authorization (see `task_stage::reassign`).
//! What was missing was the other half of a dispatch. `task.restart` writes its
//! delivery inside the transaction that re-points the task, and this module is
//! the same write for a reassignment, so the task row and the row that starts it
//! cannot disagree.
//!
//! Main used to send this delivery itself, with a fabricated `sourceTurnId`.
//! The host's hop budget requires that turn to be running in the sender's
//! session, so the send was always refused and the new task never started. The
//! delivery is now written where the task is created, and Main only starts it.
//!
//! Three facts are deliberate and not the defaults of `send`:
//!
//! - **`notify_on_completion` is false.** The requester is the person, who
//!   follows the work through its task card; a receipt would wake the employee
//!   the work left, which is neither the requester nor interested.
//! - **the ceiling is the new session's own effective mode.** A reassignment
//!   runs at the assignee's mode by construction, so a wider assignee is not
//!   refused for the departing employee's narrower one. This is the same rule a
//!   follow-up uses: nothing here narrows what the new employee may do.
//! - **no mandate.** No card was confirmed; the person's click on the employee
//!   is the decision, and a mandate would claim an authorization nobody wrote.

use super::repository::{self, Message};
use super::{permissions, BUILTIN_OWNER, DEFAULT_HOPS};
use crate::db::{ms_to_ts, now_ms, Database};
use crate::tasks;
use anyhow::Result;
use rusqlite::params;
use uuid::Uuid;

/// The idempotency key of one reassignment.
///
/// The pair of task ids names the one delivery this reassignment may write, so a
/// repeated request answers the row the first one made instead of starting the
/// work twice.
fn key(previous: &tasks::Task, created: &tasks::Task) -> String {
    format!("task-reassign:{}:{}", previous.id, created.id)
}

/// Write the delivery that starts `created`, on the caller's transaction.
///
/// `source` is the task the work came from: the departing employee is the
/// session the ledger names as the sender, which keeps the provenance every
/// other row of this work already has. It is never the new employee, because a
/// session may not deliver work to itself.
pub(crate) fn write_in(
    db: &Database,
    conn: &rusqlite::Connection,
    previous: &tasks::Task,
    created: &tasks::Task,
    goal: &str,
) -> Result<Message> {
    let key = key(previous, created);
    let source = previous.employee_session_id.as_str();
    if let Some(existing) = repository::existing(db, BUILTIN_OWNER, source, &key)? {
        conn.execute(
            "UPDATE tasks SET delivery_id=?2 WHERE id=?1",
            params![created.id, existing.id],
        )?;
        return Ok(existing);
    }
    let at = ms_to_ts(now_ms());
    let message = Message {
        id: Uuid::new_v4().to_string(),
        plugin_id: BUILTIN_OWNER.into(),
        source_title: repository::title(db, source)?,
        source_session_id: source.to_owned(),
        target_title: repository::title(db, &created.session_id)?,
        target_session_id: created.session_id.clone(),
        kind: "task".into(),
        content: goal.to_owned(),
        status: "queued".into(),
        notify_on_completion: false,
        turn_id: None,
        host_turn_id: None,
        reply_to_message_id: None,
        result: None,
        error: None,
        created_at: at.clone(),
        updated_at: at,
        remaining_hops: DEFAULT_HOPS,
        // The assignee's own mode: the new task session was created at it in
        // this same transaction, and `begin_turn` compares it with itself.
        permission_ceiling: permissions::effective_mode(db, &created.session_id)?,
        mandate_json: None,
        stage: None,
        report_seq: 0,
    };
    repository::insert_on(conn, &message, &key)?;
    conn.execute(
        "UPDATE tasks SET delivery_id=?2 WHERE id=?1",
        params![created.id, message.id],
    )?;
    Ok(message)
}

/// The one write, reachable from a sibling module's test without re-creating a
/// second task to observe idempotency on.
#[cfg(test)]
pub(crate) fn write_for_test(
    db: &Database,
    previous: &tasks::Task,
    created: &tasks::Task,
    goal: &str,
) -> Result<Message> {
    let tx = db.conn().unchecked_transaction()?;
    let message = write_in(db, &tx, previous, created, goal)?;
    tx.commit()?;
    Ok(message)
}
