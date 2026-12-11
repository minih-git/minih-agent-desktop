//! [INPUT]: `crate::state::AppState` for the database and the bot a call names;
//!   `rules` for every bound, `store` for every row, `due` for what became due
//!   and `fire` for the event half.
//! [OUTPUT]: `handle` — the `botWaits.*` surface (`create`, `list`, `cancel`,
//!   `due`, `mail.owed`, `mail.sent`) and `notification_free` rows.
//! [POS]: host-core's waits: the promises a bot makes to come back by itself
//!   (ADR bot-home-items-waits §9). It sits beside `bot_items` because both
//!   answer "what is this bot waiting for", and apart from it because a wait
//!   can watch a task that hangs off no item at all.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

pub(crate) mod due;
pub(crate) mod fire;
pub(crate) mod rules;
pub(crate) mod store;

use serde_json::{json, Value};

use crate::bot_items::{require_bot_id, stored_status};
use crate::db::now_ms;
use crate::rpc::{conflict, host_error, invalid_argument, not_found, AppState, JsonRpcError};
use rules::MAX_ARMED_PER_BOT;

/// One refusal from the rules layer, keeping the code the caller can act on.
fn refused(error: anyhow::Error) -> JsonRpcError {
    let message = error.to_string();
    let code = message
        .split(':')
        .next()
        .unwrap_or("INTERNAL")
        .trim()
        .to_owned();
    match code.as_str() {
        "INVALID_ARGUMENT" => invalid_argument(message),
        "NOT_FOUND" => not_found(message),
        "CONFLICT" => conflict(message),
        "UNSUPPORTED" => host_error("UNSUPPORTED", message),
        "MEMORY_CREDENTIAL_DETECTED" => host_error(
            "MEMORY_CREDENTIAL_DETECTED",
            "the text looks like a credential; it was not saved",
        ),
        "LIMIT_EXCEEDED" => host_error("LIMIT_EXCEEDED", message),
        _ => host_error("INTERNAL", message),
    }
}

fn internal(error: anyhow::Error) -> JsonRpcError {
    host_error("INTERNAL", error.to_string())
}

/// A required, bounded text parameter of a `botWaits.*` call.
pub(crate) fn require_text_param(
    params: &Value,
    field: &str,
    limit: usize,
) -> anyhow::Result<String> {
    let text = params
        .get(field)
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow::anyhow!("INVALID_ARGUMENT: {field} required"))?;
    rules::text(text, limit, field)
}

fn require_bot(state: &AppState, params: &Value) -> Result<String, JsonRpcError> {
    let session_id = params
        .get("botSessionId")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_argument("botSessionId required"))?;
    require_bot_id(state, session_id.trim())
}

/// The bot's running turn origin, for audit only: `created_turn_origin` says
/// which kind of turn armed the wait, and nothing reads it to decide anything.
fn running_origin(conn: &rusqlite::Connection, bot: &str) -> Option<String> {
    conn.query_row(
        "SELECT origin FROM turns WHERE session_id = ?1 AND status = 'running'",
        rusqlite::params![bot],
        |row| row.get::<_, Option<String>>(0),
    )
    .ok()
    .flatten()
}

/// The `botWaits.*` surface.
pub(crate) fn handle(
    state: &AppState,
    method: &str,
    params: &Value,
) -> Result<Value, JsonRpcError> {
    match method {
        "botWaits.create" => create(state, params),
        "botWaits.list" => list(state, params),
        "botWaits.cancel" => cancel(state, params),
        "botWaits.due" => due::due(state, params),
        "botWaits.mail.owed" => mail_owed(state, params),
        "botWaits.mail.sent" => mail_sent(state, params),
        _ => Err(host_error(
            "METHOD_NOT_FOUND",
            format!("unknown method {method}"),
        )),
    }
}

