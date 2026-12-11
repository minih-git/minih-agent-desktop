//! [INPUT]: one open `rusqlite::Connection` and the `bot_items` rows
//!   `store` writes; `questions` for the settled answers a detail page shows.
//! [OUTPUT]: `timeline` and `detail_of` — the read side of one item.
//! [POS]: `bot_items`' read half. `store` owns the rows and their writes, and
//!   this file owns the assemblies a surface asks for: the detail page's four
//!   sections, one event by id, and the two probes a caller asks about an item
//!   somebody else may have changed.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

use anyhow::Result;
use serde_json::{json, Value};

use super::rules::Limits;
use super::store::{self, Event, Item};
use crate::db::ms_to_ts;

/// The newest events of one item, oldest first, so a timeline reads downward.
pub(crate) fn timeline(conn: &rusqlite::Connection, item_id: &str) -> Result<Vec<Event>> {
    let mut statement = conn.prepare_cached(
        "SELECT id, kind, actor, data_json, created_at FROM bot_item_events
          WHERE item_id = ?1 ORDER BY id DESC LIMIT ?2",
    )?;
    let mut rows = statement
        .query_map(rusqlite::params![item_id, Limits::TIMELINE as i64], |row| {
            let created: i64 = row.get(4)?;
            let encoded: String = row.get(3)?;
            Ok(Event {
                id: row.get(0)?,
                kind: row.get(1)?,
                actor: row.get(2)?,
                data: serde_json::from_str(&encoded).unwrap_or(Value::Null),
                created_at: ms_to_ts(created),
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    rows.reverse();
    Ok(rows)
}

/// The detail page: the item, its links, its timeline, what it still asks, what
/// it already answered, and the live tasks the close guard refuses over.
pub(crate) fn detail_of(conn: &rusqlite::Connection, item: &Item) -> Result<Value> {
    let links = store::links_of(conn, &item.id)?;
    let timeline = timeline(conn, &item.id)?;
    let questions = store::open_questions(conn, &item.id)?;
    let settled = super::questions::settled_questions(conn, &item.id)?;
    let live = store::live_tasks_of(conn, &item.id)?;
    Ok(json!({
        "item": item,
        "links": links,
        "timeline": timeline,
        "questions": questions,
        "answered": settled,
        "liveTasks": live,
    }))
}
