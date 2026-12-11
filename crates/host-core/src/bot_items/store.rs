//! [INPUT]: one open `rusqlite::Connection` (the database's, or a caller's own
//!   transaction), the bot session an item belongs to, and the shapes `rules`
//!   already validated.
//! [OUTPUT]: the row readers (`Item`, `ItemSummary`, `Link`, `Event`,
//!   `Question`, `OwedEvent`) and the writers every entry point shares —
//!   `insert_item`, `next_number`, `bump`, `write_event`, `insert_question`,
//!   `supersede_open_questions`, `answer_question`, `live_tasks_of`,
//!   `ordered_page`.
//! [POS]: `bot_items`' persistence half. It writes rows and reads them back in
//!   the shape a surface renders; it decides nothing. Every rule lives in
//!   `rules`, and the RPC entry points in `mod` call both, so a second surface
//!   (the task-stage hook, the mail drain) reuses this file instead of
//!   re-implementing a write.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

use anyhow::Result;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

use super::rules::{Actor, Limits, Status};
use crate::db::{ms_to_ts, now_ms};

/// One item as the panel and the detail page read it.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Item {
    pub id: String,
    pub bot_session_id: String,
    pub number: i64,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub done_means: Option<String>,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub waiting_note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub close_note: Option<String>,
    pub version: i64,
    pub created_at: String,
    pub updated_at: String,
    pub last_activity_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub closed_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin_session_id: Option<String>,
}

/// One row of the panel's list: an item, its links, and its open question.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ItemSummary {
    #[serde(flatten)]
    pub item: Item,
    pub links: Vec<Link>,
    pub questions: Vec<Question>,
}

/// A task, a pull request or a URL hanging off an item.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Link {
    pub kind: String,
    pub reference: String,
    pub added_at: String,
    /// For a task link: its current stage and session, which is what the row
    /// shows beside the worker. `None` for a URL, and for a task whose session
    /// is gone.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_stage: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_archived: Option<bool>,
}

/// One line of the item's timeline.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Event {
    pub id: i64,
    pub kind: String,
    pub actor: String,
    pub data: Value,
    pub created_at: String,
}

/// One question the item is waiting on, answered or not.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Question {
    pub id: String,
    pub item_id: String,
    pub ask: String,
    pub options: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recommended: Option<i64>,
    pub opened_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub answered_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub answer: Option<String>,
    pub superseded: bool,
}

/// One owed event, as the mail drain reads it.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OwedEvent {
    pub event_id: i64,
    pub item_id: String,
    pub bot_session_id: String,
    pub number: i64,
    pub title: String,
    pub kind: String,
    pub actor: String,
    pub data: Value,
    pub created_at: String,
}

const ITEM_COLUMNS: &str = "id, bot_session_id, number, origin_session_id, title, description,
     done_means, status, waiting_note, close_note, version, created_at, updated_at,
     last_activity_at, closed_at";

fn item_from(row: &rusqlite::Row<'_>) -> rusqlite::Result<Item> {
    let created: i64 = row.get(11)?;
    let updated: i64 = row.get(12)?;
    let activity: i64 = row.get(13)?;
    let closed: Option<i64> = row.get(14)?;
    Ok(Item {
        id: row.get(0)?,
        bot_session_id: row.get(1)?,
        number: row.get(2)?,
        origin_session_id: row.get(3)?,
        title: row.get(4)?,
        description: row.get(5)?,
        done_means: row.get(6)?,
        status: row.get(7)?,
        waiting_note: row.get(8)?,
        close_note: row.get(9)?,
        version: row.get(10)?,
        created_at: ms_to_ts(created),
        updated_at: ms_to_ts(updated),
        last_activity_at: ms_to_ts(activity),
        closed_at: closed.map(ms_to_ts),
    })
}

/// The next human-readable number inside one bot.
///
/// `MAX(number) + 1` rather than a count: a number is never reused, so "item 3"
/// means the same row for as long as the database exists, even after somebody
/// closes item 2.
pub(crate) fn next_number(conn: &rusqlite::Connection, bot_session_id: &str) -> Result<i64> {
    let highest: Option<i64> = conn.query_row(
        "SELECT MAX(number) FROM bot_items WHERE bot_session_id = ?1",
        params![bot_session_id],
        |row| row.get(0),
    )?;
    Ok(highest.unwrap_or(0) + 1)
}

