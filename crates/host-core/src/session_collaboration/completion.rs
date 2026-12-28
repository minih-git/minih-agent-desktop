//! [INPUT]: Host-owned delivery ledger and active durable turns.
//! [OUTPUT]: Execution-scoped receipts and atomic bounded completion batches.
//! [POS]: Completion generation and inbox consumption inside collaboration transactions.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
use super::repository::{self, Message};
use crate::db::{ms_to_ts, now_ms, Database};
use anyhow::{anyhow, Result};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use uuid::Uuid;

pub(super) const MAX_BATCH_BYTES: usize = 96_000;

/// A buffered receipt has the same restart hold as its persisted wake.
/// It is not an orphaned task and never starts without queue resumption.
pub(super) const BUFFERED_WAKE: &str = "
    (kind='completion' OR (kind='message' AND notify_on_completion=0
      AND reply_to_message_id IS NOT NULL AND mandate_json IS NULL)) AND EXISTS (
      SELECT 1 FROM turn_queue q JOIN session_collaboration_messages wake
        ON wake.id=q.session_message_id
      WHERE (wake.kind='completion' OR (wake.kind='message' AND wake.notify_on_completion=0
        AND wake.reply_to_message_id IS NOT NULL AND wake.mandate_json IS NULL)) AND wake.status='queued'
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

/// Reports have no independent task or completion-notification semantics.
pub(super) fn is_report(message: &Message) -> bool {
    message.kind == "completion"
        || (message.kind == "message"
            && !message.notify_on_completion
            && message.reply_to_message_id.is_some()
            && message.mandate_json.is_none())
}

const SNAPSHOTS: &str = "sessionReportBatch";
const REPORT: &str = "(kind='completion' OR (kind='message' AND notify_on_completion=0
    AND reply_to_message_id IS NOT NULL AND mandate_json IS NULL))";

pub(crate) fn prepared_content(db: &Database, message: &Message) -> Result<String> {
    Ok(db
        .kv_get(SNAPSHOTS, &message.id)?
        .and_then(|value| value["content"].as_str().map(str::to_owned))
        .unwrap_or_else(|| message.content.clone()))
}

/// Freeze immediately before each send without consuming. Only the post-send
/// claim reuses the snapshot, so late arrivals cannot be silently consumed.
pub(super) fn prepare(db: &Database, primary: &Message) -> Result<String> {
    if !is_report(primary) {
        db.kv_delete(SNAPSHOTS, &primary.id)?;
        return Ok(primary.content.clone());
    }
    if primary.status != "queued" {
        return Ok(primary.content.clone());
    }
    super::permissions::check_target(db, &primary.target_session_id, &primary.permission_ceiling)?;
    let candidates = db
        .conn()
        .prepare_cached(&format!(
            "{} WHERE target_session_id=?1 AND plugin_id=?2 AND permission_ceiling=?3
         AND {} AND status='queued' AND turn_id IS NULL AND id!=?4
         ORDER BY created_at,rowid LIMIT 63",
            repository::SELECT,
            REPORT
        ))?
        .query_map(
            params![
                primary.target_session_id,
                primary.plugin_id,
                primary.permission_ceiling,
                primary.id
            ],
            repository::row,
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut entries = Vec::new();
    let mut ids = Vec::new();
    let mut body = if primary.kind == "completion" {
        serde_json::from_str::<Value>(&primary.content)?
    } else {
        json!({"content": primary.content})
    };
    for message in candidates {
        entries.push(json!({"origin":repository::origin(&message),"content":message.content}));
        body["completions"] = json!(entries);
        if body.to_string().len() > MAX_BATCH_BYTES {
            entries.pop();
            break;
        }
        ids.push(message.id);
    }
    let content = if ids.is_empty() {
        primary.content.clone()
    } else {
        body["completions"] = json!(entries);
        body.to_string()
    };
    db.kv_set(
        SNAPSHOTS,
        &primary.id,
        &json!({"content":content,"ids":ids}),
    )?;
    Ok(content)
}

/// Claim only frozen members, never re-read the inbox after acceptance.
/// The caller's transaction includes primary ownership and every companion.
pub(super) fn claim_buffer(db: &Database, primary: &Message, turn: &str) -> Result<()> {
    let Some(mut snapshot) = db.kv_get(SNAPSHOTS, &primary.id)? else {
        return Ok(());
    };
    if let Some(ids) = snapshot["ids"].as_array() {
        for id in ids {
            let id = id
                .as_str()
                .ok_or_else(|| anyhow!("INTERNAL: invalid report batch"))?;
            db.conn().execute(
                "UPDATE session_collaboration_messages SET status='running',host_turn_id=?2,updated_at=?3
                 WHERE id=?1 AND status='queued' AND turn_id IS NULL",
                params![id, turn, now_ms()])?;
        }
    }
    snapshot["turn"] = json!(turn);
    db.kv_set(SNAPSHOTS, &primary.id, &snapshot)?;
    Ok(())
}

pub(super) fn has_snapshot(db: &Database, id: &str) -> Result<bool> {
    Ok(db.kv_get(SNAPSHOTS, id)?.is_some())
}

pub(super) fn cleanup(db: &Database) -> Result<()> {
    db.conn().execute(
        "DELETE FROM kv WHERE ns='sessionReportBatch' AND (
        NOT EXISTS(SELECT 1 FROM session_collaboration_messages m WHERE m.id=kv.key
          AND (m.status='queued' OR EXISTS(SELECT 1 FROM turns t
            WHERE t.id=json_extract(kv.value_json,'$.turn') AND t.status='running'))))",
        [],
    )?;
    Ok(())
}
