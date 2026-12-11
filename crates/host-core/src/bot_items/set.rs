//! [INPUT]: `crate::state::AppState` for the database and the bot a call names;
//!   `store` for the rows, `rules` for the decisions, `questions` for a question
//!   and its answer, and `super`'s argument readers and refusal mapping.
//! [OUTPUT]: `set` (status, waiting note, comment and a new set of questions in
//!   one transaction), `answer` (the person's reply), `close` (with its guard).
//! [POS]: `bot_items`' three versioned writes. They are one file because they are
//!   the only paths that change an item's state: keeping them together is what
//!   makes it obvious that `done`/`canceled` are reachable only through `close`,
//!   and that an answer is the only way out of `needs_you`.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

use serde_json::{json, Value};

use super::detail;
use super::questions;
use super::rules::{self, Actor, Limits, Status};
use super::store;
use super::{internal, number_param, refused, require_bot};
use crate::rpc::params::{optional_str, required_str};
use crate::rpc::{host_error, invalid_argument, not_found, AppState, JsonRpcError};

/// `botItems.set`: status, waiting note, comment and a new set of questions.
///
/// One transaction for all four, because they describe one decision: a `set` that
/// wrote the status and then failed on the question would leave an item waiting
/// on something nobody asked. The version check comes first, so a stale caller
/// changes nothing at all.
pub(crate) fn set(state: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let bot = require_bot(state, params)?;
    let number = number_param(params)?;
    let expected = rules::require_version(params).map_err(refused)?;
    let asks = rules::parse_asks(params.get("asks")).map_err(refused)?;
    // Called only when present: a caller that sends nothing gets no refusal from
    // a field it did not name, and a blank value is refused by the rule itself.
    let comment_text = match optional_str(params, "comment")? {
        Some(text) => {
            Some(rules::require_text(text, Limits::COMMENT_CHARS, "comment").map_err(refused)?)
        }
        None => None,
    };
    let requested = match optional_str(params, "status")? {
        Some(status) => Some(
            Status::parse(status)
                .ok_or_else(|| invalid_argument(format!("unknown status {status}")))?,
        ),
        None => None,
    };
    let waiting_note = match optional_str(params, "waitingNote")? {
        Some(text) => rules::clean_text(text, Limits::WAITING_NOTE_CHARS).map_err(refused)?,
        None => None,
    };
    if requested == Some(Status::Waiting) && waiting_note.is_none() {
        return Err(invalid_argument(
            "waiting needs a waitingNote saying what it waits for",
        ));
    }
    if requested == Some(Status::NeedsYou) && asks.is_empty() && comment_text.is_none() {
        return Err(invalid_argument(
            "needs_you needs at least one ask, or a comment saying what you need",
        ));
    }

    let tx = state
        .db
        .conn()
        .unchecked_transaction()
        .map_err(|error| host_error("INTERNAL", error.to_string()))?;
    let item = store::get_by_number(&tx, &bot, number)
        .map_err(internal)?
        .ok_or_else(|| not_found(format!("no item {number} on this bot")))?;
    store::check_version(&tx, &item.id, expected).map_err(refused)?;
    let from = super::stored_status(&item)?;
    if let Some(to) = requested {
        rules::check_transition(from, to).map_err(refused)?;
    }
    for text in [comment_text.as_deref(), waiting_note.as_deref()]
        .into_iter()
        .flatten()
    {
        rules::require_no_credential(text).map_err(refused)?;
    }

    let mut wrote = Vec::new();
    if let Some(to) = requested {
        store::apply_status(
            &tx,
            &item.id,
            to,
            if to == Status::Waiting {
                waiting_note.as_deref()
            } else {
                None
            },
        )
        .map_err(internal)?;
        store::write_event(
            &tx,
            &item.id,
            "status",
            Actor::Bot,
            &json!({
                "from": from.as_str(),
                "to": to.as_str(),
                "waitingNote": waiting_note,
            }),
            None,
            None,
        )
        .map_err(internal)?;
        wrote.push("status");
    }
    if let Some(text) = comment_text.as_deref() {
        store::write_event(
            &tx,
            &item.id,
            "comment",
            Actor::Bot,
            &json!({ "text": text }),
            None,
            None,
        )
        .map_err(internal)?;
        store::touch(&tx, &item.id).map_err(internal)?;
        wrote.push("comment");
    }
    if !asks.is_empty() {
        questions::ask(&tx, &item.id, &asks).map_err(internal)?;
        wrote.push("asks");
    }
    let fresh = store::get_by_id(&tx, &item.id)
        .map_err(internal)?
        .ok_or_else(|| not_found("the item disappeared while it was being written"))?;
    let detail = detail::detail_of(&tx, &fresh).map_err(internal)?;
    tx.commit()
        .map_err(|error| host_error("INTERNAL", error.to_string()))?;
    Ok(json!({ "detail": detail, "wrote": wrote }))
}

