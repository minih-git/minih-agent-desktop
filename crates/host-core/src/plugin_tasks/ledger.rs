//! The redacted task ledger: the person's tasks, and where they stand.
//!
//! Split out of the `plugin_tasks` facade so every read-only projection of a
//! task row lives in one place, beside the roster read. Everything here is a
//! query: none of it creates, drives or archives a task, and none of it
//! returns a field that would leak what a person asked for.

use super::{required_id, LIST_MAX_LIMIT};
use crate::db::Database;
use anyhow::{anyhow, Result};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

/// Rows a ledger read returns when the call names no limit, and its cap.
const LIST_DEFAULT_LIMIT: i64 = 50;

/// One redacted ledger row: what a task is, and where it stands.
///
/// The field set is the plugin SDK's `PluginTaskSummary` exactly. Three columns
/// beside the stage are projected narrowly rather than copied: the open
/// questions (a question and its options, never the tool that asked), a
/// blocker's code (never the employee's prose about what it tried) and the
/// delivery summary (only at the review stage). No `sourceUtterance`, no
/// transcript, no report, no mandate.
struct LedgerRow {
    id: String,
    title: String,
    stage: String,
    origin: String,
    plugin_id: Option<String>,
    session_id: String,
    employee_id: String,
    project_id: Option<i64>,
    created_at: i64,
    archived_at: Option<i64>,
    rowid: i64,
    stage_changed_at: Option<i64>,
    waiting: Option<String>,
    blocker: Option<String>,
    result: Option<String>,
}

fn take_chars(value: &str, limit: usize) -> String {
    value.chars().take(limit).collect()
}

/// The open questions, as a plugin may see them.
///
/// Only an `ask` request carries a question. A permission request names a tool
/// and a reason, which is the conversation's business, so it is left out instead
/// of being reshaped into one. The bounds are the write path's own, applied again
/// because a row written before they existed still has to fit this shape.
fn waiting_projection(raw: Option<&str>) -> Value {
    let items: Vec<crate::task_stage::TaskWaiting> = raw
        .and_then(|encoded| serde_json::from_str(encoded).ok())
        .unwrap_or_default();
    let mut out = Vec::new();
    for item in items
        .iter()
        .take(crate::task_stage::MAX_WAITING_REQUESTS)
    {
        let Some(question) = item
            .question
            .as_deref()
            .map(str::trim)
            .filter(|question| !question.is_empty())
        else {
            continue;
        };
        out.push(json!({
            "question": take_chars(question, crate::task_stage::MAX_WAITING_QUESTION_CHARS),
            "options": item
                .options
                .iter()
                .take(crate::task_stage::MAX_WAITING_OPTIONS)
                .map(|option| take_chars(option, crate::task_stage::MAX_WAITING_OPTION_CHARS))
                .collect::<Vec<_>>(),
        }));
    }
    Value::Array(out)
}

/// The blocker's code, never its explanation.
///
/// `stopped` and `delivery` name a reason. A `TaskReport { status: "blocked" }`
/// does not: it carries what the employee tried and suggests, which is exactly
/// the free text a plugin must not hold, so that blocker reads as `blocked`.
fn blocker_projection(raw: Option<&str>) -> Value {
    let Some(parsed) = raw.and_then(|encoded| serde_json::from_str::<Value>(encoded).ok()) else {
        return Value::Null;
    };
    match parsed.get("reason").and_then(Value::as_str) {
        Some(reason) if !reason.trim().is_empty() => json!({ "reason": reason }),
        _ => json!({ "reason": "blocked" }),
    }
}

