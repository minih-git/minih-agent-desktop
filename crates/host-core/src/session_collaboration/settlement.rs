use super::{
    repository::{self, Message},
    string,
};
use crate::{
    db::{ms_to_ts, now_ms, Database},
    sessions,
};
use anyhow::{anyhow, Result};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use uuid::Uuid;

/// Claim the delivery and create its actual turn in the same transaction.
///
/// Every caller of this wrapper is a path the person started: the Composer, a
/// delivered ledger row a person sent. A delivery Main started on its own goes
/// through [`begin_turn_with_origin`] with `Some("host")`.
pub fn begin_turn(
    db: &Database,
    session_id: &str,
    message_id: &str,
    provider: Option<&str>,
    model: Option<&str>,
) -> Result<String> {
    begin_turn_with_origin(db, session_id, message_id, provider, model, Some("owner"))
}

/// Claim the delivery and record who typed its words on the turn row (ADR
/// bot-home-items-waits §7). A delivery Main started carries `host`, which is
/// what pins a dispatch inside the turn to `ask`.
pub fn begin_turn_with_origin(
    db: &Database,
    session_id: &str,
    message_id: &str,
    provider: Option<&str>,
    model: Option<&str>,
    origin: Option<&str>,
) -> Result<String> {
    let tx = db.conn().unchecked_transaction()?;
    let message =
        repository::get(db, message_id)?.ok_or_else(|| anyhow!("NOT_FOUND: session message"))?;
    if message.target_session_id != session_id {
        return Err(anyhow!(
            "PERMISSION_DENIED: message belongs to another session"
        ));
    }
    if message.status != "queued" {
        return Err(anyhow!(
            "CONFLICT: session message already claimed or settled"
        ));
    }
    super::permissions::check_target(db, session_id, &message.permission_ceiling)?;
    let turn = sessions::begin_turn_with_origin(db, session_id, provider, model, origin)?;
    let claimed = db.conn().execute("UPDATE session_collaboration_messages SET status='running',turn_id=?2,updated_at=?3 WHERE id=?1 AND status='queued'",
        params![message_id,turn,now_ms()])?;
    if claimed == 0 {
        // Another claim won the race; dropping the transaction rolls the turn back.
        return Err(anyhow!(
            "CONFLICT: session message already claimed or settled"
        ));
    }
    tx.commit()?;
    Ok(turn)
}

pub(super) fn callback(db: &Database, message: &Message) -> Result<Option<Message>> {
    if !message.notify_on_completion || message.kind == "completion" {
        return Ok(None);
    }
    let key = format!("completion:{}", message.id);
    if let Some(existing) =
        repository::existing(db, &message.plugin_id, &message.target_session_id, &key)?
    {
        return Ok(Some(existing));
    }
    // A removed sender cannot receive a callback. The original result stays queryable.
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
    let content = json!({"sessionId":message.target_session_id,"messageId":message.id,
        "turnId":message.turn_id,"status":message.status,"result":message.result,"error":message.error}).to_string();
    let at = ms_to_ts(now_ms());
    let receipt = Message {
        id: Uuid::new_v4().to_string(),
        plugin_id: message.plugin_id.clone(),
        source_session_id: message.target_session_id.clone(),
        source_title: message.target_title.clone(),
        target_session_id: message.source_session_id.clone(),
        target_title,
        kind: "completion".into(),
        content,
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
        // A receipt reports a result; it carries no authorization of its own
        // and no progress of its own.
        mandate_json: None,
        stage: None,
        report_seq: 0,
    };
    repository::insert(db, &receipt, &key)?;
    Ok(Some(receipt))
}

/// Whether the requester already has this delivery's outcome in its inbox.
///
/// A turn may answer the delivery it is executing by sending its result back to
/// the requester itself (`SessionSend` from inside that turn) and then stop. That
/// message is the report; a `completion` receipt for the same settled row would
/// deliver nearly the same text a second time and wake the requester twice.
///
/// A reply is only an answer while nothing happened after it. A turn that
/// reported progress, kept working, and then ran out of budget or was stopped
/// would otherwise look answered: the requester would lose the final result — a
/// worse failure than the duplicate this rule removes. So the newest reply only
/// counts when the turn performed no real work after it, judged by the newest
/// tool message that is not a report (`permissions::registry::is_reporting_tool`).
///
/// The two directions are not symmetric, and that is deliberate: reading a final
/// report as "work followed, keep the receipt" merely leaves one duplicate
/// notice, while reading progress as a final answer loses the result. Only a
/// delivery that *finished* is eligible at all — a `failed`, `cancelled`, or
/// `interrupted` outcome always writes its receipt, because the answer a failing
/// turn managed to send is not the failure signal the requester must receive.
pub(super) fn reply_supersedes_receipt(
    db: &Database,
    message: &Message,
    turn_id: &str,
) -> Result<bool> {
    if message.status != "completed" {
        return Ok(false);
    }
    let Some(newest) = newest_reply(db, message)? else {
        return Ok(false);
    };
    Ok(!worked_after(db, turn_id, newest)?)
}

