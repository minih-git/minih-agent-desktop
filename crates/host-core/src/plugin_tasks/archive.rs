//! `pi.tasks.archive`: a plugin ending its own work.
//!
//! Which tasks a plugin may end is a question about the stage, not about the
//! click. Work that is still running — `queued`, `working`, `waiting`,
//! `person/answer` — is not the plugin's to throw away, so it is refused instead
//! of archived and forgotten. Three stages may end: `failed`, the review stage
//! `person/accept`, and a `blocked` task the person stopped, which has nobody
//! left to wake. A `blocked` task somebody still has to decide about is not one
//! of them.
//!
//! The archive itself is [`crate::tasks::archive`], the same call the person's
//! own button makes: the row and its session leave the sidebar together, the
//! lesson extraction is stamped, and a relay step behind it is orphaned. What
//! precedes it — the workspace cleanup that refuses when unpushed work would be
//! lost — belongs to the RPC layer, which owns the git runner.

use super::required_id;
use crate::db::Database;
use anyhow::{anyhow, Result};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

/// What archiving this task owes before the row leaves the open list.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ArchiveStep {
    /// The review stage: accept, then archive, exactly as the person's own
    /// "accept" does. Archiving reviewed work is consenting to it.
    Accept,
    /// Already ended (`failed`, or a `blocked` task the person stopped).
    Plain,
}

/// Whether this plugin may archive this task, and what it owes first.
///
/// A task another plugin created is `NOT_FOUND`, like every other manage-scoped
/// call: the surface may not be used to learn that somebody else's work exists.
/// A running task is `INVALID_STATE`, which is a different answer and says so:
/// the caller has found its own task and is asking too early.
pub(crate) fn archivable(db: &Database, plugin_id: &str, task_id: &str) -> Result<ArchiveStep> {
    let plugin_id = required_id(plugin_id, "pluginId")?;
    let task_id = required_id(task_id, "taskId")?;
    let row: Option<(String, Option<String>)> = db
        .conn()
        .prepare_cached("SELECT stage, blocker_json FROM tasks WHERE id=?1 AND plugin_id=?2")?
        .query_row(params![task_id, plugin_id], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .optional()?;
    let Some((stage, blocker)) = row else {
        return Err(anyhow!("NOT_FOUND: task"));
    };
    match stage.as_str() {
        "person/accept" => Ok(ArchiveStep::Accept),
        "failed" => Ok(ArchiveStep::Plain),
        "blocked" => {
            if stopped(&blocker) {
                Ok(ArchiveStep::Plain)
            } else {
                Err(anyhow!(
                    "INVALID_STATE: this task is blocked and somebody still has to decide about it"
                ))
            }
        }
        other => Err(anyhow!(
            "INVALID_STATE: a task in '{other}' is still running"
        )),
    }
}

/// `blocked(reason = "stopped")`, and only that.
///
/// The person's own stop writes `{"reason":"stopped"}`; a failed delivery and an
/// employee's report write their own shapes, and those are the cases where
/// archiving would bury a question.
fn stopped(blocker: &Option<String>) -> bool {
    blocker
        .as_deref()
        .and_then(|encoded| serde_json::from_str::<Value>(encoded).ok())
        .and_then(|parsed| {
            parsed
                .get("reason")
                .and_then(Value::as_str)
                .map(|reason| reason == "stopped")
        })
        .unwrap_or(false)
}

/// Archive one of this plugin's own tasks.
///
/// The stage is checked again here rather than trusted from a earlier read: the
/// caller cleans up the workspace in between, and a task that started running
/// while that happened must not be archived under the older answer.
pub fn archive(db: &Database, plugin_id: &str, task_id: &str) -> Result<Value> {
    let step = archivable(db, plugin_id, task_id)?;
    if step == ArchiveStep::Accept {
        crate::task_stage::accept(db, &json!({ "taskId": task_id }))?;
    }
    crate::tasks::archive(db, &json!({ "taskId": task_id }))
}