/// What the employee delivered, and only where the person could act on it.
///
/// A result exists between a delivery and the next turn, and the stage that
/// carries it is `person/accept`; before that there is nothing to report, and a
/// new turn has already cleared the row. Accepting and archiving keep the stage,
/// so a task the person reviewed still says what it delivered.
fn result_projection(stage: &str, raw: Option<&str>) -> Value {
    if stage != "person/accept" {
        return Value::Null;
    }
    let Some(parsed) = raw.and_then(|encoded| serde_json::from_str::<Value>(encoded).ok()) else {
        return Value::Null;
    };
    match parsed.get("summary").and_then(Value::as_str) {
        Some(summary) if !summary.trim().is_empty() => json!({
            "summary": take_chars(summary, crate::task_stage::MAX_RESULT_SUMMARY_CHARS),
        }),
        _ => Value::Null,
    }
}

impl LedgerRow {
    fn to_json(&self) -> Value {
        json!({
            "taskId": self.id,
            "title": self.title,
            "stage": self.stage,
            "origin": self.origin,
            "pluginId": self.plugin_id,
            "sessionId": self.session_id,
            "employeeId": self.employee_id,
            "projectId": self.project_id,
            "createdAt": self.created_at,
            "archivedAt": self.archived_at,
            // A row from a build that predates the column was created in the
            // stage it still holds, so creation time is the honest answer.
            "stageChangedAt": self.stage_changed_at.unwrap_or(self.created_at),
            "waiting": waiting_projection(self.waiting.as_deref()),
            "blocker": blocker_projection(self.blocker.as_deref()),
            "result": result_projection(&self.stage, self.result.as_deref()),
        })
    }

    fn cursor(&self) -> String {
        format!("{}:{}", self.created_at, self.rowid)
    }
}

const LEDGER_SELECT: &str = "SELECT t.id, t.title, t.stage, t.origin, t.plugin_id,
        t.session_id, t.project_id, t.created_at, t.archived_at, t.rowid, t.employee_session_id,
        t.stage_changed_at, t.waiting_json, t.blocker_json, t.result_json
   FROM tasks t";

fn ledger_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<LedgerRow> {
    Ok(LedgerRow {
        id: row.get(0)?,
        title: row.get(1)?,
        stage: row.get(2)?,
        origin: row.get(3)?,
        plugin_id: row.get(4)?,
        session_id: row.get(5)?,
        project_id: row.get(6)?,
        created_at: row.get(7)?,
        archived_at: row.get(8)?,
        rowid: row.get(9)?,
        employee_id: row.get(10)?,
        stage_changed_at: row.get(11)?,
        waiting: row.get(12)?,
        blocker: row.get(13)?,
        result: row.get(14)?,
    })
}
/// The keyset position of a page, `"<createdAtMs>:<rowid>"`.
fn parse_cursor(raw: &str) -> Result<(i64, i64)> {
    let (created_at, rowid) = raw
        .split_once(':')
        .ok_or_else(|| anyhow!("INVALID_ARGUMENT: cursor"))?;
    Ok((
        created_at
            .trim()
            .parse::<i64>()
            .map_err(|_| anyhow!("INVALID_ARGUMENT: cursor"))?,
        rowid
            .trim()
            .parse::<i64>()
            .map_err(|_| anyhow!("INVALID_ARGUMENT: cursor"))?,
    ))
}

/// The ledger: every task of the person's employees, newest first, redacted.
pub struct LedgerQuery<'a> {
    pub limit: Option<i64>,
    pub cursor: Option<&'a str>,
}

