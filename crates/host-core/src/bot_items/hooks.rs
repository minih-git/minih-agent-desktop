//! [INPUT]: one open `rusqlite::Connection` and the fact a task's stage moved —
//!   the task, the stage and its sequence number.
//! [OUTPUT]: `on_task_stage` (the deduplicated `task_stage` event, owed to the
//!   bot) and `recover` (the same event for every stage the startup fence
//!   settled).
//! [POS]: `bot_items`' reaction half. It is called from `task_stage::move_stage`,
//!   inside that function's own transaction, so an item's timeline and its
//!   worker's stage cannot disagree; and from the startup fence's aftermath,
//!   because a task the fence moved never passed through `move_stage`.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

use anyhow::Result;
use rusqlite::OptionalExtension;
use serde_json::{json, Value};

use super::rules::{Actor, Status};
use super::store;

/// The three stages a bot can act on. A worker that started running, or one
/// whose turn ended in a report the bot has not read yet, is not news the ledger
/// has to deliver: `person/accept`, `failed` and `blocked` are the ones where the
/// bot's next move depends on something other than itself.
const ANNOUNCED: [&str; 3] = ["person/accept", "failed", "blocked"];

/// Announce one worker's stage to the item it hangs off, once per stage sequence.
///
/// `dedupe_key` names the task and the sequence, so a repeated write of the same
/// fact is one event and a later move back to the same stage (a new sequence) is
/// a new one. A task with no item, or an item already closed, produces nothing:
/// there is nobody left to act on it.
pub(crate) fn on_task_stage(
    conn: &rusqlite::Connection,
    task_id: &str,
    stage: &str,
    stage_seq: i64,
) -> Result<Option<i64>> {
    if !ANNOUNCED.contains(&stage) {
        return Ok(None);
    }
    // A wait names a task, and a task may belong to no item, so the waits are
    // fired before the item lookup below can decide there is nothing to
    // announce. Same transaction: a stage that rolls back fires nothing.
    crate::bot_waits::fire::on_task_stage(conn, task_id, stage)?;
    let row: Option<(Option<String>, String, String, String)> = conn
        .query_row(
            "SELECT t.item_id, t.title, t.employee_session_id, t.session_id
               FROM tasks t WHERE t.id = ?1 AND t.archived_at IS NULL",
            rusqlite::params![task_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;
    let Some((Some(item_id), title, employee, session_id)) = row else {
        return Ok(None);
    };
    let Some(item) = store::get_by_id(conn, &item_id)? else {
        return Ok(None);
    };
    if Status::parse(&item.status).is_some_and(Status::is_closed) {
        return Ok(None);
    }
    let blocker: Option<String> = conn
        .query_row(
            "SELECT blocker_json FROM tasks WHERE id = ?1",
            rusqlite::params![task_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    let event = store::write_event(
        conn,
        &item_id,
        "task_stage",
        Actor::Host,
        &json!({
            "taskId": task_id,
            "taskSessionId": session_id,
            "taskTitle": title,
            "botSessionId": employee,
            "stage": stage,
            "stageSeq": stage_seq,
            "blocker": blocker.and_then(|encoded| serde_json::from_str::<Value>(&encoded).ok()),
        }),
        Some("owed"),
        Some(&format!("task-stage:{task_id}:{stage_seq}")),
    )?;
    if event.is_some() {
        store::touch(conn, &item_id)?;
    }
    Ok(event)
}

/// Settle the item events the startup fence left unannounced.
///
/// The fence aborts `running` turns and moves the tasks that held them into
/// `blocked`, but it does not go through `move_stage`, so an item whose worker
/// was interrupted would never hear about it — the same failure class slice 4a
/// found in derived state. This walks exactly the stages the fence can leave
/// behind and announces them through the one deduplicated writer, so running it
/// on every start is a no-op once the events exist.
pub(crate) fn recover(conn: &rusqlite::Connection) -> Result<usize> {
    let waiting: Vec<(String, String, i64)> = {
        let mut statement = conn.prepare(
            "SELECT t.id, t.stage, t.stage_seq FROM tasks t
              WHERE t.archived_at IS NULL
                AND t.item_id IS NOT NULL
                AND t.stage IN ('person/accept','failed','blocked')",
        )?;
        let mapped = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
        mapped.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut written = 0;
    for (task_id, stage, seq) in waiting {
        if on_task_stage(conn, &task_id, &stage, seq)?.is_some() {
            written += 1;
        }
    }
    // A wait may watch a task that hangs off no item, so the item pass above
    // cannot have covered it: the same startup settle applies to waits.
    crate::bot_waits::fire::recover(conn)?;
    Ok(written)
}