/// Insert one item and its `created` event. The caller owns the transaction.
pub(crate) fn insert_item(
    conn: &rusqlite::Connection,
    bot_session_id: &str,
    origin_session_id: Option<&str>,
    title: &str,
    description: Option<&str>,
    done_means: Option<&str>,
) -> Result<Item> {
    let number = next_number(conn, bot_session_id)?;
    let id = uuid::Uuid::new_v4().to_string();
    let now = now_ms();
    conn.execute(
        "INSERT INTO bot_items
         (id, bot_session_id, number, origin_session_id, title, description, done_means,
          status, version, created_at, updated_at, last_activity_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'planned', 1, ?8, ?8, ?8)",
        params![
            id,
            bot_session_id,
            number,
            origin_session_id,
            title,
            description,
            done_means,
            now
        ],
    )?;
    write_event(
        conn,
        &id,
        "created",
        Actor::Bot,
        &json!({ "title": title }),
        None,
        None,
    )?;
    get_by_id(conn, &id)?.ok_or_else(|| anyhow::anyhow!("INTERNAL: the item just written is gone"))
}

/// One item by row id.
pub(crate) fn get_by_id(conn: &rusqlite::Connection, id: &str) -> Result<Option<Item>> {
    Ok(conn
        .prepare_cached(&format!(
            "SELECT {ITEM_COLUMNS} FROM bot_items WHERE id = ?1"
        ))?
        .query_row(params![id], item_from)
        .optional()?)
}

/// One item by the number a person reads.
pub(crate) fn get_by_number(
    conn: &rusqlite::Connection,
    bot_session_id: &str,
    number: i64,
) -> Result<Option<Item>> {
    Ok(conn
        .prepare_cached(&format!(
            "SELECT {ITEM_COLUMNS} FROM bot_items WHERE bot_session_id = ?1 AND number = ?2"
        ))?
        .query_row(params![bot_session_id, number], item_from)
        .optional()?)
}

/// Move one item forward: the new status and note, one version, one activity
/// stamp. The caller has already checked the transition and the version.
pub(crate) fn apply_status(
    conn: &rusqlite::Connection,
    id: &str,
    status: Status,
    waiting_note: Option<&str>,
) -> Result<()> {
    let now = now_ms();
    let changed = conn.execute(
        "UPDATE bot_items
            SET status = ?2, waiting_note = ?3, version = version + 1,
                updated_at = ?4, last_activity_at = ?4
          WHERE id = ?1",
        params![id, status.as_str(), waiting_note, now],
    )?;
    if changed == 0 {
        return Err(anyhow::anyhow!("NOT_FOUND: item"));
    }
    Ok(())
}

/// Close one item. `done` and `canceled` are the only two ways in, and this is
/// the only function that writes them.
pub(crate) fn close(
    conn: &rusqlite::Connection,
    id: &str,
    status: Status,
    note: Option<&str>,
) -> Result<()> {
    let now = now_ms();
    let changed = conn.execute(
        "UPDATE bot_items
            SET status = ?2, close_note = ?3, closed_at = ?4, version = version + 1,
                updated_at = ?4, last_activity_at = ?4
          WHERE id = ?1",
        params![id, status.as_str(), note, now],
    )?;
    if changed == 0 {
        return Err(anyhow::anyhow!("NOT_FOUND: item"));
    }
    Ok(())
}

/// One write's activity stamp, without a version: a comment is not a decision
/// about the item's state, so a panel holding a stale version can still post it.
pub(crate) fn touch(conn: &rusqlite::Connection, id: &str) -> Result<()> {
    let now = now_ms();
    conn.execute(
        "UPDATE bot_items SET updated_at = ?2, last_activity_at = ?2 WHERE id = ?1",
        params![id, now],
    )?;
    Ok(())
}