/// The reply the settled delivery was answered with, newest first, as the
/// millisecond instant the ledger stores.
///
/// One row is enough: the newest reply is the one that can be the answer, and a
/// settled row can never hold two reports for the same moment.
fn newest_reply(db: &Database, message: &Message) -> Result<Option<i64>> {
    Ok(db
        .conn()
        .prepare_cached(
            "SELECT created_at FROM session_collaboration_messages
             WHERE reply_to_message_id=?1 AND kind IN ('task','message')
               AND source_session_id=?2 AND target_session_id=?3
               AND status NOT IN ('failed','cancelled')
             ORDER BY created_at DESC, rowid DESC LIMIT 1",
        )?
        .query_row(
            params![
                message.id,
                message.target_session_id,
                message.source_session_id
            ],
            |row| row.get(0),
        )
        .optional()?)
}

/// Whether the turn did real work after `since`, a ledger instant in
/// milliseconds.
///
/// A tool message is work unless it is a report: `SessionSend` carries the reply
/// itself or another delivery, and `TodoWrite` only rewrites the turn's own task
/// list. Assistant text, thinking, and user input are not work either — the
/// question is whether anything outside the conversation changed.
fn worked_after(db: &Database, turn_id: &str, since: i64) -> Result<bool> {
    let mut statement = db.conn().prepare_cached(
        "SELECT tool_name FROM messages
         WHERE turn_id=?1 AND role='tool' AND created_at > ?2
         ORDER BY created_at DESC, seq DESC",
    )?;
    let mut rows = statement.query(params![turn_id, since])?;
    while let Some(row) = rows.next()? {
        let tool_name: Option<String> = row.get(0)?;
        if !crate::permissions::registry::is_reporting_tool(tool_name.as_deref()) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Claim a queued delivery that a turn which is already running accepted as
/// steering input (`send now` folds an ordinary queued message into the active
/// turn, ADR 0265).
///
/// Without this the row stayed `queued` although its content had already been
/// delivered, and the next drain started a second turn for that same content —
/// the same completion, reported twice.
///
/// A `completion` receipt is settled here and now: it reports a result and never
/// triggers a receipt of its own (`callback` excludes it). Every other kind is
/// marked as carried by `turn_id` and closes when that turn settles
/// (`settle_turn`). Claiming is once-only: a row that is already claimed or
/// settled answers `CONFLICT`, and a repeat of the same claim is a no-op.
pub(super) fn claim_steered(
    db: &Database,
    message_id: &str,
    session_id: &str,
    turn_id: &str,
) -> Result<Message> {
    let tx = db.conn().unchecked_transaction()?;
    let message =
        repository::get(db, message_id)?.ok_or_else(|| anyhow!("NOT_FOUND: session message"))?;
    if message.target_session_id != session_id {
        return Err(anyhow!(
            "PERMISSION_DENIED: message belongs to another session"
        ));
    }
    // The carrying turn must be this session's own running turn: a finished turn
    // or a foreign one could not have accepted the input.
    let active: bool = db.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM turns WHERE id=?1 AND session_id=?2 AND status='running')",
        params![turn_id, session_id],
        |row| row.get(0),
    )?;
    if !active {
        return Err(anyhow!(
            "PERMISSION_DENIED: carrying turn is no longer active"
        ));
    }
    if message.status != "queued" {
        // Repeating the same claim is not a second delivery: the row is already
        // carried by — or already settled with — this very turn. Any other turn
        // would be delivering work that has happened somewhere else.
        return if message.host_turn_id.as_deref() == Some(turn_id) {
            Ok(message)
        } else {
            Err(anyhow!(
                "CONFLICT: session message already claimed or settled"
            ))
        };
    }
    let status = if message.kind == "completion" {
        "completed"
    } else {
        "running"
    };
    let claimed = db.conn().execute(
        "UPDATE session_collaboration_messages SET status=?2,host_turn_id=?3,updated_at=?4
         WHERE id=?1 AND status='queued'",
        params![message_id, status, turn_id, now_ms()],
    )?;
    if claimed == 0 {
        return Err(anyhow!(
            "CONFLICT: session message already claimed or settled"
        ));
    }
    let updated =
        repository::get(db, message_id)?.ok_or_else(|| anyhow!("NOT_FOUND: claimed message"))?;
    tx.commit()?;
    Ok(updated)
}

