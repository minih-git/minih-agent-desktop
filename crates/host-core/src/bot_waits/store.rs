//! [INPUT]: one open `rusqlite::Connection`, the bot a call names, and the
//!   normalized values `rules::read_create` returns.
//! [OUTPUT]: `WaitRow` and the statements that read and write it — insert,
//!   armed, ended, cancel, fire, due, owed, sent.
//! [POS]: `bot_waits`' row layer. Every status change is a conditional UPDATE on
//!   `status = 'armed'`, so firing twice is one row and cancelling a fired wait
//!   changes nothing: the transition is the database's, not a caller's promise.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

use anyhow::Result;
use rusqlite::{params, OptionalExtension};

use super::rules::NewWait;

/// One wait, as every reader here returns it.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WaitRow {
    pub id: String,
    pub bot_session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,
    /// The item's number in this bot, so a card can say "item 3".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub item_number: Option<i64>,
    pub title: String,
    pub prompt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub on_json: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub by_at: Option<i64>,
    pub expires_at: i64,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fired_reason_json: Option<String>,
    pub created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fired_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cancelled_at: Option<i64>,
}

const SELECT: &str = "SELECT w.id, w.bot_session_id, w.item_id, i.number, w.title, w.prompt,
        w.on_json, w.by_at, w.expires_at, w.status, w.fired_reason_json, w.created_at,
        w.fired_at, w.cancelled_at
   FROM bot_waits w LEFT JOIN bot_items i ON i.id = w.item_id";

fn row_to_wait(row: &rusqlite::Row<'_>) -> rusqlite::Result<WaitRow> {
    Ok(WaitRow {
        id: row.get(0)?,
        bot_session_id: row.get(1)?,
        item_id: row.get(2)?,
        item_number: row.get(3)?,
        title: row.get(4)?,
        prompt: row.get(5)?,
        on_json: row.get(6)?,
        by_at: row.get(7)?,
        expires_at: row.get(8)?,
        status: row.get(9)?,
        fired_reason_json: row.get(10)?,
        created_at: row.get(11)?,
        fired_at: row.get(12)?,
        cancelled_at: row.get(13)?,
    })
}

/// Write one armed wait and answer the row as it stands.
pub(crate) fn insert(
    conn: &rusqlite::Connection,
    bot: &str,
    wait: &NewWait,
    created_turn_origin: Option<&str>,
    now: i64,
) -> Result<WaitRow> {
    let id = uuid::Uuid::new_v4().to_string();
    conn.execute(
        "INSERT INTO bot_waits (
            id, bot_session_id, item_id, title, prompt, on_json, by_at, expires_at,
            status, created_turn_origin, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'armed', ?9, ?10)",
        params![
            id,
            bot,
            wait.item_id,
            wait.title,
            wait.prompt,
            wait.on_json,
            wait.by_at,
            wait.expires_at,
            created_turn_origin,
            now
        ],
    )?;
    get(conn, bot, &id)?.ok_or_else(|| anyhow::anyhow!("the wait vanished after insert"))
}

/// One wait of this bot, or `None` when the id names none.
pub(crate) fn get(conn: &rusqlite::Connection, bot: &str, id: &str) -> Result<Option<WaitRow>> {
    Ok(conn
        .prepare_cached(&format!(
            "{SELECT} WHERE w.bot_session_id = ?1 AND w.id = ?2"
        ))?
        .query_row(params![bot, id], row_to_wait)
        .optional()?)
}

/// How many waits this bot holds armed.
pub(crate) fn armed_count(conn: &rusqlite::Connection, bot: &str) -> Result<i64> {
    Ok(conn.query_row(
        "SELECT COUNT(*) FROM bot_waits WHERE bot_session_id = ?1 AND status = 'armed'",
        params![bot],
        |row| row.get(0),
    )?)
}

/// The bot's armed waits, soonest due first, then its recently ended ones.
///
/// The order is the answer to "what is this bot waiting for": a person reading
/// the Auto-run list wants the next thing at the top, and the finished ones
/// underneath as history rather than as news.
pub(crate) fn list(
    conn: &rusqlite::Connection,
    bot: &str,
    include_ended: bool,
    ended_since: i64,
) -> Result<Vec<WaitRow>> {
    let mut rows = conn
        .prepare_cached(&format!(
            "{SELECT} WHERE w.bot_session_id = ?1 AND w.status = 'armed' ORDER BY w.expires_at ASC"
        ))?
        .query_map(params![bot], row_to_wait)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if include_ended {
        let ended = conn
            .prepare_cached(&format!(
                "{SELECT} WHERE w.bot_session_id = ?1 AND w.status <> 'armed'
                    AND COALESCE(w.fired_at, w.cancelled_at, w.created_at) >= ?2
                  ORDER BY COALESCE(w.fired_at, w.cancelled_at) DESC"
            ))?
            .query_map(params![bot, ended_since], row_to_wait)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows.extend(ended);
    }
    Ok(rows)
}

