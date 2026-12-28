use anyhow::{anyhow, Result};
use rusqlite::{params, OptionalExtension};
use serde::Serialize;
use serde_json::{json, Value};

use crate::db::{ms_to_ts, now_ms, Database};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    pub plugin_id: String,
    pub source_session_id: String,
    pub source_title: String,
    pub target_session_id: String,
    pub target_title: String,
    pub kind: String,
    pub content: String,
    pub status: String,
    pub notify_on_completion: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    /// The already running turn that accepted this delivery as steering input
    /// (schema v46). Set instead of `turn_id`, never together with it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host_turn_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_to_message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub permission_ceiling: String,
    /// The frozen task authorization (ADR bot-sessions-and-steward), still
    /// encoded: the host stores and scopes it, the shared codec validates it.
    #[serde(
        rename = "mandate",
        serialize_with = "opaque_json",
        skip_serializing_if = "Option::is_none"
    )]
    pub mandate_json: Option<String>,
    /// Derived stage; only `person/*` disturbs the person. Never the status.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stage: Option<String>,
    /// Monotonic per-delivery report counter.
    pub report_seq: i64,
    #[serde(skip)]
    pub remaining_hops: i64,
}

pub(super) const SELECT: &str = "SELECT id,plugin_id,source_session_id,source_title,
 target_session_id,target_title,kind,content,status,notify_on_completion,turn_id,
 reply_to_message_id,result,error,created_at,updated_at,remaining_hops,permission_ceiling,
 mandate_json,stage,report_seq,host_turn_id
 FROM session_collaboration_messages";

/// The Mandate is stored encoded and is returned as the object that was frozen,
/// so a reader never has to parse a second JSON string. A value that does not
/// parse (only reachable through direct database access) is omitted rather than
/// emitted as a string, so no client sees a shape it does not expect.
fn opaque_json<S: serde::Serializer>(
    value: &Option<String>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    let Some(raw) = value else {
        return serializer.serialize_none();
    };
    match serde_json::from_str::<Value>(raw) {
        Ok(parsed) => parsed.serialize(serializer),
        Err(_) => serializer.serialize_none(),
    }
}

pub(super) fn row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Message> {
    Ok(Message {
        id: row.get(0)?,
        plugin_id: row.get(1)?,
        source_session_id: row.get(2)?,
        source_title: row.get(3)?,
        target_session_id: row.get(4)?,
        target_title: row.get(5)?,
        kind: row.get(6)?,
        content: row.get(7)?,
        status: row.get(8)?,
        notify_on_completion: row.get(9)?,
        turn_id: row.get(10)?,
        reply_to_message_id: row.get(11)?,
        result: row.get(12)?,
        error: row.get(13)?,
        created_at: ms_to_ts(row.get(14)?),
        updated_at: ms_to_ts(row.get(15)?),
        remaining_hops: row.get(16)?,
        permission_ceiling: row.get(17)?,
        mandate_json: row.get(18)?,
        stage: row.get(19)?,
        report_seq: row.get(20)?,
        host_turn_id: row.get(21)?,
    })
}

pub fn get(db: &Database, id: &str) -> Result<Option<Message>> {
    Ok(db
        .conn()
        .prepare_cached(&format!("{SELECT} WHERE id=?1"))?
        .query_row(params![id], row)
        .optional()?)
}

pub(super) fn existing(
    db: &Database,
    plugin: &str,
    source: &str,
    key: &str,
) -> Result<Option<Message>> {
    Ok(db
        .conn()
        .prepare_cached(&format!(
            "{SELECT} WHERE plugin_id=?1 AND source_session_id=?2 AND idempotency_key=?3"
        ))?
        .query_row(params![plugin, source, key], row)
        .optional()?)
}

pub(super) fn title(db: &Database, id: &str) -> Result<String> {
    db.conn()
        .query_row(
            "SELECT title FROM sessions WHERE id=?1 AND deleted_at IS NULL",
            params![id],
            |row| row.get(0),
        )
        .optional()?
        .ok_or_else(|| anyhow!("NOT_FOUND: session {id}"))
}