/// Must be called after the transcript outbox and durable turn have settled.
/// Repeated terminal notifications return the same receipt, never a new one.
///
/// A delivery whose turn already answered the requester through `SessionSend`
/// writes no receipt at all (see `reply_supersedes_receipt`): the answer in the
/// requester's inbox is the report.
///
/// Two kinds of row close with a turn: the delivery that owns it (`turn_id`) and
/// every delivery the turn carried as steering input (`host_turn_id`). A carried
/// delivery never got a turn of its own, so this is the only place its outcome
/// is recorded — and the only place its receipt is written.
pub fn settle_turn(db: &Database, turn_id: &str) -> Result<Option<Message>> {
    let original = db
        .conn()
        .prepare_cached(&format!("{} WHERE turn_id=?1", repository::SELECT))?
        .query_row(params![turn_id], repository::row)
        .optional()?;
    let carried = db
        .conn()
        .prepare_cached(&format!(
            "{} WHERE host_turn_id=?1 AND status='running' ORDER BY created_at,rowid",
            repository::SELECT
        ))?
        .query_map(params![turn_id], repository::row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if original.is_none() && carried.is_empty() {
        return Ok(None);
    }
    let (status, error): (String, Option<String>) = db.conn().query_row(
        "SELECT status,error_code FROM turns WHERE id=?1",
        params![turn_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let outcome = match status.as_str() {
        "completed" => "completed",
        "error" => "failed",
        "aborted" => "cancelled",
        _ => return Ok(None),
    };
    let report = if outcome == "completed" {
        db.conn().query_row("SELECT text FROM messages WHERE turn_id=?1 AND role='assistant' ORDER BY seq DESC LIMIT 1",
            params![turn_id],|row|row.get::<_,Option<String>>(0)).optional()?.flatten()
            .map(|text|repository::bounded(&text,12_000))
    } else {
        None
    };
    // The row that owns the turn comes first: its receipt is the one this call
    // has always returned.
    let settled = original
        .iter()
        .chain(carried.iter())
        .map(|message| message.id.clone())
        .collect::<Vec<_>>();
    let session_id = original
        .as_ref()
        .or_else(|| carried.first())
        .map(|message| message.target_session_id.clone())
        .ok_or_else(|| anyhow!("NOT_FOUND: settled message"))?;
    let tx = db.conn().unchecked_transaction()?;
    for id in &settled {
        db.conn().execute("UPDATE session_collaboration_messages SET status=?2,result=?3,error=?4,updated_at=?5 WHERE id=?1",
            params![id,outcome,report.clone(),error.clone(),now_ms()])?;
    }
    // A settled turn is the host's own evidence about the task's stage, and it
    // moves it through the same function a turn of a task session uses: a
    // completed turn is finished work waiting for the person, an error is the
    // machine's own failure, and a cancelled turn is a stop the task keeps as
    // "stuck". A report written during the turn wins, because the blocker it
    // left is what the person has to read.
    crate::tasks::turn_ended(db, &tx, &session_id, &status, error.as_deref())?;
    let mut receipt = None;
    for id in &settled {
        let updated =
            repository::get(db, id)?.ok_or_else(|| anyhow!("NOT_FOUND: settled message"))?;
        // A turn that already sent its final answer to the requester has been
        // heard: the receipt would repeat it. Work after that answer means it
        // was progress, not the result. The settled row keeps its own result,
        // so `session.collaboration.result` still answers either way.
        if reply_supersedes_receipt(db, &updated, turn_id)? {
            continue;
        }
        receipt = receipt.or(callback(db, &updated)?);
    }
    tx.commit()?;
    Ok(receipt)
}

pub(super) fn cancel(db: &Database, input: &Value) -> Result<Value> {
    let id = string(input, "sessionId", 256)?;
    repository::title(db, id)?;
    let selected = input.get("messageId").and_then(Value::as_str);
    if let Some(message_id) = selected {
        let message = repository::get(db, message_id)?
            .ok_or_else(|| anyhow!("NOT_FOUND: session message"))?;
        if message.target_session_id != id {
            return Err(anyhow!(
                "PERMISSION_DENIED: message belongs to another session"
            ));
        }
    }
    let plugin = input.get("pluginId").and_then(Value::as_str);
    let source = input.get("sourceSessionId").and_then(Value::as_str);
    let candidates = db
        .conn()
        .prepare_cached(&format!(
            "{} WHERE target_session_id=?1
        AND status IN ('queued','running') AND (?2 IS NULL OR id=?2)",
            repository::SELECT
        ))?
        .query_map(params![id, selected], repository::row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let tx = db.conn().unchecked_transaction()?;
    let mut message_ids = Vec::new();
    let mut turn_ids = Vec::new();
    for mut message in candidates {
        if plugin.is_some_and(|plugin| plugin != message.plugin_id)
            || source.is_some_and(|source| source != message.source_session_id)
        {
            if selected.is_some() {
                return Err(anyhow!(
                    "PERMISSION_DENIED: cannot cancel another sender's message"
                ));
            }
            continue;
        }
        if message.status == "running" {
            if let Some(turn) = message.turn_id {
                turn_ids.push(turn);
            }
        } else {
            db.conn().execute(
                "DELETE FROM turn_queue WHERE session_message_id=?1",
                params![message.id],
            )?;
            db.conn().execute("UPDATE session_collaboration_messages SET status='cancelled',updated_at=?2 WHERE id=?1 AND status='queued'",
                params![message.id,now_ms()])?;
            message.status = "cancelled".into();
            callback(db, &message)?;
            message_ids.push(message.id);
        }
    }
    tx.commit()?;
    Ok(
        json!({"sessionId":id,"cancelled":true,"sessionRetained":true,
        "messageIds":message_ids,"runningTurnIds":turn_ids}),
    )
}

/// The startup fence keeps received data but never replays an unclaimed or
/// interrupted operation. Existing turn_queue rows are restored held by Agent Host.
///
/// Two things happen in one transaction, and the second is why the first is
/// visible (employee mode 0.5 slice 3):
///
/// - a delivery that was running, or queued with no turn to run it, becomes
///   `interrupted` — the ADR 0239 fence, unchanged;
/// - each of those deliveries' tasks tells its steward once, with stage
///   `interrupted`. A task cut off by a restart used to sit at whatever stage it
///   had, with nobody told; the person now sees "已中断" and can start it again.
pub fn recover(db: &Database) -> Result<()> {
    let tx = db.conn().unchecked_transaction()?;
    // The sidecar restarted, so no request it was holding can still be answered:
    // a question that survived the restart would send the person to a card that
    // no longer exists.
    crate::tasks::clear_waiting(&tx)?;
    // The fence below aborts every running turn and marks its delivery
    // `interrupted`, but neither goes through `end_turn_settling`, so a task that
    // was mid-flight would keep claiming work is happening. It is not: it becomes
    // `blocked{interrupted}`, silently, because a steward's task was already
    // announced by `delivery_interrupted` and a direct one wakes nobody.
    crate::tasks::recover_interrupted(db, &tx)?;
    // The fence above moved tasks without going through `move_stage`, so an
    // item whose worker it settled never heard about it. Announcing exactly those
    // stages here — deduplicated, so a second start writes nothing — is what
    // keeps an item's timeline from outliving the truth about its worker.
    crate::bot_items::hooks::recover(&tx)?;
    let interrupted: Vec<(String, i64)> = {
        let mut statement = tx.prepare(
            "SELECT id, report_seq FROM session_collaboration_messages
             WHERE status='running'
                OR (status='queued'
                    AND NOT EXISTS(SELECT 1 FROM turn_queue q
                         WHERE q.session_message_id=session_collaboration_messages.id)
                    -- A confirmed relay step that is still waiting for its
                    -- predecessor was never started, so it was not interrupted:
                    -- fencing it here would turn the person's later handoff into
                    -- a dead delivery (employee mode 0.5 slice 7).
                    AND NOT EXISTS(SELECT 1 FROM tasks t
                         WHERE t.delivery_id = session_collaboration_messages.id
                           AND t.relay_state IN ('waiting','orphaned')))",
        )?;
        let rows = statement
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    };
    tx.execute(
        "UPDATE session_collaboration_messages SET status='interrupted',
        error='Execution interrupted by application restart',updated_at=?1 WHERE status='running'
        OR (status='queued'
            AND NOT EXISTS(SELECT 1 FROM turn_queue q WHERE q.session_message_id=session_collaboration_messages.id)
            AND NOT EXISTS(SELECT 1 FROM tasks t
                 WHERE t.delivery_id = session_collaboration_messages.id
                   AND t.relay_state IN ('waiting','orphaned')))",
        params![now_ms()],
    )?;
    for (id, _seq) in &interrupted {
        super::notices::delivery_interrupted(&tx, id)?;
    }
    tx.commit()?;
    Ok(())
}