/// Cancel one armed wait. `false` when it was not armed (already fired, or not
/// this bot's), which is what makes a repeated cancel a no-op.
pub(crate) fn cancel(conn: &rusqlite::Connection, bot: &str, id: &str, now: i64) -> Result<bool> {
    let changed = conn.execute(
        "UPDATE bot_waits SET status = 'cancelled', cancelled_at = ?3
          WHERE id = ?1 AND bot_session_id = ?2 AND status = 'armed'",
        params![id, bot, now],
    )?;
    Ok(changed == 1)
}

/// Fire one armed wait. Idempotent by construction: only a row that is still
/// armed changes, so two runners racing produce one firing and one `false`.
pub(crate) fn fire(
    conn: &rusqlite::Connection,
    id: &str,
    reason_json: &str,
    now: i64,
) -> Result<bool> {
    let changed = conn.execute(
        "UPDATE bot_waits
            SET status = 'fired', fired_at = ?2, fired_reason_json = ?3, mail = 'owed'
          WHERE id = ?1 AND status = 'armed'",
        params![id, now, reason_json],
    )?;
    Ok(changed == 1)
}

/// The armed waits that named `task_id` and one of `stage`.
pub(crate) fn armed_for_task(
    conn: &rusqlite::Connection,
    task_id: &str,
    stage: &str,
) -> Result<Vec<String>> {
    let mut statement = conn.prepare(
        "SELECT id, on_json FROM bot_waits WHERE status = 'armed' AND on_json IS NOT NULL",
    )?;
    let candidates = statement
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut ids = Vec::new();
    for (id, on_json) in candidates {
        let Some((named_task, stages)) = super::rules::stages_of(&on_json) else {
            continue;
        };
        if named_task == task_id && stages.iter().any(|named| named == stage) {
            ids.push(id);
        }
    }
    Ok(ids)
}

/// The armed waits whose expiry has arrived.
pub(crate) fn due(conn: &rusqlite::Connection, now: i64) -> Result<Vec<WaitRow>> {
    Ok(conn
        .prepare_cached(&format!(
            "{SELECT} WHERE w.status = 'armed' AND w.expires_at <= ?1 ORDER BY w.expires_at ASC"
        ))?
        .query_map(params![now], row_to_wait)?
        .collect::<rusqlite::Result<Vec<_>>>()?)
}

/// The fired waits Main has not been told about, oldest first.
///
/// Grouped by bot by the caller: one wake-up per bot, never two at once.
pub(crate) fn owed(conn: &rusqlite::Connection, limit: i64) -> Result<Vec<WaitRow>> {
    Ok(conn
        .prepare_cached(&format!(
            "{SELECT} WHERE w.status = 'fired' AND w.mail = 'owed'
              ORDER BY w.fired_at ASC, w.id ASC LIMIT ?1"
        ))?
        .query_map(params![limit], row_to_wait)?
        .collect::<rusqlite::Result<Vec<_>>>()?)
}

/// Mark the delivered waits sent, and answer how many rows changed.
pub(crate) fn mark_sent(conn: &rusqlite::Connection, ids: &[String]) -> Result<usize> {
    let mut changed = 0;
    for id in ids {
        changed += conn.execute(
            "UPDATE bot_waits SET mail = 'sent' WHERE id = ?1 AND mail = 'owed'",
            params![id],
        )?;
    }
    Ok(changed)
}

/// The item a wait named, as the check-back query needs it.
pub(crate) struct WaitingItem {
    pub id: String,
    pub bot_session_id: String,
    pub number: i64,
    pub title: String,
    pub last_activity_at: i64,
}

/// Items that are `waiting` with nothing watching them and no movement for
/// `stale_before`.
///
/// "Nothing watching" is the whole rule: a bot that armed a wait for the item
/// has said when it will look again, and a second nudge three days later would
/// be a second source of truth about the same silence.
pub(crate) fn unwatched_waiting_items(
    conn: &rusqlite::Connection,
    stale_before: i64,
) -> Result<Vec<WaitingItem>> {
    Ok(conn
        .prepare_cached(
            "SELECT i.id, i.bot_session_id, i.number, i.title, i.last_activity_at
               FROM bot_items i
              WHERE i.status = 'waiting'
                AND i.closed_at IS NULL
                AND i.last_activity_at < ?1
                AND NOT EXISTS (
                  SELECT 1 FROM bot_waits w
                   WHERE w.item_id = i.id AND w.status = 'armed'
                )
              ORDER BY i.last_activity_at ASC",
        )?
        .query_map(params![stale_before], |row| {
            Ok(WaitingItem {
                id: row.get(0)?,
                bot_session_id: row.get(1)?,
                number: row.get(2)?,
                title: row.get(3)?,
                last_activity_at: row.get(4)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?)
}