/// A follow-up delivery must name a task that is already running for exactly
/// this bot, so a bare `taskId` cannot invent an authorization.
pub(super) fn require_open_task(db: &Database, task_id: &str, target: &str) -> Result<()> {
    let open: bool = db.conn().query_row(
        "SELECT EXISTS(
            SELECT 1 FROM session_collaboration_messages m
            WHERE m.target_session_id = ?2
              AND json_extract(m.mandate_json, '$.taskId') = ?1
              AND m.status IN ('queued', 'running'))",
        params![task_id, target],
        |row| row.get(0),
    )?;
    if open {
        Ok(())
    } else {
        Err(anyhow!(
            "MANDATE_REQUIRED: no open task '{task_id}' was dispatched to this bot"
        ))
    }
}

pub(super) fn bounded(value: &str, limit: usize) -> String {
    value.chars().take(limit).collect()
}

pub(super) fn insert(db: &Database, message: &Message, key: &str) -> Result<()> {
    insert_on(db.conn(), message, key)
}

/// Same statement, on a connection the caller may already hold in a transaction.
///
/// Crate visibility, not module: `task.restart` and `task.reassign` each write
/// the delivery that starts their work inside the transaction that creates or
/// re-points the task, so the two cannot be half written.
pub(crate) fn insert_on(conn: &rusqlite::Connection, message: &Message, key: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO session_collaboration_messages
        (id,plugin_id,source_session_id,source_title,target_session_id,target_title,kind,content,
         status,notify_on_completion,turn_id,reply_to_message_id,idempotency_key,remaining_hops,
         result,error,created_at,updated_at,permission_ceiling,mandate_json)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?17,?18,?19)",
        params![
            message.id,
            message.plugin_id,
            message.source_session_id,
            message.source_title,
            message.target_session_id,
            message.target_title,
            message.kind,
            message.content,
            message.status,
            message.notify_on_completion,
            message.turn_id,
            message.reply_to_message_id,
            key,
            message.remaining_hops,
            message.result,
            message.error,
            now_ms(),
            message.permission_ceiling,
            message.mandate_json
        ],
    )?;
    Ok(())
}

