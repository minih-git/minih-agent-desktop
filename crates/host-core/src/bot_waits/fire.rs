//! [INPUT]: one open `rusqlite::Connection` and the fact a task's stage moved —
//!   the task, the stage and the moment.
//! [OUTPUT]: `on_task_stage` (fires every armed wait watching that task and
//!   stage) and `recover` (the same for every stage the startup fence settled).
//! [POS]: `bot_waits`' event half, called from `bot_items::hooks::on_task_stage`
//!   inside the transaction that moved the stage, so a wait cannot fire for a
//!   stage that was rolled back. It is deliberately independent of the item the
//!   task hangs off: a wait names a task, and a task may belong to no item.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

use anyhow::Result;
use serde_json::json;

use super::store;
use crate::db::now_ms;

/// The three stages a wait can name. The same three an item's timeline
/// announces, because they are the three where somebody else's move is the
/// reason to come back.
pub(crate) const ANNOUNCED: [&str; 3] = ["person/accept", "failed", "blocked"];

/// Fire the armed waits that named this task and this stage.
///
/// Returns how many fired. `store::fire` only changes a row that is still
/// `armed`, so a second call for the same stage — a retry, a fence that settles
/// the same task twice — fires nothing and returns zero.
pub(crate) fn on_task_stage(
    conn: &rusqlite::Connection,
    task_id: &str,
    stage: &str,
) -> Result<usize> {
    if !ANNOUNCED.contains(&stage) {
        return Ok(0);
    }
    let now = now_ms();
    let reason = json!({
        "kind": "event",
        "at": now,
        "event": { "kind": "taskStage", "taskId": task_id, "stage": stage },
    });
    let mut fired = 0;
    for id in store::armed_for_task(conn, task_id, stage)? {
        if store::fire(conn, &id, &reason.to_string(), now)? {
            fired += 1;
        }
    }
    Ok(fired)
}

/// The stage a task holds, for the startup pass.
pub(crate) fn recover(conn: &rusqlite::Connection) -> Result<usize> {
    let stages: Vec<(String, String)> = {
        let mut statement = conn.prepare(
            "SELECT id, stage FROM tasks
              WHERE archived_at IS NULL
                AND stage IN ('person/accept','failed','blocked')",
        )?;
        let mapped = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
        mapped.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut fired = 0;
    for (task_id, stage) in stages {
        fired += on_task_stage(conn, &task_id, &stage)?;
    }
    Ok(fired)
}