fn create(state: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let bot = require_bot(state, params)?;
    let now = now_ms();
    let mut wait = rules::read_create(params, now).map_err(refused)?;
    if let Some(number) = params.get("itemNumber").and_then(Value::as_i64) {
        let conn = state.db.conn();
        let item = crate::bot_items::store::get_by_number(conn, &bot, number)
            .map_err(internal)?
            .ok_or_else(|| not_found(format!("no item {number} on this bot")))?;
        if stored_status(&item)?.is_closed() {
            return Err(host_error(
                "ITEM_CLOSED",
                format!("item {number} is closed; a wait would never be worth it"),
            ));
        }
        wait.item_id = Some(item.id);
    }

    let tx = state
        .db
        .conn()
        .unchecked_transaction()
        .map_err(|error| host_error("INTERNAL", error.to_string()))?;
    let armed = store::armed_count(&tx, &bot).map_err(internal)?;
    if armed >= MAX_ARMED_PER_BOT {
        return Err(host_error(
            "LIMIT_EXCEEDED",
            format!("this bot already holds {armed} armed waits, the bound is {MAX_ARMED_PER_BOT}"),
        ));
    }
    let origin = running_origin(&tx, &bot);
    let row = store::insert(&tx, &bot, &wait, origin.as_deref(), now).map_err(internal)?;
    tx.commit()
        .map_err(|error| host_error("INTERNAL", error.to_string()))?;
    Ok(json!({ "wait": row }))
}

fn list(state: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let bot = require_bot(state, params)?;
    let include_ended = params
        .get("includeEnded")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let now = now_ms();
    let rows = store::list(
        state.db.conn(),
        &bot,
        include_ended,
        now - rules::DEFAULT_LIFETIME_MS,
    )
    .map_err(internal)?;
    Ok(json!({ "waits": rows }))
}

fn cancel(state: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let bot = require_bot(state, params)?;
    let id = params
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| invalid_argument("id required"))?;
    let conn = state.db.conn();
    let cancelled = store::cancel(conn, &bot, id, now_ms()).map_err(internal)?;
    if !cancelled {
        // Not armed: either already fired, already cancelled, or another bot's.
        // One answer for all three, because the caller's next move is the same.
        let row = store::get(conn, &bot, id)
            .map_err(internal)?
            .ok_or_else(|| not_found(format!("no wait {id} on this bot")))?;
        return Ok(json!({ "cancelled": false, "wait": row }));
    }
    Ok(json!({
        "cancelled": true,
        "wait": store::get(conn, &bot, id).map_err(internal)?,
    }))
}

/// The bots with something to deliver, grouped for one wake-up each.
///
/// The grouping is the rule, not the shape of the data: a bot that has three
/// owed waits and two owed item events hears about all five in one turn, because
/// two turns at the same moment would have it answering itself.
struct OwedBatch {
    bot_session_id: String,
    waits: Vec<store::WaitRow>,
}

fn owed_batches(rows: Vec<store::WaitRow>) -> Vec<OwedBatch> {
    let mut batches: Vec<OwedBatch> = Vec::new();
    for row in rows {
        match batches
            .iter_mut()
            .find(|batch| batch.bot_session_id == row.bot_session_id)
        {
            Some(batch) => batch.waits.push(row),
            None => batches.push(OwedBatch {
                bot_session_id: row.bot_session_id.clone(),
                waits: vec![row],
            }),
        }
    }
    batches
}

fn mail_owed(state: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let limit = params
        .get("limit")
        .and_then(Value::as_i64)
        .filter(|limit| *limit > 0)
        .unwrap_or(200);
    let rows = store::owed(state.db.conn(), limit).map_err(internal)?;
    let batches: Vec<Value> = owed_batches(rows)
        .into_iter()
        .map(|batch| {
            let ids: Vec<&str> = batch.waits.iter().map(|wait| wait.id.as_str()).collect();
            json!({
                "botSessionId": batch.bot_session_id,
                // The newest id it carries, so a retried drain cannot open a
                // second turn for the same rows.
                "idempotencyKey": format!("wait:{}", ids.join(",")),
                "waits": batch.waits,
                "waitIds": ids,
            })
        })
        .collect();
    Ok(json!({ "batches": batches }))
}

fn mail_sent(state: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let ids: Vec<String> = params
        .get("ids")
        .and_then(Value::as_array)
        .map(|ids| {
            ids.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let settled = store::mark_sent(state.db.conn(), &ids).map_err(internal)?;
    Ok(json!({ "settled": settled }))
}
