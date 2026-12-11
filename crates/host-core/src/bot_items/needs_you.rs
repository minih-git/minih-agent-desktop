//! [INPUT]: `crate::state::AppState` and one open `rusqlite::Connection`; the
//!   item questions and the tasks under a bot.
//! [OUTPUT]: `view` (the `botItems.needsYou` answer) and `entries` (the per-bot
//!   rows).
//! [POS]: `bot_items`' 等你 view. One view and two sources, because a second
//!   "what needs me" surface is how a product ends up with three numbers that
//!   disagree: the item questions nobody answered, and every task under the bot
//!   whose stage waits on the person. A task hanging off an item is counted once,
//!   in the item's row, so the badge and the panel cannot double-count; an
//!   accepted completion is not a wait at all, which is the exclusion
//!   `task_status_point` already makes.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

use anyhow::Result;
use serde_json::{json, Value};

use crate::rpc::{AppState, JsonRpcError};

use super::{internal, require_bot_id};

/// The `botItems.needsYou` answer: one count, and the rows it counts.
pub(crate) fn view(state: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let bot = params
        .get("botSessionId")
        .and_then(Value::as_str)
        .map(|id| require_bot_id(state, id))
        .transpose()?;
    let conn = state.db.conn();
    let bots = entries(&conn, bot.as_deref()).map_err(internal)?;
    let count = bots
        .iter()
        .map(|entry| entry.get("count").and_then(Value::as_u64).unwrap_or(0))
        .sum::<u64>();
    Ok(json!({ "count": count, "bots": bots }))
}

/// The per-bot rows of 等你.
///
/// A bot with nothing waiting is left out unless it was named explicitly: the
/// sidebar badge sums this list, and a row of zeroes per bot would make that sum
/// a walk over every bot ever created.
pub(crate) fn entries(conn: &rusqlite::Connection, bot: Option<&str>) -> Result<Vec<Value>> {
    let bots: Vec<String> = {
        let mut statement = conn.prepare(
            "SELECT id FROM sessions
              WHERE role = 'bot' AND deleted_at IS NULL AND (?1 IS NULL OR id = ?1)
              ORDER BY created_at",
        )?;
        let mapped = statement.query_map(rusqlite::params![bot], |row| row.get(0))?;
        mapped.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut rows = Vec::new();
    for bot_session_id in bots {
        let questions: Vec<Value> = {
            let mut statement = conn.prepare(
                "SELECT q.id, q.item_id, i.number, i.title, q.ask, q.options_json, q.recommended
                   FROM bot_item_questions q
                   JOIN bot_items i ON i.id = q.item_id
                  WHERE i.bot_session_id = ?1
                    AND i.status NOT IN ('done','canceled')
                    AND q.answered_at IS NULL AND q.superseded_at IS NULL
                  ORDER BY q.opened_at",
            )?;
            let mapped = statement.query_map(rusqlite::params![bot_session_id], |row| {
                let options: String = row.get(5)?;
                Ok(json!({
                    "kind": "question",
                    "questionId": row.get::<_, String>(0)?,
                    "itemId": row.get::<_, String>(1)?,
                    "number": row.get::<_, i64>(2)?,
                    "title": row.get::<_, String>(3)?,
                    "ask": row.get::<_, String>(4)?,
                    "options": serde_json::from_str::<Value>(&options).unwrap_or(json!([])),
                    "recommended": row.get::<_, Option<i64>>(6)?,
                }))
            })?;
            mapped.collect::<rusqlite::Result<Vec<_>>>()?
        };
        let tasks: Vec<Value> = {
            let mut statement = conn.prepare(
                "SELECT t.id, t.session_id, t.title, t.stage
                   FROM tasks t
                  WHERE t.employee_session_id = ?1
                    AND t.archived_at IS NULL
                    AND t.item_id IS NULL
                    AND t.stage IN ('person/answer','person/accept')
                    AND NOT (t.stage = 'person/accept' AND t.accepted_at IS NOT NULL)
                  ORDER BY t.created_at",
            )?;
            let mapped = statement.query_map(rusqlite::params![bot_session_id], |row| {
                Ok(json!({
                    "kind": "task",
                    "taskId": row.get::<_, String>(0)?,
                    "taskSessionId": row.get::<_, String>(1)?,
                    "title": row.get::<_, String>(2)?,
                    "stage": row.get::<_, String>(3)?,
                }))
            })?;
            mapped.collect::<rusqlite::Result<Vec<_>>>()?
        };
        let count = (questions.len() + tasks.len()) as u64;
        if count == 0 && bot.is_none() {
            continue;
        }
        rows.push(json!({
            "botSessionId": bot_session_id,
            "count": count,
            "questions": questions,
            "tasks": tasks,
        }));
    }
    Ok(rows)
}