/// The person's answer. The router refuses this method to any non-IPC caller, so
/// reaching this code means the renderer asked.
pub(crate) fn answer(state: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let bot = require_bot(state, params)?;
    let question_id = required_str(params, "questionId")?;
    let text = required_str(params, "text")?;
    let option_index = params
        .get("optionIndex")
        .and_then(Value::as_u64)
        .map(|index| index as usize);
    let tx = state
        .db
        .conn()
        .unchecked_transaction()
        .map_err(|error| host_error("INTERNAL", error.to_string()))?;
    let question = store::get_question(&tx, question_id)
        .map_err(internal)?
        .ok_or_else(|| not_found("no such question"))?;
    let item = store::get_by_id(&tx, &question.item_id)
        .map_err(internal)?
        .ok_or_else(|| not_found("no such item"))?;
    // The question must belong to the bot the caller named, or one bot's answer
    // would settle another's question.
    if item.bot_session_id != bot {
        return Err(not_found("no such question on this bot"));
    }
    let event_id = questions::answer(&tx, &question, text, option_index).map_err(refused)?;
    let due = store::get_by_id(&tx, &item.id)
        .map_err(internal)?
        .ok_or_else(|| not_found("no such item"))?;
    let moved = questions::reset_to_working_if_clear(&tx, &due).map_err(internal)?;
    let fresh = store::get_by_id(&tx, &item.id)
        .map_err(internal)?
        .ok_or_else(|| not_found("no such item"))?;
    let detail = detail::detail_of(&tx, &fresh).map_err(internal)?;
    tx.commit()
        .map_err(|error| host_error("INTERNAL", error.to_string()))?;
    Ok(json!({
        "eventId": event_id,
        "status": moved.unwrap_or_else(|| fresh.status.clone()),
        "detail": detail,
    }))
}

/// `botItems.close`: the only way into `done` or `canceled`.
///
/// The guard runs inside the same transaction as the write, so a worker that
/// started between the check and the close still holds the item open: the check
/// reads the tasks table the worker's own insert commits to.
pub(crate) fn close(state: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let bot = require_bot(state, params)?;
    let number = number_param(params)?;
    let outcome = match required_str(params, "outcome")? {
        "done" => Status::Done,
        "canceled" => Status::Canceled,
        other => {
            return Err(invalid_argument(format!(
                "outcome must be done or canceled, not {other}"
            )))
        }
    };
    let reason = match optional_str(params, "reason")? {
        Some(text) => rules::clean_text(text, Limits::CLOSE_NOTE_CHARS).map_err(refused)?,
        None => None,
    };
    if let Some(text) = reason.as_deref() {
        rules::require_no_credential(text).map_err(refused)?;
    }
    let force = params
        .get("force")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let tx = state
        .db
        .conn()
        .unchecked_transaction()
        .map_err(|error| host_error("INTERNAL", error.to_string()))?;
    let item = store::get_by_number(&tx, &bot, number)
        .map_err(internal)?
        .ok_or_else(|| not_found(format!("no item {number} on this bot")))?;
    let from = super::stored_status(&item)?;
    if from.is_closed() {
        return Err(host_error("ITEM_CLOSED", "this item is already closed"));
    }
    let live = store::live_tasks_of(&tx, &item.id).map_err(internal)?;
    rules::check_close(&live, force, reason.as_deref()).map_err(refused)?;
    store::close(&tx, &item.id, outcome, reason.as_deref()).map_err(internal)?;
    store::write_event(
        &tx,
        &item.id,
        if force { "closed_forced" } else { "closed" },
        Actor::Bot,
        &json!({
            "status": outcome.as_str(),
            "reason": reason,
            "forced": force,
            "liveTasks": live,
        }),
        None,
        None,
    )
    .map_err(internal)?;
    let fresh = store::get_by_id(&tx, &item.id)
        .map_err(internal)?
        .ok_or_else(|| not_found("no such item"))?;
    let detail = detail::detail_of(&tx, &fresh).map_err(internal)?;
    tx.commit()
        .map_err(|error| host_error("INTERNAL", error.to_string()))?;
    Ok(json!({ "detail": detail }))
}

/// `botItems.workerStarted`: the item a dispatch just opened, moved forward.
///
/// Main calls this after `task.create` returned and before the worker's first
/// turn starts, so the ledger's own record of the dispatch — the link, the move
/// from `planned` to `working`, the timeline entry — is written once and only by
/// the path that actually started something. A model calling `Items link` cannot
/// reach this: `task` links are refused there.
///
/// The status is set rather than checked: a dispatch is the fact that this item
/// is being worked on, so `planned`, `needs_you` and `waiting` all move to
/// `working`. A closed item is left alone — the bot closed it on purpose — and
/// the caller is told so rather than being failed after the worker already
/// exists.
pub(crate) fn worker_started(state: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let bot = require_bot(state, params)?;
    let number = number_param(params)?;
    let task_id = required_str(params, "taskId")?;
    let task_session_id = required_str(params, "taskSessionId")?;
    let task_title = optional_str(params, "taskTitle")?.unwrap_or(task_id);
    let tx = state
        .db
        .conn()
        .unchecked_transaction()
        .map_err(|error| host_error("INTERNAL", error.to_string()))?;
    let item = store::get_by_number(&tx, &bot, number)
        .map_err(internal)?
        .ok_or_else(|| not_found(format!("no item {number} on this bot")))?;
    let from = super::stored_status(&item)?;
    let added = store::add_link(&tx, &item.id, "task", task_id).map_err(internal)?;
    if added {
        store::write_event(
            &tx,
            &item.id,
            "link",
            Actor::Host,
            &json!({
                "kind": "task",
                "reference": task_id,
                "taskTitle": task_title,
                "taskSessionId": task_session_id,
            }),
            None,
            None,
        )
        .map_err(internal)?;
    }
    if !from.is_closed() && from != Status::Working {
        store::apply_status(&tx, &item.id, Status::Working, None).map_err(internal)?;
        store::write_event(
            &tx,
            &item.id,
            "status",
            Actor::Host,
            &json!({ "from": from.as_str(), "to": "working", "reason": "worker-started" }),
            None,
            None,
        )
        .map_err(internal)?;
    }
    let fresh = store::get_by_id(&tx, &item.id)
        .map_err(internal)?
        .ok_or_else(|| not_found("no such item"))?;
    let detail = detail::detail_of(&tx, &fresh).map_err(internal)?;
    tx.commit()
        .map_err(|error| host_error("INTERNAL", error.to_string()))?;
    Ok(json!({ "detail": detail }))
}