pub(super) fn recent(db: &Database, id: &str, limit: usize) -> Result<Vec<Message>> {
    let mut statement = db.conn().prepare_cached(&format!("{SELECT}
        WHERE source_session_id=?1 OR target_session_id=?1 ORDER BY created_at DESC,rowid DESC LIMIT ?2"))?;
    let values = statement
        .query_map(params![id, limit as i64], row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(values)
}

pub(super) fn latest_incoming(
    db: &Database,
    id: &str,
    turn: Option<&str>,
) -> Result<Option<Message>> {
    Ok(db
        .conn()
        .prepare_cached(&format!(
            "{SELECT}
        WHERE target_session_id=?1 AND (?2 IS NULL OR turn_id=?2)
        ORDER BY created_at DESC,rowid DESC LIMIT 1"
        ))?
        .query_row(params![id, turn], row)
        .optional()?)
}

pub fn pending_callbacks(db: &Database, session_id: Option<&str>) -> Result<Vec<Message>> {
    let mut statement = db.conn().prepare_cached(&format!(
        "{SELECT}
        WHERE kind='completion' AND status='queued' AND (?1 IS NULL OR target_session_id=?1)
        ORDER BY created_at LIMIT 64"
    ))?;
    let values = statement
        .query_map(params![session_id], row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(values)
}

/// Queued deliveries that still need a turn started in the target session.
///
/// These rows qualify as work waiting to be started:
///
/// - `completion`: a finished task telling its requester the result.
/// - `message`: a Host-linked reply with no mandate or completion request.
/// - `stage`: a task stopped making progress (failed, blocked, waiting for an
///   answer, or interrupted by the startup fence) and its steward has to hear it
///   (employee mode 0.5 slice 3).
/// - `task`: a confirmed card. Confirming only writes the row, so a failed
///   start, or a crash between confirm and start in the *same* run, otherwise
///   leaves it queued forever — the card said "dispatched" and nothing ever ran.
///   This arm is not a restart recovery: `settlement::recover` fences every
///   queued row without a turn at startup as `interrupted`, so a card that is
///   still `queued` here always belongs to the current run. A task interrupted
///   by a restart comes back only when the person clicks "重新开工"
///   (`task.restart`), which writes a new delivery from the same mandate.
///
/// A row that already holds a `turn_id` is never returned: starting it twice
/// would run the same work twice, and `settlement` owns the once-only claim.
/// The steward notice written when a card is confirmed is a `message` carrying
/// no mandate, so it is not picked up here: it is an audit line, not work.
pub fn pending_dispatch(db: &Database) -> Result<Vec<Message>> {
    let mut statement = db.conn().prepare_cached(&format!(
        "{SELECT}
        WHERE status='queued' AND turn_id IS NULL
          AND (kind='completion' OR kind='stage'
               OR (kind='message' AND notify_on_completion=0 AND reply_to_message_id IS NOT NULL AND mandate_json IS NULL)
               OR (kind='task' AND mandate_json IS NOT NULL))
          -- A relay step whose predecessor has not handed off yet is not work
          -- waiting to be started: it is work waiting for a person's click on
          -- the previous step (employee mode 0.5 slice 7). Draining it here
          -- would start step 2 before step 1 finished.
          AND NOT EXISTS (SELECT 1 FROM tasks t
                           WHERE t.delivery_id = session_collaboration_messages.id
                             AND t.relay_state IN ('waiting','orphaned'))
        ORDER BY created_at LIMIT 64"
    ))?;
    let values = statement
        .query_map([], row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(values)
}

pub fn fail_queued(db: &Database, id: &str, error: &str) -> Result<()> {
    db.conn().execute(
        "UPDATE session_collaboration_messages SET status='failed',error=?2,updated_at=?3
        WHERE id=?1 AND status='queued'",
        params![id, bounded(error, 2000), now_ms()],
    )?;
    Ok(())
}

pub fn origin(message: &Message) -> Value {
    let mut value = json!({"messageId":message.id,"sourceSessionId":message.source_session_id,
        "sourceTitle":message.source_title,"targetSessionId":message.target_session_id,"kind":message.kind});
    if let Some(reply) = &message.reply_to_message_id {
        value["replyToMessageId"] = json!(reply);
    }
    value
}

/// The budget of the delivery this session's turn is executing.
///
/// It reads the row that *owns* the turn (`turn_id`) and never a row the turn
/// merely carried as steering input: a carried delivery brings its own chain's
/// budget with it, and spending it here would make a long relay able to exhaust
/// a turn that never joined it. `current_delivery` below answers the wider
/// question of what the turn is working on.
pub(super) fn remaining_hops(db: &Database, source: &str, turn: Option<&str>) -> Result<i64> {
    if let Some(turn) = turn {
        let current: bool = db.conn().query_row(
            "SELECT EXISTS(SELECT 1 FROM turns WHERE id=?1 AND session_id=?2 AND status='running')",
            params![turn, source],
            |row| row.get(0),
        )?;
        if !current {
            return Err(anyhow!(
                "PERMISSION_DENIED: sending turn is no longer active"
            ));
        }
    }
    let remaining: Option<i64> = db.conn().query_row(
        "SELECT m.remaining_hops FROM session_collaboration_messages m JOIN turns t ON m.turn_id=t.id
         WHERE t.session_id=?1 AND t.status='running' AND (?2 IS NULL OR t.id=?2) LIMIT 1",
        params![source, turn], |row| row.get(0)).optional()?;
    let budget = remaining.map_or(super::DEFAULT_HOPS, |remaining| remaining - 1);
    if budget < 1 {
        return Err(anyhow!(
            "LIMIT_EXCEEDED: autonomous communication limit reached; await user input"
        ));
    }
    Ok(budget)
}

/// Answers "what is this turn working on", including a delivery the turn
/// accepted as steering input. The row that owns the turn (`turn_id`) wins over
/// a carried one (`host_turn_id`, schema v46), and carried rows are read oldest
/// first, which is the order the turn received them.
///
/// Only `task` and `message` rows qualify: a `completion` receipt reports a
/// result back to its sender already, and a `stage` notice is an audit line.
pub(super) fn current_delivery(db: &Database, source: &str, turn: &str) -> Result<Option<Message>> {
    Ok(db
        .conn()
        .prepare_cached(&format!(
            "{SELECT}
        WHERE target_session_id=?1 AND kind IN ('task','message')
          AND (turn_id=?2 OR (host_turn_id=?2 AND status='running'))
        ORDER BY (turn_id IS NOT NULL) DESC, created_at, rowid LIMIT 1"
        ))?
        .query_row(params![source, turn], row)
        .optional()?)
}