/// Write one timeline event, and make it owed to the bot when `mail` says so.
///
/// `dedupe_key` is what makes the same fact one row even when the writing path
/// runs twice: the unique index refuses the second and this returns `None`
/// rather than an error, because a repeated delivery of a fact is not a failure.
pub(crate) fn write_event(
    conn: &rusqlite::Connection,
    item_id: &str,
    kind: &str,
    actor: Actor,
    data: &Value,
    mail: Option<&str>,
    dedupe_key: Option<&str>,
) -> Result<Option<i64>> {
    let mut encoded = serde_json::to_string(data)?;
    if encoded.len() > 8_192 {
        // The column's CHECK would refuse it; trimming to a marker is the honest
        // answer, since a timeline entry is a summary and never the payload.
        encoded = json!({ "truncated": true }).to_string();
    }
    let changed = conn.execute(
        "INSERT INTO bot_item_events (item_id, kind, actor, data_json, mail, dedupe_key, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(dedupe_key) DO NOTHING",
        params![
            item_id,
            kind,
            actor.as_str(),
            encoded,
            mail,
            dedupe_key,
            now_ms()
        ],
    )?;
    if changed == 0 {
        return Ok(None);
    }
    Ok(Some(conn.last_insert_rowid()))
}

/// Insert one question the item waits on.
pub(crate) fn insert_question(
    conn: &rusqlite::Connection,
    item_id: &str,
    ask: &str,
    options: &[String],
    recommended: Option<usize>,
) -> Result<String> {
    let id = uuid::Uuid::new_v4().to_string();
    conn.execute(
        "INSERT INTO bot_item_questions
         (id, item_id, ask, options_json, recommended, opened_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            id,
            item_id,
            ask,
            serde_json::to_string(options)?,
            recommended.map(|index| index as i64),
            now_ms()
        ],
    )?;
    Ok(id)
}

/// Mark every open question of one item superseded, and answer how many moved.
///
/// A newer set of questions replaces an older one: keeping both would put two
/// cards in front of the person for one decision, and the older one's answer
/// would arrive at a question the bot has stopped asking.
pub(crate) fn supersede_open_questions(
    conn: &rusqlite::Connection,
    item_id: &str,
) -> Result<Vec<String>> {
    let now = now_ms();
    let open: Vec<String> = {
        let mut statement = conn.prepare(
            "SELECT id FROM bot_item_questions
              WHERE item_id = ?1 AND answered_at IS NULL AND superseded_at IS NULL",
        )?;
        let mapped = statement.query_map(params![item_id], |row| row.get(0))?;
        mapped.collect::<rusqlite::Result<Vec<_>>>()?
    };
    for id in &open {
        conn.execute(
            "UPDATE bot_item_questions SET superseded_at = ?2 WHERE id = ?1",
            params![id, now],
        )?;
    }
    Ok(open)
}

fn question_from(row: &rusqlite::Row<'_>) -> rusqlite::Result<Question> {
    let options: String = row.get(3)?;
    let opened: i64 = row.get(5)?;
    let answered: Option<i64> = row.get(6)?;
    let superseded: Option<i64> = row.get(7)?;
    let answer: Option<String> = row.get(8)?;
    Ok(Question {
        id: row.get(0)?,
        item_id: row.get(1)?,
        ask: row.get(2)?,
        options: serde_json::from_str(&options).unwrap_or_default(),
        recommended: row.get(4)?,
        opened_at: ms_to_ts(opened),
        answered_at: answered.map(ms_to_ts),
        answer,
        superseded: superseded.is_some(),
    })
}

const QUESTION_SELECT: &str = "SELECT q.id, q.item_id, q.ask, q.options_json, q.recommended,
       q.opened_at, q.answered_at, q.superseded_at,
       (SELECT COALESCE(json_extract(e.data_json, '$.text'),
                        json_extract(e.data_json, '$.option'))
          FROM bot_item_events e WHERE e.id = q.answer_event_id)
  FROM bot_item_questions q";