/// One page of the redacted ledger.
///
/// Read-only over the roster, which is what `tasks.read` means: the plugin sees
/// that work exists and where it stands, and none of the fields that would leak
/// what a person asked for — no `sourceUtterance`, no `waiting` (a question's
/// text lives there), no progress, report or blocker.
pub fn list(db: &Database, query: LedgerQuery<'_>) -> Result<Value> {
    let limit = query
        .limit
        .unwrap_or(LIST_DEFAULT_LIMIT)
        .clamp(1, LIST_MAX_LIMIT);
    let cursor = query.cursor.map(parse_cursor).transpose()?;
    let (has_cursor, boundary, rowid) = match cursor {
        Some((created_at, rowid)) => (1_i64, created_at, rowid),
        None => (0_i64, 0_i64, 0_i64),
    };
    let mut rows = db
        .conn()
        .prepare_cached(&format!(
            "{LEDGER_SELECT}
              WHERE (?1 = 0 OR t.created_at < ?2 OR (t.created_at = ?2 AND t.rowid < ?3))
              ORDER BY t.created_at DESC, t.rowid DESC
              LIMIT ?4"
        ))?
        .query_map(params![has_cursor, boundary, rowid, limit + 1], ledger_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    // One row past the page is the only honest answer to "is there more".
    let more = rows.len() as i64 > limit;
    rows.truncate(limit as usize);
    let next_cursor = if more {
        rows.last().map(LedgerRow::cursor)
    } else {
        None
    };
    Ok(json!({
        "tasks": rows.iter().map(LedgerRow::to_json).collect::<Vec<_>>(),
        "nextCursor": next_cursor,
    }))
}

/// One row of the ledger, for a task this plugin created.
///
/// A task this plugin did not create answers `NOT_FOUND`, not
/// `PERMISSION_DENIED`: the call must not become a way to learn that somebody
/// else's task exists. The answer is the row itself, the same shape `list`
/// returns, so the caller has one type to read.
pub fn get(db: &Database, plugin_id: &str, task_id: &str) -> Result<Value> {
    let plugin_id = required_id(plugin_id, "pluginId")?;
    let task_id = required_id(task_id, "taskId")?;
    let row = db
        .conn()
        .prepare_cached(&format!("{LEDGER_SELECT} WHERE t.id=?1 AND t.plugin_id=?2"))?
        .query_row(params![task_id, plugin_id], ledger_row)
        .optional()?
        .ok_or_else(|| anyhow!("NOT_FOUND: task"))?;
    Ok(row.to_json())
}

/// Which plugin created a task, and where the task stands — the host's own
/// reading, for wiring a stage change to the plugins that hear about it.
///
/// It answers for any task, including one no plugin created (`null`), so the
/// caller needs no second lookup; a task that does not exist is `NOT_FOUND`.
/// The stage facts travel with the owner because one call decides both who is
/// told and what the event says, and two reads could describe two stages.
pub fn owner(db: &Database, task_id: &str) -> Result<Value> {
    let task_id = required_id(task_id, "taskId")?;
    let row: Option<(Option<String>, String, Option<i64>, i64)> = db
        .conn()
        .prepare_cached(
            "SELECT plugin_id, stage, stage_changed_at, created_at FROM tasks WHERE id=?1",
        )?
        .query_row(params![task_id], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })
        .optional()?;
    let Some((plugin_id, stage, stage_changed_at, created_at)) = row else {
        return Err(anyhow!("NOT_FOUND: task"));
    };
    Ok(json!({
        "taskId": task_id,
        "pluginId": plugin_id,
        "stage": stage,
        "stageChangedAt": stage_changed_at.unwrap_or(created_at),
    }))
}

/// Which task owns a conversation — any task, whatever started it.
///
/// A task's own session is the one destination a plugin page may ask the shell
/// to open (`pi.ui.openSession`), and this is the host's answer to "is that
/// session a task's?". It is deliberately wider than [`owner`]: the jump is a
/// navigation the person could make by hand from the sidebar, so a plugin that
/// may read the task list may point at any task in it. A session no task owns
/// is `NOT_FOUND`, never an empty answer, because the caller has to distinguish
/// "not a task" from "a task with no owner".
pub fn session_task(db: &Database, session_id: &str) -> Result<Value> {
    let session_id = required_id(session_id, "sessionId")?;
    let task_id: Option<String> = db
        .conn()
        .prepare_cached("SELECT id FROM tasks WHERE session_id=?1")?
        .query_row(params![session_id], |row| row.get(0))
        .optional()?;
    let Some(task_id) = task_id else {
        return Err(anyhow!("NOT_FOUND: task"));
    };
    Ok(json!({ "taskId": task_id }))
}
