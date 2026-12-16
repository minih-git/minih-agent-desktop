//! [INPUT]: Host-owned delivery ledger and active durable turns.
//! [OUTPUT]: Execution-scoped receipts and atomic bounded completion batches.
//! [POS]: Completion generation and inbox consumption inside collaboration transactions.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
use super::repository::{self, Message};
use crate::db::{ms_to_ts, now_ms, Database};
use anyhow::Result;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use uuid::Uuid;

pub(super) const MAX_BATCH_BYTES: usize = 96_000;

/// A buffered receipt has the same restart hold as its persisted wake.
/// It is not an orphaned task and never starts without queue resumption.
pub(super) const BUFFERED_WAKE: &str = "
    kind='completion' AND EXISTS (
      SELECT 1 FROM turn_queue q JOIN session_collaboration_messages wake
        ON wake.id=q.session_message_id
      WHERE wake.kind='completion' AND wake.status='queued'
        AND wake.target_session_id=session_collaboration_messages.target_session_id
        AND wake.plugin_id=session_collaboration_messages.plugin_id
        AND wake.permission_ceiling=session_collaboration_messages.permission_ceiling)
";

pub(super) fn callback(db: &Database, message: &Message) -> Result<Option<Message>> {
    if !message.notify_on_completion || message.kind == "completion" {
        return Ok(None);
    }
    let execution = message.turn_id.as_ref().or(message.host_turn_id.as_ref());
    // A worker execution has one outcome per requester/owner/ceiling, even when
    // several inputs were folded into it. Keep each input's result on its row.
    if let Some(turn) = execution {
        let existing = db
            .conn()
            .prepare_cached(&format!(
                "{} WHERE kind='completion' AND plugin_id=?1 AND target_session_id=?2
             AND reply_to_message_id IN (SELECT id FROM session_collaboration_messages
               WHERE (turn_id=?3 OR host_turn_id=?3) AND source_session_id=?2
                 AND plugin_id=?1 AND permission_ceiling=?4)
             AND json_extract(content,'$.status')=?5
             ORDER BY created_at,rowid LIMIT 1",
                repository::SELECT
            ))?
            .query_row(
                params![
                    message.plugin_id,
                    message.source_session_id,
                    turn,
                    message.permission_ceiling,
                    message.status
                ],
                repository::row,
            )
            .optional()?;
        if existing.is_some() {
            return Ok(existing);
        }
    }
    let key = format!("completion:{}", message.id);
    if let Some(existing) =
        repository::existing(db, &message.plugin_id, &message.target_session_id, &key)?
    {
        return Ok(Some(existing));
    }
    let target_title: Option<String> = db
        .conn()
        .query_row(
            "SELECT title FROM sessions WHERE id=?1 AND deleted_at IS NULL",
            params![message.source_session_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(target_title) = target_title else {
        return Ok(None);
    };
    let mut content = json!({"sessionId":message.target_session_id,"messageId":message.id,
        "turnId":execution,"status":message.status,"result":message.result,"error":message.error});
    if let Some(turn) = execution {
        let ids = db
            .conn()
            .prepare_cached(
                "SELECT id FROM session_collaboration_messages
             WHERE (turn_id=?1 OR host_turn_id=?1) AND source_session_id=?2
               AND plugin_id=?3 AND permission_ceiling=?4 AND notify_on_completion=1
               AND kind!='completion' AND status=?5 ORDER BY created_at,rowid",
            )?
            .query_map(
                params![
                    turn,
                    message.source_session_id,
                    message.plugin_id,
                    message.permission_ceiling,
                    message.status
                ],
                |row| row.get::<_, String>(0),
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        content["messageIds"] = json!(ids);
    }
    let at = ms_to_ts(now_ms());
    let receipt = Message {
        id: Uuid::new_v4().to_string(),
        plugin_id: message.plugin_id.clone(),
        source_session_id: message.target_session_id.clone(),
        source_title: message.target_title.clone(),
        target_session_id: message.source_session_id.clone(),
        target_title,
        kind: "completion".into(),
        content: content.to_string(),
        status: "queued".into(),
        notify_on_completion: false,
        turn_id: None,
        host_turn_id: None,
        reply_to_message_id: Some(message.id.clone()),
        result: None,
        error: None,
        created_at: at.clone(),
        updated_at: at,
        remaining_hops: message.remaining_hops.saturating_sub(1),
        permission_ceiling: message.permission_ceiling.clone(),
        mandate_json: None,
        stage: None,
        report_seq: 0,
    };
    repository::insert(db, &receipt, &key)?;
    Ok(Some(receipt))
}

/// Called inside begin_turn's transaction, after the primary receipt is claimed.
/// Bound both row count and bytes; overflow stays queued for a later wake.
/// Different executions with identical text remain different entries.
pub(super) fn claim_buffer(db: &Database, primary: &Message, turn: &str) -> Result<()> {
    if primary.kind != "completion" {
        return Ok(());
    }
    let candidates = db
        .conn()
        .prepare_cached(&format!(
            "{} WHERE target_session_id=?1 AND plugin_id=?2 AND permission_ceiling=?3
         AND kind='completion' AND status='queued' AND turn_id IS NULL
         ORDER BY created_at,rowid LIMIT 63",
            repository::SELECT
        ))?
        .query_map(
            params![
                primary.target_session_id,
                primary.plugin_id,
                primary.permission_ceiling
            ],
            repository::row,
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if candidates.is_empty() {
        return Ok(());
    }
    // The primary result already lives in the legacy top-level fields and its
    // origin is the enclosing session message. Only companions belong here.
    let mut entries = Vec::new();
    let mut content: Value = serde_json::from_str(&primary.content)?;
    let mut claimed = Vec::new();
    for message in candidates {
        entries.push(json!({"origin":repository::origin(&message),"content":message.content}));
        content["completions"] = json!(entries);
        if content.to_string().len() > MAX_BATCH_BYTES {
            entries.pop();
            break;
        }
        claimed.push(message.id);
    }
    if claimed.is_empty() {
        return Ok(());
    }
    // Preserve legacy primary fields while carrying every original notice.
    content["completions"] = json!(entries);
    db.conn().execute(
        "UPDATE session_collaboration_messages SET content=?2 WHERE id=?1",
        params![primary.id, content.to_string()],
    )?;
    for id in claimed {
        db.conn().execute(
            "UPDATE session_collaboration_messages SET status='running',host_turn_id=?2,updated_at=?3 WHERE id=?1 AND status='queued'",
            params![id, turn, now_ms()],
        )?;
    }
    Ok(())
}