/// Every question of one item, newest first, answered or not.
pub(crate) fn questions_of(conn: &rusqlite::Connection, item_id: &str) -> Result<Vec<Question>> {
    let mut statement = conn.prepare_cached(&format!(
        "{QUESTION_SELECT} WHERE q.item_id = ?1 ORDER BY q.opened_at DESC"
    ))?;
    let rows = statement
        .query_map(params![item_id], question_from)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// The questions the person still has to answer.
pub(crate) fn open_questions(conn: &rusqlite::Connection, item_id: &str) -> Result<Vec<Question>> {
    let mut statement = conn.prepare_cached(&format!(
        "{QUESTION_SELECT}
          WHERE q.item_id = ?1 AND q.answered_at IS NULL AND q.superseded_at IS NULL
          ORDER BY q.opened_at"
    ))?;
    let rows = statement
        .query_map(params![item_id], question_from)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// One question by id, with the item it belongs to, or `None`.
pub(crate) fn get_question(
    conn: &rusqlite::Connection,
    question_id: &str,
) -> Result<Option<Question>> {
    Ok(conn
        .prepare_cached(&format!("{QUESTION_SELECT} WHERE q.id = ?1"))?
        .query_row(params![question_id], question_from)
        .optional()?)
}

/// Record an answer: the event, the question's own stamp, and the item's
/// activity. The event is owed to the bot, because being told the answer is the
/// whole reason the bot asked.
pub(crate) fn answer_question(
    conn: &rusqlite::Connection,
    question: &Question,
    text: &str,
    option_index: Option<usize>,
) -> Result<i64> {
    let mut data = json!({ "questionId": question.id, "ask": question.ask, "text": text });
    if let Some(index) = option_index {
        data["optionIndex"] = json!(index);
        if let Some(option) = question.options.get(index) {
            data["option"] = json!(option);
        }
    }
    let event_id = write_event(
        conn,
        &question.item_id,
        "answer",
        Actor::Person,
        &data,
        Some("owed"),
        Some(&format!("answer:{}", question.id)),
    )?
    .ok_or_else(|| anyhow::anyhow!("CONFLICT: this question was already answered"))?;
    let now = now_ms();
    conn.execute(
        "UPDATE bot_item_questions SET answered_at = ?2, answer_event_id = ?3 WHERE id = ?1",
        params![question.id, now, event_id],
    )?;
    touch(conn, &question.item_id)?;
    Ok(event_id)
}

/// Add one link. A repeated link is the same fact, not an error.
pub(crate) fn add_link(
    conn: &rusqlite::Connection,
    item_id: &str,
    kind: &str,
    reference: &str,
) -> Result<bool> {
    let changed = conn.execute(
        "INSERT INTO bot_item_links (item_id, kind, ref, added_at) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(item_id, kind, ref) DO NOTHING",
        params![item_id, kind, reference, now_ms()],
    )?;
    Ok(changed > 0)
}

/// The links of one item, oldest first, each task link carrying the facts a row
/// shows: its stage, its session and its title.
pub(crate) fn links_of(conn: &rusqlite::Connection, item_id: &str) -> Result<Vec<Link>> {
    let mut statement = conn.prepare_cached(
        "SELECT l.kind, l.ref, l.added_at, t.stage, t.session_id, t.title, t.archived_at
           FROM bot_item_links l
           LEFT JOIN tasks t ON l.kind = 'task' AND t.id = l.ref
          WHERE l.item_id = ?1
          ORDER BY l.added_at, l.rowid",
    )?;
    let rows = statement
        .query_map(params![item_id], |row| {
            let added: i64 = row.get(2)?;
            let archived: Option<i64> = row.get(6)?;
            Ok(Link {
                kind: row.get(0)?,
                reference: row.get(1)?,
                added_at: ms_to_ts(added),
                task_stage: row.get(3)?,
                task_session_id: row.get(4)?,
                task_title: row.get(5)?,
                task_archived: archived.map(|_| true),
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// The open tasks of one item: what the close guard refuses over.
pub(crate) fn live_tasks_of(conn: &rusqlite::Connection, item_id: &str) -> Result<Vec<String>> {
    let mut statement = conn.prepare_cached(
        "SELECT t.id, t.title FROM tasks t
          WHERE t.item_id = ?1 AND t.archived_at IS NULL ORDER BY t.created_at",
    )?;
    let rows = statement
        .query_map(params![item_id], |row| {
            let id: String = row.get(0)?;
            let title: String = row.get(1)?;
            Ok(format!("{title} ({id})"))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// The panel's order: 等你, 进行中, 等待中, 计划, then the recently closed.
///
/// One SQL statement rather than five, because the panel renders one list that
/// happens to have headings, and a second query would let two groups disagree
/// about which item is in them.
const ORDER: &str = "CASE status
       WHEN 'needs_you' THEN 0
       WHEN 'working' THEN 1
       WHEN 'waiting' THEN 2
       WHEN 'planned' THEN 3
       ELSE 4
     END";

/// One page of the panel's list.
///
/// The page is cut by `number` rather than by the sort key, so the cursor is a
/// stable integer a caller can hold even when an item's status changes under it.
pub(crate) fn ordered_page(
    conn: &rusqlite::Connection,
    bot_session_id: &str,
    include_closed: bool,
    after_number: Option<i64>,
) -> Result<Vec<Item>> {
    let closed_since = now_ms() - Limits::RECENT_CLOSED_MS;
    let mut statement = conn.prepare_cached(&format!(
        "SELECT {ITEM_COLUMNS} FROM bot_items
          WHERE bot_session_id = ?1
            AND (?2 OR status NOT IN ('done','canceled')
                 OR (closed_at IS NOT NULL AND closed_at >= ?3))
            AND (?4 IS NULL OR number < ?4)
          ORDER BY {ORDER}, last_activity_at DESC, number DESC
          LIMIT ?5"
    ))?;
    let limit = Limits::PAGE as i64;
    let rows = statement
        .query_map(
            params![
                bot_session_id,
                include_closed,
                closed_since,
                after_number,
                limit
            ],
            item_from,
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// Assemble one list row: the item, its links, its open questions.
pub(crate) fn summarise(conn: &rusqlite::Connection, item: Item) -> Result<ItemSummary> {
    let links = links_of(conn, &item.id)?;
    let questions = open_questions(conn, &item.id)?;
    Ok(ItemSummary {
        item,
        links,
        questions,
    })
}

/// The owed events, oldest first, grouped by bot by the caller.
pub(crate) fn owed_events(conn: &rusqlite::Connection, limit: usize) -> Result<Vec<OwedEvent>> {
    let mut statement = conn.prepare_cached(
        "SELECT e.id, e.item_id, i.bot_session_id, i.number, i.title, e.kind, e.actor,
                e.data_json, e.created_at
           FROM bot_item_events e
           JOIN bot_items i ON i.id = e.item_id
          WHERE e.mail = 'owed'
          ORDER BY e.id
          LIMIT ?1",
    )?;
    let rows = statement
        .query_map(params![limit as i64], |row| {
            let encoded: String = row.get(7)?;
            let created: i64 = row.get(8)?;
            Ok(OwedEvent {
                event_id: row.get(0)?,
                item_id: row.get(1)?,
                bot_session_id: row.get(2)?,
                number: row.get(3)?,
                title: row.get(4)?,
                kind: row.get(5)?,
                actor: row.get(6)?,
                data: serde_json::from_str(&encoded).unwrap_or(Value::Null),
                created_at: ms_to_ts(created),
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// Settle the events one delivery carried. Returns how many moved, so a caller
/// that raced another drain can log the difference instead of assuming.
pub(crate) fn mark_sent(conn: &rusqlite::Connection, event_ids: &[i64]) -> Result<usize> {
    let mut moved = 0;
    for id in event_ids {
        moved += conn.execute(
            "UPDATE bot_item_events SET mail = 'sent' WHERE id = ?1 AND mail = 'owed'",
            params![id],
        )?;
    }
    Ok(moved)
}

/// Read the bound version, and refuse a caller holding an older one.
pub(crate) fn check_version(conn: &rusqlite::Connection, id: &str, expected: i64) -> Result<()> {
    let current: i64 = conn
        .query_row(
            "SELECT version FROM bot_items WHERE id = ?1",
            params![id],
            |row| row.get(0),
        )
        .optional()?
        .ok_or_else(|| anyhow::anyhow!("NOT_FOUND: item"))?;
    if current != expected {
        return Err(anyhow::anyhow!(
            "CONFLICT: this item is at version {current}, not {expected}; read it again"
        ));
    }
    Ok(())
}
