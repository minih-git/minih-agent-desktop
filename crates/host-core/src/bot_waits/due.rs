//! [INPUT]: `AppState`, the clock a poll names, and the two row queries that
//!   say what became due.
//! [OUTPUT]: `due` — one transaction that fires every overdue armed wait, writes
//!   the check-back event for every stale unwatched waiting item, and answers the
//!   bots that now have mail.
//! [POS]: `bot_waits`' clock half. Main's poller calls it every thirty seconds
//!   and after a resume; nothing else may move a wait out of `armed` by time.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

use std::collections::BTreeSet;

use serde_json::{json, Value};

use super::rules::{CHECK_BACK_ACTOR, CHECK_BACK_AFTER_MS};
use super::store;
use crate::bot_items;
use crate::db::now_ms;
use crate::rpc::{host_error, AppState, JsonRpcError};

/// Everything that became due at `now`, delivered in one pass.
///
/// One transaction for the whole pass: a poll that fires four waits and then
/// fails halfway would leave the bot told about some of them and the others
/// still armed, and the next poll would fire them again as if nothing happened.
/// The reversal is safe because firing is a conditional UPDATE on `armed`, so a
/// row that moved between the read and the write simply does not fire twice.
pub(crate) fn due(state: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let now = params
        .get("now")
        .and_then(Value::as_i64)
        .unwrap_or_else(now_ms);
    let tx = state
        .db
        .conn()
        .unchecked_transaction()
        .map_err(|error| host_error("INTERNAL", error.to_string()))?;
    let mut bots: BTreeSet<String> = BTreeSet::new();
    let mut fired = 0;
    for row in store::due(&tx, now).map_err(internal)? {
        // A wait with a deadline that arrived is `deadline`; one that was only
        // ever watching an event has simply run out of the seven days it was
        // given, and saying so is what stops a model reading it as "happened".
        let kind = if row.by_at.is_some() {
            "deadline"
        } else {
            "expired"
        };
        let reason = json!({ "kind": kind, "at": now });
        if store::fire(&tx, &row.id, &reason.to_string(), now).map_err(internal)? {
            fired += 1;
            bots.insert(row.bot_session_id);
        }
    }

    let mut checked_back = 0;
    for item in store::unwatched_waiting_items(&tx, now - CHECK_BACK_AFTER_MS).map_err(internal)? {
        // Keyed on the silence itself, so the same three quiet days produce one
        // nudge however often the poller runs.
        let dedupe = format!("check-back:{}:{}", item.id, item.last_activity_at);
        let event = bot_items::store::write_event(
            &tx,
            &item.id,
            "check_back",
            CHECK_BACK_ACTOR,
            &json!({
                "number": item.number,
                "title": item.title,
                "lastActivityAt": item.last_activity_at,
                "botSessionId": item.bot_session_id,
            }),
            Some("owed"),
            Some(&dedupe),
        )
        .map_err(internal)?;
        if event.is_some() {
            checked_back += 1;
            bots.insert(item.bot_session_id.clone());
            bot_items::store::touch(&tx, &item.id).map_err(internal)?;
        }
    }

    tx.commit()
        .map_err(|error| host_error("INTERNAL", error.to_string()))?;
    Ok(json!({
        "fired": fired,
        "checkedBack": checked_back,
        "bots": bots.into_iter().collect::<Vec<_>>(),
    }))
}

fn internal(error: anyhow::Error) -> JsonRpcError {
    host_error("INTERNAL", error.to_string())
}
